import websocket from '@fastify/websocket';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { AppConfig } from './config.js';
import { InMemoryRoomStore } from './rooms/in-memory-room-store.js';
import { RoomService } from './rooms/room-service.js';
import type { RoomStore } from './rooms/room-store.js';
import { roomRoutes } from './routes/room-routes.js';
import { TokenService } from './security/token-service.js';

const PRODUCTION_LOGGER = {
  redact: {
    // Redacting the complete body protects inviteToken at every nesting depth.
    paths: ['req.headers.authorization', 'req.body'],
    censor: '[REDACTED]',
  },
} satisfies NonNullable<FastifyServerOptions['logger']>;

export interface BuildAppDependencies {
  store?: RoomStore;
  tokens?: TokenService;
  now?: () => Date;
  logger?: false;
}

export function buildApp(
  config: AppConfig,
  dependencies: BuildAppDependencies = {},
): FastifyInstance {
  const app: FastifyInstance = Fastify({
    logger: dependencies.logger === false ? false : PRODUCTION_LOGGER,
  });
  const store = dependencies.store ?? new InMemoryRoomStore();
  const tokens = dependencies.tokens ?? new TokenService();
  const now = dependencies.now ?? (() => new Date());
  const roomService = new RoomService(store, tokens, now);

  app.register(websocket);
  app.register(roomRoutes, {
    roomService,
    publicBaseUrl: config.PUBLIC_BASE_URL,
  });

  return app;
}
