import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { loadEnvFile } from 'node:process';
import { fileURLToPath } from 'node:url';
import { buildApp } from './app.js';
import { ConfigSchema } from './config.js';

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

let shutdownPromise: Promise<void> | undefined;
const handleSignal = () => {
  void shutdown();
};

function shutdown(): Promise<void> {
  if (!shutdownPromise) {
    shutdownPromise = app
      .close()
      .catch(() => {
        app.log.error({ errorName: 'ShutdownError' }, 'application shutdown failed');
      })
      .finally(() => {
        process.off('SIGINT', handleSignal);
        process.off('SIGTERM', handleSignal);
      });
  }
  return shutdownPromise;
}

process.on('SIGINT', handleSignal);
process.on('SIGTERM', handleSignal);
