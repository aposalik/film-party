import { describe, expect, it } from 'vitest';
import { SessionStateCoordinator } from '../src/background/session-state-coordinator.js';
import type { SessionState } from '../src/types.js';

function session(roomId: string): SessionState {
  return {
    roomId,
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

describe('SessionStateCoordinator', () => {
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
