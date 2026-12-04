import websocket from '@fastify/websocket';
import Fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyServerOptions,
} from 'fastify';
import type { AppConfig } from './config.js';
import { InMemoryRoomStore } from './rooms/in-memory-room-store.js';
import { RoomService } from './rooms/room-service.js';
import type { RoomStore } from './rooms/room-store.js';
import { roomRoutes } from './routes/room-routes.js';
import { TokenService } from './security/token-service.js';

const PRODUCTION_LOGGER = {
  redact: {
    // Redacting the complete body protects inviteToken at every nesting depth.
    paths: ['req.headers.authorization', 'req.headers.cookie', 'req.body'],
    censor: '[REDACTED]',
  },
  serializers: {
    req(request) {
      const queryStart = request.url.indexOf('?');
      const path = queryStart === -1 ? request.url : request.url.slice(0, queryStart);
      return { method: request.method, url: path };
    },
  },
} satisfies NonNullable<FastifyServerOptions['logger']>;

interface LogStream {
  write(message: string): void;
}

export interface BuildAppDependencies {
  store?: RoomStore;
  tokens?: TokenService;
  now?: () => Date;
  logger?: false;
  loggerStream?: LogStream;
}

export function buildApp(
  config: AppConfig,
  dependencies: BuildAppDependencies = {},
): FastifyInstance {
  const logger =
    dependencies.logger === false
      ? false
      : dependencies.loggerStream
        ? { ...PRODUCTION_LOGGER, stream: dependencies.loggerStream }
        : PRODUCTION_LOGGER;
  const app: FastifyInstance = Fastify({ logger });
  const store = dependencies.store ?? new InMemoryRoomStore();
  const tokens = dependencies.tokens ?? new TokenService();
  const now = dependencies.now ?? (() => new Date());
  const roomService = new RoomService(store, tokens, now);

  app.setErrorHandler((error: FastifyError, request, reply) => {
    const statusCode = error.statusCode;
    if (statusCode !== undefined && statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send({ code: 'INVALID_REQUEST' });
    }

    request.log.error(
      { errorName: 'UnexpectedError', requestId: request.id },
      'request failed',
    );
    return reply.code(500).send({ code: 'INTERNAL_ERROR' });
  });
  app.setNotFoundHandler((_request, reply) => {
    return reply.code(404).send({ code: 'NOT_FOUND' });
  });

  app.register(websocket);
  app.register(roomRoutes, {
    roomService,
    publicBaseUrl: config.PUBLIC_BASE_URL,
  });

  return app;
}
