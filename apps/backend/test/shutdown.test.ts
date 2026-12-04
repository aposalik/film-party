import { afterEach, describe, expect, it, vi } from 'vitest';
import { createShutdownController } from '../src/shutdown.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('shutdown controller', () => {
  it('closes once and shares the same promise across repeated signals', async () => {
    const close = vi.fn().mockResolvedValue(undefined);
    const forceClose = vi.fn();
    const markFailed = vi.fn();
    const logFailure = vi.fn();
    const controller = createShutdownController({
      close,
      forceClose,
      markFailed,
      logFailure,
      timeoutMs: 100,
    });

    const first = controller.shutdown();
    const second = controller.shutdown();

    expect(first).toBe(second);
    await first;
    expect(close).toHaveBeenCalledOnce();
    expect(forceClose).not.toHaveBeenCalled();
    expect(markFailed).not.toHaveBeenCalled();
    expect(logFailure).not.toHaveBeenCalled();
  });

  it('marks failure and force-closes without exposing a close rejection', async () => {
    const forceClose = vi.fn();
    const markFailed = vi.fn();
    const logFailure = vi.fn();
    const controller = createShutdownController({
      close: async () => {
        throw new Error('SHUTDOWN_DATABASE_SECRET');
      },
      forceClose,
      markFailed,
      logFailure,
      timeoutMs: 100,
    });

    await expect(controller.shutdown()).resolves.toBeUndefined();
    expect(markFailed).toHaveBeenCalledOnce();
    expect(forceClose).toHaveBeenCalledOnce();
    expect(logFailure).toHaveBeenCalledWith('ShutdownError');
    expect(JSON.stringify(logFailure.mock.calls)).not.toContain('SHUTDOWN_DATABASE_SECRET');
  });

  it('bounds a never-resolving close and force-closes with failed status', async () => {
    vi.useFakeTimers();
    const forceClose = vi.fn();
    const markFailed = vi.fn();
    const logFailure = vi.fn();
    const controller = createShutdownController({
      close: () => new Promise<void>(() => undefined),
      forceClose,
      markFailed,
      logFailure,
      timeoutMs: 50,
    });

    const shuttingDown = controller.shutdown();
    await vi.advanceTimersByTimeAsync(50);
    await shuttingDown;

    expect(markFailed).toHaveBeenCalledOnce();
    expect(forceClose).toHaveBeenCalledOnce();
    expect(logFailure).toHaveBeenCalledWith('ShutdownTimeout');
  });

  it('rejects an unsafe timeout configuration', () => {
    expect(() =>
      createShutdownController({
        close: async () => undefined,
        forceClose: () => undefined,
        markFailed: () => undefined,
        logFailure: () => undefined,
        timeoutMs: 0,
      }),
    ).toThrow(/timeout/);
  });
});
