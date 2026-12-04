import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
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

type CreateRoomResponse = Omit<
  Awaited<ReturnType<RoomService['createRoom']>>,
  'viewerInviteToken'
>;
type JoinRoomResponse = Awaited<ReturnType<RoomService['joinRoom']>>;

interface RoomRoutesOptions {
  roomService: RoomService;
  publicBaseUrl: string;
}

interface ErrorResponse {
  code: 'INVALID_REQUEST' | JoinRoomErrorCode;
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
  app.post('/v1/rooms', async (_request, reply): Promise<CreateRoomResponse> => {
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
};
