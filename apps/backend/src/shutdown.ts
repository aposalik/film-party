export interface ShutdownControllerOptions {
  close: () => Promise<void>;
  forceClose: () => void;
  markFailed: () => void;
  logFailure: (errorName: 'ShutdownError' | 'ShutdownTimeout') => void;
  timeoutMs: number;
}

export interface ShutdownController {
  shutdown(): Promise<void>;
}

export function createShutdownController(
  options: ShutdownControllerOptions,
): ShutdownController {
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
    throw new Error('shutdown timeout must be positive');
  }

  let shutdownPromise: Promise<void> | undefined;

  return {
    shutdown(): Promise<void> {
      if (!shutdownPromise) {
        shutdownPromise = runShutdown(options);
      }
      return shutdownPromise;
    },
  };
}

async function runShutdown(options: ShutdownControllerOptions): Promise<void> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const closeOutcome = options.close().then(
    () => 'closed' as const,
    () => 'failed' as const,
  );
  const outcome = await Promise.race([
    closeOutcome,
    new Promise<'timed-out'>((resolve) => {
      timeout = setTimeout(() => resolve('timed-out'), options.timeoutMs);
    }),
  ]);
  if (timeout) clearTimeout(timeout);
  if (outcome === 'closed') return;

  options.markFailed();
  options.logFailure(outcome === 'failed' ? 'ShutdownError' : 'ShutdownTimeout');
  try {
    options.forceClose();
  } catch {
    // Force cleanup is best-effort; failure status is already recorded.
  }
}
