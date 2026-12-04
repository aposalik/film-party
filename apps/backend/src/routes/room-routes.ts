import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { HttpGuard } from '../http/http-guard.js';
import type { ConnectionRegistry } from '../realtime/connection-registry.js';
import { serverEvent } from '../realtime/room-socket.js';
import { RoomDomainError, type RoomDomainErrorCode } from '../rooms/room-errors.js';
import type { RoomService } from '../rooms/room-service.js';

const JoinRoomBodySchema = z
  .object({
    roomId: z.uuid(),
    // Current 32-byte tokens encode to 43 characters. The wider bound leaves room
    // for a future token format without weakening the base64url shape requirement.
    inviteToken: z.string().min(32).max(256).regex(/^[A-Za-z0-9_-]+$/),
  })
  .strict();

const RoomParamsSchema = z.object({ roomId: z.uuid() }).strict();
const BEARER_TOKEN_PATTERN = /^Bearer ([A-Za-z0-9_-]{32,256})$/;

type CreateRoomResponse = Omit<
  Awaited<ReturnType<RoomService['createRoom']>>,
  'viewerInviteToken'
>;
type JoinRoomResponse = Awaited<ReturnType<RoomService['joinRoom']>>;

interface RoomRoutesOptions {
  roomService: RoomService;
  publicBaseUrl: string;
  registry: ConnectionRegistry;
  httpGuard: HttpGuard;
  now: () => Date;
}

interface ErrorResponse {
  code:
    | 'INVALID_REQUEST'
    | 'RATE_LIMITED'
    | 'UNAUTHORIZED'
    | 'HOST_REQUIRED'
    | JoinRoomErrorCode;
}

type JoinRoomErrorCode = Extract<
  RoomDomainErrorCode,
  'ROOM_NOT_FOUND' | 'INVALID_INVITE' | 'INVITE_CONSUMED' | 'INVITE_EXPIRED'
>;

const JOIN_ERROR_STATUS: Record<JoinRoomErrorCode, 401 | 404 | 409 | 410> = {
  ROOM_NOT_FOUND: 404,
  INVALID_INVITE: 401,
  INVITE_CONSUMED: 409,
  INVITE_EXPIRED: 410,
};

function sendJoinDomainError(error: RoomDomainError, reply: FastifyReply): ErrorResponse {
  switch (error.code) {
    case 'ROOM_NOT_FOUND':
    case 'INVALID_INVITE':
    case 'INVITE_CONSUMED':
    case 'INVITE_EXPIRED':
      reply.code(JOIN_ERROR_STATUS[error.code]);
      return { code: error.code };
    case 'UNAUTHORIZED':
    case 'INVALID_REVISION':
      throw error;
  }
}

export const roomRoutes: FastifyPluginAsync<RoomRoutesOptions> = async (app, options) => {
  app.post('/v1/rooms', async (request, reply): Promise<CreateRoomResponse | ErrorResponse> => {
    if (!options.httpGuard.allow(request.ip, 'create')) {
      reply.code(429);
      return { code: 'RATE_LIMITED' };
    }
    const created = await options.roomService.createRoom(options.publicBaseUrl);
    const response: CreateRoomResponse = {
      roomId: created.roomId,
      hostToken: created.hostToken,
      inviteUrl: created.inviteUrl,
      inviteExpiresAt: created.inviteExpiresAt,
    };
    reply.code(201);
    return response;
  });

  app.post('/v1/rooms/join', async (request, reply): Promise<JoinRoomResponse | ErrorResponse> => {
    if (!options.httpGuard.allow(request.ip, 'join')) {
      reply.code(429);
      return { code: 'RATE_LIMITED' };
    }
    const parsed = JoinRoomBodySchema.safeParse(request.body);
    if (!parsed.success) {
      reply.code(400);
      return { code: 'INVALID_REQUEST' };
    }

    try {
      return await options.roomService.joinRoom(parsed.data.roomId, parsed.data.inviteToken);
    } catch (error) {
      if (error instanceof RoomDomainError) return sendJoinDomainError(error, reply);
      throw error;
    }
  });

  app.delete('/v1/rooms/:roomId', async (request, reply): Promise<ErrorResponse | void> => {
    if (!options.httpGuard.allow(request.ip, 'delete')) {
      reply.code(429);
      return { code: 'RATE_LIMITED' };
    }

    const params = RoomParamsSchema.safeParse(request.params);
    if (!params.success) {
      reply.code(400);
      return { code: 'INVALID_REQUEST' };
    }

    const authorization = request.headers.authorization;
    const token = authorization?.match(BEARER_TOKEN_PATTERN)?.[1];
    if (!token) {
      reply.code(401);
      return { code: 'UNAUTHORIZED' };
    }

    try {
      const actor = await options.roomService.authenticate(params.data.roomId, token);
      if (actor.role !== 'host') {
        reply.code(403);
        return { code: 'HOST_REQUIRED' };
      }

      await options.roomService.endRoom(params.data.roomId);
      options.registry.closeRoom(
        params.data.roomId,
        serverEvent(
          {
            type: 'room.ended',
            payload: { reason: 'host-ended' },
          },
          options.now,
        ),
      );
      reply.code(204).send();
      return;
    } catch (error) {
      if (!(error instanceof RoomDomainError)) throw error;
      if (error.code === 'ROOM_NOT_FOUND' || error.code === 'UNAUTHORIZED') {
        reply.code(401);
        return { code: 'UNAUTHORIZED' };
      }
      throw error;
    }
  });
};
