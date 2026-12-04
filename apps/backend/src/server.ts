import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';
import { buildApp } from './app.js';
import { ConfigSchema } from './config.js';
import { createShutdownController } from './shutdown.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

function loadRootEnvironment(): void {
  const moduleRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
  const candidates = [
    process.env.INIT_CWD ? resolve(process.env.INIT_CWD, '.env') : undefined,
    resolve(moduleRoot, '.env'),
  ];

  for (const candidate of new Set(candidates)) {
    if (candidate && existsSync(candidate)) {
      loadEnvFile(candidate);
      return;
    }
  }
}

loadRootEnvironment();

const config = ConfigSchema.parse(process.env);
const app = buildApp(config);

await app.listen({ host: config.HOST, port: config.PORT });

const controller = createShutdownController({
  close: () => app.close(),
  forceClose: () => {
    for (const client of app.websocketServer.clients) {
      try {
        client.terminate();
      } catch {
        // The WebSocket is already terminal.
      }
    }
    app.server.closeAllConnections();
    try {
      app.server.close(() => undefined);
    } catch {
      // The HTTP server may already be closed.
    }
  },
  markFailed: () => {
    process.exitCode = 1;
  },
  logFailure: (errorName) => {
    app.log.error({ errorName }, 'application shutdown failed');
  },
  timeoutMs: SHUTDOWN_TIMEOUT_MS,
});

let listenersRemoved = false;
const removeSignalListeners = () => {
  if (listenersRemoved) return;
  listenersRemoved = true;
  process.off('SIGINT', handleSignal);
  process.off('SIGTERM', handleSignal);
};
const handleSignal = () => {
  void controller.shutdown().finally(removeSignalListeners);
};

process.on('SIGINT', handleSignal);
process.on('SIGTERM', handleSignal);
