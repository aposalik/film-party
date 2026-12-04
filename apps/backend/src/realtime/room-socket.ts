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
/** Includes the frame currently being processed and all queued frames. */
export const MAX_PENDING_FRAME_COUNT = 16;
/** Allows one maximum-size SDP frame plus bounded control-message headroom. */
export const MAX_PENDING_FRAME_BYTES = 2_200_000;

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
    try {
      socket.terminate();
    } catch {
      // The transport is already terminal.
    }
  }
}

export function rawDataByteLength(data: WebSocket.RawData): number {
  if (Array.isArray(data)) {
    return data.reduce((total, chunk) => total + chunk.byteLength, 0);
  }
  return data.byteLength;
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
      let pendingFrameCount = 0;
      let pendingFrameBytes = 0;
      let disposed = false;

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

      const dispose = (close?: { code: number; reason: string }) => {
        if (disposed) return;
        disposed = true;
        clearAuthTimer();
        if (actor && options.registry.release(roomId, actor.role, socket)) {
          broadcastPresence();
        }
        if (close) closeSafely(socket, close.code, close.reason);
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

      socket.on('close', () => dispose());
      socket.on('error', () => dispose({ code: 1011, reason: 'Internal error' }));

      if (request.raw.url?.includes('?')) {
        dispose({ code: 4400, reason: 'Query not allowed' });
        return;
      }

      authTimer = setTimeout(() => {
        dispose({ code: 4401, reason: 'Authentication required' });
      }, options.authTimeoutMs);
      authTimer.unref();

      const handleMessage = async (data: WebSocket.RawData, isBinary: boolean): Promise<void> => {
        if (disposed) return;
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
          dispose({ code: 4400, reason: 'Invalid message' });
          return;
        }

        if (!actor) {
          if (parsed.data.type !== 'session.authenticate') {
            dispose({ code: 4401, reason: 'Authentication required' });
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
              dispose({ code: 4403, reason: 'Authentication failed' });
              return;
            }
            throw error;
          }

          if (disposed || socket.readyState !== WebSocket.OPEN) return;
          if (!options.registry.claim(roomId, authenticated.role, socket)) {
            dispose({ code: 4409, reason: 'Role already connected' });
            return;
          }

          actor = { role: authenticated.role };
          clearAuthTimer();
          const sent = options.registry.send(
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
          if (!sent) {
            dispose({ code: 1013, reason: 'Try again later' });
            return;
          }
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
        if (disposed) return;
        const frameBytes = rawDataByteLength(data);
        const exceedsCount = pendingFrameCount + 1 > MAX_PENDING_FRAME_COUNT;
        const exceedsBytes = frameBytes > MAX_PENDING_FRAME_BYTES - pendingFrameBytes;
        if (exceedsCount || exceedsBytes) {
          dispose({ code: 1013, reason: 'Try again later' });
          return;
        }

        pendingFrameCount += 1;
        pendingFrameBytes += frameBytes;
        messageQueue = messageQueue
          .then(() => {
            if (disposed) return;
            return handleMessage(data, isBinary);
          })
          .catch(() => {
            if (disposed) return;
            request.log.error(
              { errorName: 'SocketHandlerError', requestId: request.id },
              'socket message failed',
            );
            dispose({ code: 1011, reason: 'Internal error' });
          })
          .finally(() => {
            pendingFrameCount -= 1;
            pendingFrameBytes -= frameBytes;
          });
      });
    },
  );
};
