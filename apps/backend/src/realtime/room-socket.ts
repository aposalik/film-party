import { randomUUID } from 'node:crypto';
import {
  ClientMessageSchema,
  ServerMessageSchema,
  type ActorRole,
  type PlaybackState,
  type ServerMessage,
} from '@watch-together/protocol';
import type { FastifyPluginAsync } from 'fastify';
import { WebSocket } from 'ws';
import { RoomDomainError } from '../rooms/room-errors.js';
import type { RoomService } from '../rooms/room-service.js';
import type { ConnectionRegistry } from './connection-registry.js';
import type { RealtimeGuard } from './realtime-guard.js';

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
  guard: RealtimeGuard;
  now: () => Date;
  authTimeoutMs: number;
}

interface RoomSocketParams {
  roomId: string;
}

export function serverEvent(input: ServerMessageInput, now: () => Date): ServerMessage {
  return ServerMessageSchema.parse({
    protocolVersion: 1,
    eventId: randomUUID(),
    sentAt: now().toISOString(),
    ...input,
  });
}

function oppositeRole(role: ActorRole): ActorRole {
  return role === 'host' ? 'viewer' : 'host';
}

function assertNever(_value: never): never {
  throw new Error('Unhandled client message');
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
      const connectionIp = request.ip;
      if (!options.guard.claimConnection(connectionIp, socket)) {
        closeSafely(socket, 4408, 'Rate limited');
        return;
      }
      if (!options.registry.trackPending(roomId, socket)) {
        options.guard.releaseConnection(connectionIp, socket);
        closeSafely(socket, 1011, 'Internal error');
        return;
      }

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
        options.guard.releaseConnection(connectionIp, socket);
        if (actor) {
          if (options.registry.release(roomId, actor.role, socket)) broadcastPresence();
        } else {
          options.registry.releasePending(roomId, socket);
        }
        if (close) closeSafely(socket, close.code, close.reason);
      };

      const sendProtocolError = (
        code:
          | 'INVALID_MESSAGE'
          | 'MESSAGE_NOT_ENABLED'
          | 'PEER_UNAVAILABLE'
          | 'ROOM_NOT_FOUND'
          | 'ROLE_FORBIDDEN'
          | 'HOST_UNAVAILABLE'
          | 'DUPLICATE'
          | 'STALE_REVISION'
          | 'INVALID_REVISION'
          | 'RATE_LIMITED',
        currentState?: PlaybackState,
      ) => {
        const messages = {
          INVALID_MESSAGE: 'Protocol error',
          MESSAGE_NOT_ENABLED: 'Message not enabled',
          PEER_UNAVAILABLE: 'Peer unavailable',
          ROOM_NOT_FOUND: 'Room not found',
          ROLE_FORBIDDEN: 'Role forbidden',
          HOST_UNAVAILABLE: 'Host unavailable',
          DUPLICATE: 'Command already processed',
          STALE_REVISION: 'Playback revision is stale',
          INVALID_REVISION: 'Playback revision is invalid',
          RATE_LIMITED: 'Rate limit exceeded',
        } as const;
        options.registry.send(
          socket,
          serverEvent(
            {
              type: 'error.protocol',
              payload: {
                code,
                message: messages[code],
                ...(currentState ? { currentState } : {}),
              },
            },
            options.now,
          ),
        );
      };

      const sendUnavailableWithState = async (code: 'HOST_UNAVAILABLE') => {
        try {
          const room = await options.roomService.requireRoom(roomId);
          sendProtocolError(code, room.latestPlayback);
        } catch (error) {
          if (error instanceof RoomDomainError) {
            sendProtocolError(error.code === 'ROOM_NOT_FOUND' ? 'ROOM_NOT_FOUND' : code);
            return;
          }
          throw error;
        }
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

      const handleMessage = async (
        data: WebSocket.RawData,
        isBinary: boolean,
        frameBytes: number,
      ): Promise<void> => {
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

        if (!options.guard.allowAuthenticated(socket, parsed.data.type, frameBytes)) {
          sendProtocolError('RATE_LIMITED');
          dispose({ code: 4408, reason: 'Rate limited' });
          return;
        }

        switch (parsed.data.type) {
          case 'session.authenticate':
            sendProtocolError('INVALID_MESSAGE');
            return;

          case 'presence.ready':
            sendProtocolError('MESSAGE_NOT_ENABLED');
            return;

          case 'signal.offer': {
            const peer = options.registry.get(roomId, oppositeRole(actor.role));
            const sent =
              peer?.readyState === WebSocket.OPEN &&
              options.registry.send(
                peer,
                serverEvent(
                  {
                    type: 'signal.offer',
                    payload: { from: actor.role, sdp: parsed.data.payload.sdp },
                  },
                  options.now,
                ),
              );
            if (!sent) sendProtocolError('PEER_UNAVAILABLE');
            return;
          }

          case 'signal.answer': {
            const peer = options.registry.get(roomId, oppositeRole(actor.role));
            const sent =
              peer?.readyState === WebSocket.OPEN &&
              options.registry.send(
                peer,
                serverEvent(
                  {
                    type: 'signal.answer',
                    payload: { from: actor.role, sdp: parsed.data.payload.sdp },
                  },
                  options.now,
                ),
              );
            if (!sent) sendProtocolError('PEER_UNAVAILABLE');
            return;
          }

          case 'signal.ice': {
            const peer = options.registry.get(roomId, oppositeRole(actor.role));
            const sent =
              peer?.readyState === WebSocket.OPEN &&
              options.registry.send(
                peer,
                serverEvent(
                  {
                    type: 'signal.ice',
                    payload: { from: actor.role, ...parsed.data.payload },
                  },
                  options.now,
                ),
              );
            if (!sent) sendProtocolError('PEER_UNAVAILABLE');
            return;
          }

          case 'voice.state': {
            const peer = options.registry.get(roomId, oppositeRole(actor.role));
            const sent =
              peer?.readyState === WebSocket.OPEN &&
              options.registry.send(
                peer,
                serverEvent(
                  {
                    type: 'voice.state',
                    payload: { ...parsed.data.payload, from: actor.role },
                  },
                  options.now,
                ),
              );
            if (!sent) sendProtocolError('PEER_UNAVAILABLE');
            return;
          }

          case 'chat.send': {
            try {
              const message = await options.roomService.appendChat(
                roomId,
                actor.role,
                parsed.data.payload.text,
              );
              if (disposed) return;
              options.registry.broadcast(
                roomId,
                serverEvent(
                  {
                    type: 'chat.message',
                    payload: message,
                  },
                  options.now,
                ),
              );
            } catch (error) {
              if (error instanceof RoomDomainError) {
                sendProtocolError('ROOM_NOT_FOUND');
                return;
              }
              throw error;
            }
            return;
          }

          case 'playback.command': {
            if (actor.role !== 'viewer') {
              sendProtocolError('ROLE_FORBIDDEN');
              return;
            }

            const hostBeforeAcceptance = options.registry.get(roomId, 'host');
            if (hostBeforeAcceptance?.readyState !== WebSocket.OPEN) {
              await sendUnavailableWithState('HOST_UNAVAILABLE');
              return;
            }

            try {
              const result = await options.roomService.acceptViewerCommand(
                roomId,
                parsed.data.payload,
              );
              if (disposed) return;
              if (!result.accepted) {
                sendProtocolError(result.reason, result.state);
                return;
              }

              const host = options.registry.get(roomId, 'host');
              const sent =
                host?.readyState === WebSocket.OPEN &&
                options.registry.send(
                  host,
                  serverEvent(
                    {
                      type: 'playback.command',
                      payload: { from: 'viewer', command: parsed.data.payload },
                    },
                    options.now,
                  ),
                );
              if (!sent) {
                // Acceptance consumes the command ID. After reconnect the viewer
                // must issue a new command rather than retrying this accepted ID.
                await sendUnavailableWithState('HOST_UNAVAILABLE');
              }
            } catch (error) {
              if (error instanceof RoomDomainError) {
                sendProtocolError('ROOM_NOT_FOUND');
                return;
              }
              throw error;
            }
            return;
          }

          case 'playback.state': {
            if (actor.role !== 'host') {
              sendProtocolError('ROLE_FORBIDDEN');
              return;
            }

            try {
              const result = await options.roomService.applyHostState(
                roomId,
                parsed.data.payload,
              );
              if (disposed) return;
              if (!result.applied) {
                sendProtocolError(result.reason, result.state);
                return;
              }
              options.registry.broadcast(
                roomId,
                serverEvent(
                  {
                    type: 'playback.state',
                    payload: result.state,
                  },
                  options.now,
                ),
              );
            } catch (error) {
              if (error instanceof RoomDomainError) {
                sendProtocolError('ROOM_NOT_FOUND');
                return;
              }
              throw error;
            }
            return;
          }

          default:
            return assertNever(parsed.data);
        }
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
        if (!options.guard.allowFrame(socket, roomId, frameBytes)) {
          if (actor) sendProtocolError('RATE_LIMITED');
          dispose({ code: 4408, reason: 'Rate limited' });
          return;
        }

        pendingFrameCount += 1;
        pendingFrameBytes += frameBytes;
        messageQueue = messageQueue
          .then(() => {
            if (disposed) return;
            return handleMessage(data, isBinary, frameBytes);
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
