import { randomUUID } from 'node:crypto';
import {
  ClientMessageSchema,
  ServerMessageSchema,
  type ActorRole,
  type ServerMessage,
} from '@watch-together/protocol';
import type { FastifyPluginAsync } from 'fastify';
import { WebSocket } from 'ws';
import { RoomDomainError } from '../rooms/room-errors.js';
import type { RoomService } from '../rooms/room-service.js';
import type { ConnectionRegistry } from './connection-registry.js';

export const DEFAULT_SOCKET_AUTH_TIMEOUT_MS = 5_000;

type ServerMessageInput = ServerMessage extends infer Message
  ? Message extends ServerMessage
    ? Omit<Message, 'protocolVersion' | 'eventId' | 'sentAt'>
    : never
  : never;

interface RoomSocketOptions {
  roomService: RoomService;
  registry: ConnectionRegistry;
  now: () => Date;
  authTimeoutMs: number;
}

interface RoomSocketParams {
  roomId: string;
}

function serverEvent(input: ServerMessageInput, now: () => Date): ServerMessage {
  return ServerMessageSchema.parse({
    protocolVersion: 1,
    eventId: randomUUID(),
    sentAt: now().toISOString(),
    ...input,
  });
}

function closeSafely(socket: WebSocket, code: number, reason: string): void {
  if (socket.readyState !== WebSocket.OPEN && socket.readyState !== WebSocket.CONNECTING) return;
  try {
    socket.close(code, reason);
  } catch {
    // Closing is best-effort when the transport has already failed.
  }
}

export const roomSocketRoutes: FastifyPluginAsync<RoomSocketOptions> = async (app, options) => {
  app.get<{ Params: RoomSocketParams }>(
    '/v1/rooms/:roomId/socket',
    { websocket: true },
    (socket, request) => {
      const { roomId } = request.params;
      let actor: { role: ActorRole } | undefined;
      let authTimer: ReturnType<typeof setTimeout> | undefined;
      let messageQueue = Promise.resolve();

      const clearAuthTimer = () => {
        if (authTimer) clearTimeout(authTimer);
        authTimer = undefined;
      };

      const broadcastPresence = () => {
        options.registry.broadcast(
          roomId,
          serverEvent(
            {
              type: 'presence.snapshot',
              payload: options.registry.snapshot(roomId),
            },
            options.now,
          ),
        );
      };

      const release = () => {
        clearAuthTimer();
        if (actor && options.registry.release(roomId, actor.role, socket)) {
          broadcastPresence();
        }
      };

      const sendProtocolError = (code: 'INVALID_MESSAGE' | 'MESSAGE_NOT_ENABLED') => {
        const message = code === 'MESSAGE_NOT_ENABLED' ? 'Message not enabled' : 'Protocol error';
        options.registry.send(
          socket,
          serverEvent(
            {
              type: 'error.protocol',
              payload: { code, message },
            },
            options.now,
          ),
        );
      };

      socket.on('close', release);
      socket.on('error', release);

      if (request.raw.url?.includes('?')) {
        closeSafely(socket, 4400, 'Query not allowed');
        return;
      }

      authTimer = setTimeout(() => {
        closeSafely(socket, 4401, 'Authentication required');
      }, options.authTimeoutMs);
      authTimer.unref();

      const handleMessage = async (data: WebSocket.RawData, isBinary: boolean): Promise<void> => {
        let decoded: unknown;
        if (!isBinary) {
          try {
            decoded = JSON.parse(data.toString());
          } catch {
            decoded = undefined;
          }
        }

        const parsed = ClientMessageSchema.safeParse(decoded);
        if (!parsed.success) {
          sendProtocolError('INVALID_MESSAGE');
          closeSafely(socket, 4400, 'Invalid message');
          return;
        }

        if (!actor) {
          if (parsed.data.type !== 'session.authenticate') {
            closeSafely(socket, 4401, 'Authentication required');
            return;
          }

          let authenticated: Awaited<ReturnType<RoomService['authenticate']>>;
          try {
            authenticated = await options.roomService.authenticate(
              roomId,
              parsed.data.payload.token,
            );
          } catch (error) {
            if (error instanceof RoomDomainError) {
              closeSafely(socket, 4403, 'Authentication failed');
              return;
            }
            throw error;
          }

          if (socket.readyState !== WebSocket.OPEN) return;
          if (!options.registry.claim(roomId, authenticated.role, socket)) {
            closeSafely(socket, 4409, 'Role already connected');
            return;
          }

          actor = { role: authenticated.role };
          clearAuthTimer();
          options.registry.send(
            socket,
            serverEvent(
              {
                type: 'session.authenticated',
                payload: {
                  actorId: authenticated.actorId,
                  role: authenticated.role,
                },
              },
              options.now,
            ),
          );
          broadcastPresence();
          return;
        }

        if (parsed.data.type === 'session.authenticate') {
          sendProtocolError('INVALID_MESSAGE');
          return;
        }

        sendProtocolError('MESSAGE_NOT_ENABLED');
      };

      socket.on('message', (data, isBinary) => {
        messageQueue = messageQueue
          .then(() => handleMessage(data, isBinary))
          .catch(() => {
            request.log.error(
              { errorName: 'SocketHandlerError', requestId: request.id },
              'socket message failed',
            );
            closeSafely(socket, 1011, 'Internal error');
            release();
          });
      });
    },
  );
};
