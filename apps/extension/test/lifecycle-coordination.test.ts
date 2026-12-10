import { describe, expect, it, vi } from 'vitest';
import {
  OrderedCurrentWork,
  clearRetryTimer,
  applyRemoteAnswerWithRecovery,
  resetVoiceAfterPeerReplacement,
  schedulePeerRetry,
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
  it('clears retry handles idempotently so settled retries cannot fire', () => {
    const target = { retryTimer: 42 };
    const clear = vi.fn();

    clearRetryTimer(target, clear);
    clearRetryTimer(target, clear);

    expect(target.retryTimer).toBeNull();
    expect(clear).toHaveBeenCalledOnce();
    expect(clear).toHaveBeenCalledWith(42);
  });

  it('leaves no active timer when retry cap cancels the pending retry', () => {
    const callbacks: Array<() => void> = [];
    const target = { retryTimer: null as number | null };
    const retry = vi.fn();
    const peer = {};
    let handle: number;
    handle = schedulePeerRetry(
      peer,
      () => true,
      (callback) => {
        callbacks.push(callback);
        return callbacks.length;
      },
      750,
      () => {
        if (target.retryTimer !== handle) return;
        retry();
      },
    ) as number;
    target.retryTimer = handle;

    clearRetryTimer(target, () => undefined);
    callbacks[0]?.();

    expect(target.retryTimer).toBeNull();
    expect(retry).not.toHaveBeenCalled();
  });

  it('cancels a pending retry when the current answer settles', () => {
    const callbacks: Array<() => void> = [];
    const target = { retryTimer: null as number | null };
    const retry = vi.fn();
    const peer = {};
    let handle: number;
    handle = schedulePeerRetry(
      peer,
      () => true,
      (callback) => {
        callbacks.push(callback);
        return callbacks.length;
      },
      750,
      () => {
        if (target.retryTimer !== handle) return;
        retry();
      },
    ) as number;
    target.retryTimer = handle;

    clearRetryTimer(target, () => undefined);
    callbacks[0]?.();

    expect(target.retryTimer).toBeNull();
    expect(retry).not.toHaveBeenCalled();
  });

  it('does not fire a retry after its peer identity becomes stale', () => {
    const callbacks: Array<() => void> = [];
    const peerA = { id: 'peer-a' };
    const peerB = { id: 'peer-b' };
    let currentPeer = peerA;
    const retry = vi.fn();
    const schedule = (callback: () => void) => {
      callbacks.push(callback);
      return callbacks.length;
    };

    schedulePeerRetry(peerA, (peer) => peer === currentPeer, schedule, 750, retry);
    currentPeer = peerB;
    callbacks[0]?.();
    expect(retry).not.toHaveBeenCalled();

    schedulePeerRetry(peerB, (peer) => peer === currentPeer, schedule, 750, retry);
    callbacks[1]?.();
    expect(retry).toHaveBeenCalledOnce();
  });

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
    const audioCleanup = deferred<void>();
    const events: string[] = [];
    const timeouts: Array<() => void> = [];
    const scheduler: TimeoutScheduler = {
      set: (callback) => {
        timeouts.push(callback);
        return timeouts.length;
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
          return audioCleanup.promise;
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

    expect(timeouts).toHaveLength(2);
    for (const timeout of timeouts) timeout();
    await shutdown;
    expect(events.at(-1)).toBe('ack');

    voiceCleanup.reject(new Error('late voice cleanup failure'));
    audioCleanup.reject(new Error('late audio cleanup failure'));
    await flush();
  });

  it('replaces a current peer before retrying its rejected answer', async () => {
    const events: string[] = [];
    const failedPeer = { id: 'failed' };
    const replacementPeer = { id: 'replacement' };
    let currentPeer = failedPeer;
    const failedPeerIce = [{ candidate: 'failed-peer-candidate' }];
    let remoteIce = failedPeerIce;
    const clearNegotiating = vi.fn();
    const scheduleRetry = vi.fn();
    const notifyFailure = vi.fn();
    const setRemoteDescription = vi.fn(async () => {
      throw new Error('rejected answer');
    });

    await expect(applyRemoteAnswerWithRecovery(
      setRemoteDescription,
      () => currentPeer === failedPeer,
      {
        clearNegotiating: () => {
          events.push('negotiation:clear');
          clearNegotiating();
        },
        replacePeer: async () => {
          events.push('failed-peer:close');
          currentPeer = replacementPeer;
          remoteIce = [];
          return true;
        },
        scheduleRetry: () => {
          events.push('replacement-peer:offer');
          scheduleRetry();
        },
        notifyFailure,
      },
    )).resolves.toBe(true);

    expect(setRemoteDescription).toHaveBeenCalledOnce();
    expect(events).toEqual([
      'negotiation:clear',
      'failed-peer:close',
      'replacement-peer:offer',
    ]);
    expect(remoteIce).not.toBe(failedPeerIce);
    expect(remoteIce).toEqual([]);
    expect(clearNegotiating).toHaveBeenCalledOnce();
    expect(scheduleRetry).toHaveBeenCalledOnce();
    expect(notifyFailure).toHaveBeenCalledOnce();
  });

  it('does not let a stale answer failure replace the current peer', async () => {
    const answer = deferred<void>();
    let isCurrent = true;
    const replacePeer = vi.fn(async () => true);
    const clearNegotiating = vi.fn();
    const scheduleRetry = vi.fn();
    const notifyFailure = vi.fn();

    const recovery = applyRemoteAnswerWithRecovery(
      () => answer.promise,
      () => isCurrent,
      { clearNegotiating, replacePeer, scheduleRetry, notifyFailure },
    );
    await flush();
    isCurrent = false;
    answer.reject(new Error('stale rejected answer'));

    await expect(recovery).resolves.toBe(false);
    expect(replacePeer).not.toHaveBeenCalled();
    expect(clearNegotiating).not.toHaveBeenCalled();
    expect(scheduleRetry).not.toHaveBeenCalled();
    expect(notifyFailure).not.toHaveBeenCalled();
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
