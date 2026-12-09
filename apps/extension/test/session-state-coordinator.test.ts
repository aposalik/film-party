import { describe, expect, it } from 'vitest';
import {
  SerializedOperations,
  SessionStateCoordinator,
} from '../src/background/session-state-coordinator.js';
import type { SessionState } from '../src/types.js';

function session(roomId: string): SessionState {
  return {
    roomId,
    sessionNonce: `nonce-${roomId}`,
    hostToken: 'host-token',
    inviteUrl: `https://watch.example/join/${roomId}`,
    androidInviteUrl: `watchtogether://join?room=${roomId}`,
    backendUrl: 'https://control.example',
    captureTabId: 7,
  };
}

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

describe('SerializedOperations', () => {
  it('runs lifecycle commands atomically in submission order', async () => {
    const queue = new SerializedOperations();
    const firstStep = deferred<void>();
    const events: string[] = [];

    const first = queue.run(async () => {
      events.push('first:start');
      await firstStep.promise;
      events.push('first:end');
    });
    const second = queue.run(async () => {
      events.push('second:start');
    });

    await flush();
    expect(events).toEqual(['first:start']);
    firstStep.resolve();
    await Promise.all([first, second]);
    expect(events).toEqual(['first:start', 'first:end', 'second:start']);
  });
});

describe('SessionStateCoordinator', () => {
  it('retries hydration after a transient read failure', async () => {
    let attempts = 0;
    const coordinator = new SessionStateCoordinator({
      read: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('transient storage failure');
        return session('room-a');
      },
      write: async () => undefined,
      remove: async () => undefined,
    });

    await expect(coordinator.ensureHydrated()).rejects.toThrow('transient storage failure');
    await coordinator.ensureHydrated();

    expect(attempts).toBe(2);
    expect(coordinator.capture()).toMatchObject({ roomId: 'room-a' });
  });

  it('requires the matching session nonce for reads and merges', async () => {
    let stored: SessionState | null = session('room-a');
    const coordinator = new SessionStateCoordinator({
      read: async () => stored,
      write: async (next) => {
        stored = next;
      },
      remove: async () => {
        stored = null;
      },
    });
    const token = coordinator.begin('room-a');

    expect(await coordinator.readMatching(token, 'nonce-old')).toBeNull();
    expect(await coordinator.mergeMatching(token, 'nonce-old', (current) => ({
      ...current,
      lastStatus: { type: 'CONNECTION_STATUS', status: 'authenticated' },
    }))).toBe(false);
    expect(stored?.lastStatus).toBeUndefined();
    expect(await coordinator.readMatching(token, 'nonce-room-a')).toMatchObject({ roomId: 'room-a' });
  });

  it('serializes merges against the latest stored session', async () => {
    let stored: SessionState | null = null;
    const coordinator = new SessionStateCoordinator({
      read: async () => stored,
      write: async (next) => {
        stored = next;
      },
      remove: async () => {
        stored = null;
      },
    });
    const token = coordinator.begin('room-a');
    await coordinator.writeInitial(token, session('room-a'));

    await Promise.all([
      coordinator.merge(token, (current) => ({
        ...current,
        lastStatus: { type: 'CONNECTION_STATUS', status: 'authenticated' },
      })),
      coordinator.merge(token, (current) => ({
        ...current,
        lastVoice: {
          type: 'VOICE_STATUS',
          localPhase: 'live',
          remoteEnabled: false,
          remoteMuted: false,
          remoteVolume: 1,
        },
      })),
    ]);

    expect(stored).toMatchObject({
      roomId: 'room-a',
      lastStatus: { status: 'authenticated' },
      lastVoice: { localPhase: 'live' },
    });
  });

  it('drops an in-flight merge after generation invalidation and removes afterward', async () => {
    let stored: SessionState | null = session('room-a');
    const blockedRead = deferred<SessionState | null>();
    let blockNextRead = false;
    const coordinator = new SessionStateCoordinator({
      read: async () => blockNextRead ? blockedRead.promise : stored,
      write: async (next) => {
        stored = next;
      },
      remove: async () => {
        stored = null;
      },
    });
    const token = coordinator.begin('room-a');
    await coordinator.writeInitial(token, stored);

    blockNextRead = true;
    const merge = coordinator.merge(token, (current) => ({
      ...current,
      lastStatus: { type: 'CONNECTION_STATUS', status: 'peer-connected' },
    }));
    await flush();

    const invalidation = coordinator.invalidate(token);
    expect(invalidation).not.toBeNull();
    blockedRead.resolve(stored);

    expect(await merge).toBe(false);
    await coordinator.removeInvalidated(invalidation!);
    expect(stored).toBeNull();
  });

  it('does not remove a replacement session with a stale invalidation token', async () => {
    let stored: SessionState | null = session('room-a');
    const coordinator = new SessionStateCoordinator({
      read: async () => stored,
      write: async (next) => {
        stored = next;
      },
      remove: async () => {
        stored = null;
      },
    });
    const oldToken = coordinator.begin('room-a');
    await coordinator.writeInitial(oldToken, session('room-a'));
    const invalidation = coordinator.invalidate(oldToken);
    const newToken = coordinator.begin('room-b');
    await coordinator.writeInitial(newToken, session('room-b'));

    expect(await coordinator.removeInvalidated(invalidation!)).toBe(false);
    expect(stored?.roomId).toBe('room-b');
  });

  it('rejects updates when the expected room no longer matches storage', async () => {
    let stored: SessionState | null = session('room-b');
    const coordinator = new SessionStateCoordinator({
      read: async () => stored,
      write: async (next) => {
        stored = next;
      },
      remove: async () => {
        stored = null;
      },
    });
    const token = coordinator.begin('room-a');

    const merged = await coordinator.merge(token, (current) => ({
      ...current,
      lastStatus: { type: 'CONNECTION_STATUS', status: 'authenticated' },
    }));

    expect(merged).toBe(false);
    expect(stored?.roomId).toBe('room-b');
  });
});
