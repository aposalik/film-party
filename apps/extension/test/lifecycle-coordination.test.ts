import { describe, expect, it, vi } from 'vitest';
import {
  OrderedCurrentWork,
  resetVoiceAfterPeerReplacement,
  shutdownSessionResources,
  VOICE_CLEANUP_TIMEOUT_MS,
  type TimeoutScheduler,
} from '../src/offscreen/lifecycle-coordination.js';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

async function flush(): Promise<void> {
  for (let index = 0; index < 4; index += 1) await Promise.resolve();
}

describe('offscreen lifecycle coordination', () => {
  it('preserves wire order and skips queued work for a stale peer identity', async () => {
    const firstPeer = { id: 'first' };
    const replacementPeer = { id: 'replacement' };
    let currentPeer = firstPeer;
    const firstStep = deferred<void>();
    const events: string[] = [];
    const queue = new OrderedCurrentWork((peer: typeof firstPeer) => peer === currentPeer);

    const first = queue.enqueue(firstPeer, async (isCurrent) => {
      events.push('first:start');
      await firstStep.promise;
      events.push(`first:current:${String(isCurrent())}`);
    });
    const second = queue.enqueue(firstPeer, async () => {
      events.push('second:start');
    });
    const nonPeerWork = queue.enqueue(
      firstPeer,
      async (isCurrent) => {
        events.push(`non-peer:current:${String(isCurrent())}`);
      },
      false,
    );

    await flush();
    expect(events).toEqual(['first:start']);

    currentPeer = replacementPeer;
    firstStep.resolve();
    await Promise.all([first, second, nonPeerWork]);

    expect(events).toEqual([
      'first:start',
      'first:current:false',
      'non-peer:current:false',
    ]);
  });

  it('stops movie and network resources before bounded STOP acknowledgement settles', async () => {
    expect(VOICE_CLEANUP_TIMEOUT_MS).toBeGreaterThan(0);
    expect(VOICE_CLEANUP_TIMEOUT_MS).toBeLessThanOrEqual(2_000);

    const voiceCleanup = deferred<void>();
    const events: string[] = [];
    let fireTimeout: () => void = () => {
      throw new Error('Timeout was not scheduled');
    };
    const scheduler: TimeoutScheduler = {
      set: (callback) => {
        fireTimeout = callback;
        return 1;
      },
      clear: vi.fn(),
    };

    const shutdown = shutdownSessionResources(
      {
        disposeVoice: () => {
          events.push('voice:begin');
          return voiceCleanup.promise;
        },
        stopMovieTracks: () => events.push('tracks:stop'),
        closeSocket: () => events.push('socket:close'),
        closePeer: () => events.push('peer:close'),
        closeAudio: () => {
          events.push('audio:begin');
          return Promise.resolve();
        },
      },
      scheduler,
    ).then(() => events.push('ack'));

    await flush();
    expect(events).toEqual([
      'voice:begin',
      'tracks:stop',
      'socket:close',
      'peer:close',
      'audio:begin',
    ]);

    fireTimeout?.();
    await shutdown;
    expect(events.at(-1)).toBe('ack');

    voiceCleanup.reject(new Error('late cleanup failure'));
    await flush();
  });

  it('publishes canonical all-off voice state for a replacement peer', () => {
    const target = { localVoiceState: { enabled: true, muted: true } };
    const publish = vi.fn();

    resetVoiceAfterPeerReplacement(target, publish);

    expect(target.localVoiceState).toEqual({ enabled: false, muted: false });
    expect(publish).toHaveBeenCalledWith({
      type: 'VOICE_STATUS',
      localPhase: 'off',
      remoteEnabled: false,
      remoteMuted: false,
      remoteVolume: 1,
    });
  });
});
