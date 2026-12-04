import { createHmac } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { HttpGuard } from '../http/http-guard.js';
import { RoomDomainError } from '../rooms/room-errors.js';
import type { RoomService } from '../rooms/room-service.js';

const RoomParamsSchema = z.object({ roomId: z.uuid() }).strict();
const BEARER_TOKEN_PATTERN = /^Bearer ([A-Za-z0-9_-]{32,256})$/;

export interface TurnRoutesOptions {
  roomService: RoomService;
  httpGuard: HttpGuard;
  turnSecret: string;
  turnUrls: string[];
  turnTtlSeconds: number;
  now: () => Date;
}

export interface TurnCredentials {
  username: string;
  credential: string;
  ttlSeconds: number;
  iceServers: { urls: string; username: string; credential: string }[];
}

export const turnRoutes: FastifyPluginAsync<TurnRoutesOptions> = async (app, options) => {
  app.post(
    '/v1/rooms/:roomId/turn-credentials',
    async (request, reply): Promise<TurnCredentials | { code: string }> => {
      if (!options.httpGuard.allow(request.ip, 'join')) {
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

      let actor: Awaited<ReturnType<RoomService['authenticate']>>;
      try {
        actor = await options.roomService.authenticate(params.data.roomId, token);
      } catch (error) {
        if (error instanceof RoomDomainError) {
          reply.code(401);
          return { code: 'UNAUTHORIZED' };
        }
        throw error;
      }

      const expiresAt = Math.floor(options.now().getTime() / 1_000) + options.turnTtlSeconds;
      // coturn REST credential format: "<expiry>:<stable authenticated identity>".
      const username = `${expiresAt}:${actor.actorId}`;
      const credential = createHmac('sha1', options.turnSecret)
        .update(username)
        .digest('base64');

      const iceServers = options.turnUrls.map((url) => ({ urls: url, username, credential }));

      reply.header('Cache-Control', 'no-store');
      return { username, credential, ttlSeconds: options.turnTtlSeconds, iceServers };
    },
  );
};
