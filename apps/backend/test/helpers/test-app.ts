import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import type { HttpGuard } from '../../src/http/http-guard.js';
import type { ConnectionRegistry } from '../../src/realtime/connection-registry.js';
import type { RealtimeGuard } from '../../src/realtime/realtime-guard.js';
import type { RoomStore } from '../../src/rooms/room-store.js';
import { ConfigSchema, type AppConfigInput } from '../../src/config.js';

export const TEST_NOW = new Date('2026-12-04T08:00:00.000Z');

interface TestAppOptions {
  config?: Partial<AppConfigInput>;
  registry?: ConnectionRegistry;
  realtimeGuard?: RealtimeGuard;
  httpGuard?: HttpGuard;
  store?: RoomStore;
  now?: () => Date;
  socketAuthTimeoutMs?: number;
  sweepIntervalMs?: number | false;
  shutdownSweepTimeoutMs?: number;
}

export async function createTestApp(options: TestAppOptions = {}): Promise<FastifyInstance> {
  const config = ConfigSchema.parse({
    PORT: 3000,
    HOST: '127.0.0.1',
    PUBLIC_BASE_URL: 'https://watch.example',
    ...options.config,
  });
  const app = buildApp(config, {
    logger: false,
    now: options.now ?? (() => TEST_NOW),
    sweepIntervalMs: options.sweepIntervalMs ?? false,
    ...(options.shutdownSweepTimeoutMs === undefined
      ? {}
      : { shutdownSweepTimeoutMs: options.shutdownSweepTimeoutMs }),
    ...(options.registry ? { registry: options.registry } : {}),
    ...(options.realtimeGuard ? { realtimeGuard: options.realtimeGuard } : {}),
    ...(options.httpGuard ? { httpGuard: options.httpGuard } : {}),
    ...(options.store ? { store: options.store } : {}),
    ...(options.socketAuthTimeoutMs === undefined
      ? {}
      : { socketAuthTimeoutMs: options.socketAuthTimeoutMs }),
  });
  await app.ready();
  return app;
}
