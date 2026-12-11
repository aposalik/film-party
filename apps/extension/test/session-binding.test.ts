import { describe, expect, it, vi } from 'vitest';
import { SerializedOperations } from '../src/background/session-state-coordinator.js';
import { dispatchSessionBoundControl, matchesSessionNonce } from '../src/session-binding.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function flush(): Promise<void> {
  for (let index = 0; index < 4; index += 1) await Promise.resolve();
}

describe('session nonce binding', () => {
  it('rejects an old or missing nonce after session replacement', () => {
    const currentNonce = 'nonce-new';

    expect(matchesSessionNonce('nonce-old', currentNonce)).toBe(false);
    expect(matchesSessionNonce(undefined, currentNonce)).toBe(false);
    expect(matchesSessionNonce(null, currentNonce)).toBe(false);
  });

  it('accepts the current session nonce', () => {
    expect(matchesSessionNonce('nonce-current', 'nonce-current')).toBe(true);
  });

  it('rejects stale controls without sending them', async () => {
    const send = vi.fn(async () => ({ ok: true }));

    await expect(dispatchSessionBoundControl(
      'nonce-old',
      async () => ({ sessionNonce: 'nonce-new' }),
      async () => true,
      send,
    )).resolves.toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it('does not hold the lifecycle queue while a voice prompt is unresolved', async () => {
    const queue = new SerializedOperations();
    const voiceResponse = deferred<{ ok: boolean }>();
    const voiceDispatch = dispatchSessionBoundControl(
      'nonce-current',
      async () => ({ sessionNonce: 'nonce-current' }),
      async () => true,
      () => voiceResponse.promise,
    );
    await flush();

    const lifecycleEvents: string[] = [];
    await queue.run(async () => {
      lifecycleEvents.push('stop-completed');
    });
    expect(lifecycleEvents).toEqual(['stop-completed']);

    voiceResponse.resolve({ ok: true });
    await expect(voiceDispatch).resolves.toBe(true);
  });
});
