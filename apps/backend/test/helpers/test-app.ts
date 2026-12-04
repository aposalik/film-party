import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/app.js';
import type { ConnectionRegistry } from '../../src/realtime/connection-registry.js';
import type { RealtimeGuard } from '../../src/realtime/realtime-guard.js';
import { ConfigSchema, type AppConfig } from '../../src/config.js';

export const TEST_NOW = new Date('2026-12-04T08:00:00.000Z');

interface TestAppOptions {
  config?: Partial<AppConfig>;
  registry?: ConnectionRegistry;
  realtimeGuard?: RealtimeGuard;
  now?: () => Date;
  socketAuthTimeoutMs?: number;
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
    ...(options.registry ? { registry: options.registry } : {}),
    ...(options.realtimeGuard ? { realtimeGuard: options.realtimeGuard } : {}),
    ...(options.socketAuthTimeoutMs === undefined
      ? {}
      : { socketAuthTimeoutMs: options.socketAuthTimeoutMs }),
  });
  await app.ready();
  return app;
}
