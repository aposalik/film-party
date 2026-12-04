import websocket from '@fastify/websocket';
import Fastify, {
  type FastifyError,
  type FastifyInstance,
  type FastifyServerOptions,
} from 'fastify';
import type { AppConfig } from './config.js';
import { HttpGuard } from './http/http-guard.js';
import { ConnectionRegistry } from './realtime/connection-registry.js';
import { RealtimeGuard } from './realtime/realtime-guard.js';
import {
  DEFAULT_SOCKET_AUTH_TIMEOUT_MS,
  roomSocketRoutes,
  serverEvent,
} from './realtime/room-socket.js';
import { InMemoryRoomStore } from './rooms/in-memory-room-store.js';
import { RoomService } from './rooms/room-service.js';
import type { RoomStore } from './rooms/room-store.js';
import { roomRoutes } from './routes/room-routes.js';
import { testClientRoutes } from './routes/test-client-routes.js';
import { turnRoutes } from './routes/turn-routes.js';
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

const MAX_INBOUND_PAYLOAD_BYTES = 1_100_000;
const DEFAULT_SWEEP_INTERVAL_MS = 60_000;
const DEFAULT_SHUTDOWN_SWEEP_TIMEOUT_MS = 5_000;

export interface BuildAppDependencies {
  store?: RoomStore;
  tokens?: TokenService;
  registry?: ConnectionRegistry;
  realtimeGuard?: RealtimeGuard;
  httpGuard?: HttpGuard;
  now?: () => Date;
  socketAuthTimeoutMs?: number;
  sweepIntervalMs?: number | false;
  shutdownSweepTimeoutMs?: number;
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
  const registry = dependencies.registry ?? new ConnectionRegistry();
  const realtimeGuard = dependencies.realtimeGuard ?? new RealtimeGuard();
  const now = dependencies.now ?? (() => new Date());
  const httpGuard = dependencies.httpGuard ?? new HttpGuard({ nowMs: () => now().getTime() });
  const roomService = new RoomService(store, tokens, now);
  const sweepIntervalMs = dependencies.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
  const shutdownSweepTimeoutMs =
    dependencies.shutdownSweepTimeoutMs ?? DEFAULT_SHUTDOWN_SWEEP_TIMEOUT_MS;

  if (sweepIntervalMs !== false && (!Number.isFinite(sweepIntervalMs) || sweepIntervalMs <= 0)) {
    throw new Error('sweepIntervalMs must be positive or false');
  }
  if (!Number.isFinite(shutdownSweepTimeoutMs) || shutdownSweepTimeoutMs <= 0) {
    throw new Error('shutdownSweepTimeoutMs must be positive');
  }

  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  let inFlightSweep: Promise<void> | undefined;

  const runSweep = (): void => {
    if (inFlightSweep) return;
    let task: Promise<void>;
    task = (async () => {
      try {
        await store.sweep(now().getTime());
      } catch {
        app.log.error({ errorName: 'RoomSweepError' }, 'room retention sweep failed');
      }
    })().finally(() => {
      if (inFlightSweep === task) inFlightSweep = undefined;
    });
    inFlightSweep = task;
  };

  if (sweepIntervalMs !== false) {
    sweepTimer = setInterval(runSweep, sweepIntervalMs);
    sweepTimer.unref();
  }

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

  app.get('/health', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return { status: 'ok', protocolVersion: 1 } as const;
  });
  app.register(testClientRoutes);

  app.register(websocket, {
    options: { maxPayload: MAX_INBOUND_PAYLOAD_BYTES },
    errorHandler(error, socket, request) {
      if ('code' in error && error.code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') {
        socket.close(1009, 'Message too large');
        return;
      }
      request.log.error(
        { errorName: 'WebSocketTransportError', requestId: request.id },
        'websocket transport failed',
      );
      socket.close(1011, 'Internal error');
    },
  });
  app.register(roomRoutes, {
    roomService,
    publicBaseUrl: config.PUBLIC_BASE_URL,
    registry,
    httpGuard,
    now,
  });
  if (config.TURN_SECRET && config.TURN_URLS.length > 0) {
    app.register(turnRoutes, {
      roomService,
      httpGuard,
      turnSecret: config.TURN_SECRET,
      turnUrls: config.TURN_URLS,
      turnTtlSeconds: config.TURN_TTL_SECONDS,
      now,
    });
  }
  app.register(roomSocketRoutes, {
    roomService,
    registry,
    guard: realtimeGuard,
    now,
    authTimeoutMs: dependencies.socketAuthTimeoutMs ?? DEFAULT_SOCKET_AUTH_TIMEOUT_MS,
  });

  app.addHook('preClose', async () => {
    if (sweepTimer) clearInterval(sweepTimer);
    sweepTimer = undefined;

    if (inFlightSweep) {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const completed = await Promise.race([
        inFlightSweep.then(() => true),
        new Promise<false>((resolve) => {
          timeout = setTimeout(() => resolve(false), shutdownSweepTimeoutMs);
        }),
      ]);
      if (timeout) clearTimeout(timeout);
      if (!completed) {
        app.log.error(
          { errorName: 'RoomSweepShutdownTimeout' },
          'room retention sweep shutdown wait timed out',
        );
      }
    }

    registry.closeAll(() =>
      serverEvent(
        {
          type: 'room.ended',
          payload: { reason: 'server-restart' },
        },
        now,
      ),
    );
  });

  return app;
}
