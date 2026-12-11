import type { ClientMessage } from '@watch-together/protocol';
import { WebSocket } from 'ws';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REALTIME_GUARD_CONFIG,
  RealtimeGuard,
  type RealtimeGuardConfig,
  type TokenBucketLimit,
} from '../src/realtime/realtime-guard.js';

function fakeSocket(): WebSocket {
  return {} as WebSocket;
}

function bucket(
  messageCapacity: number,
  messageRefillPerSecond = 0,
  byteCapacity = 10_000_000,
  byteRefillPerSecond = 0,
): TokenBucketLimit {
  return {
    messages: { capacity: messageCapacity, refillPerSecond: messageRefillPerSecond },
    bytes: { capacity: byteCapacity, refillPerSecond: byteRefillPerSecond },
  };
}

function config(overrides: Partial<RealtimeGuardConfig> = {}): RealtimeGuardConfig {
  return {
    ...DEFAULT_REALTIME_GUARD_CONFIG,
    maxConnectionsGlobal: overrides.maxConnectionsGlobal ?? 100,
    maxConnectionsPerIp: overrides.maxConnectionsPerIp ?? 100,
    maxRoomEntries: overrides.maxRoomEntries ?? 100,
    framePerSocket: overrides.framePerSocket ?? bucket(100),
    framePerRoom: overrides.framePerRoom ?? bucket(100),
    frameGlobal: overrides.frameGlobal ?? bucket(100),
    signalingPerSocket: overrides.signalingPerSocket ?? bucket(100),
    voicePerSocket: overrides.voicePerSocket ?? bucket(100),
    chatPerSocket: overrides.chatPerSocket ?? bucket(100),
    playbackPerSocket: overrides.playbackPerSocket ?? bucket(100),
  };
}

function setup(overrides: Partial<RealtimeGuardConfig> = {}) {
  let nowMs = 0;
  const guard = new RealtimeGuard({
    config: config(overrides),
    nowMs: () => nowMs,
  });
  return {
    guard,
    advance(ms: number) {
      nowMs += ms;
    },
  };
}

function admit(guard: RealtimeGuard, socket: WebSocket, ip: string, roomId: string): void {
  expect(guard.claimConnection(ip, socket)).toBe(true);
  expect(guard.allowFrame(socket, roomId, 1)).toBe(true);
}

describe('RealtimeGuard connection admission', () => {
  it('owns an immutable copy of caller configuration after validation', () => {
    const supplied = config({ maxConnectionsGlobal: 1, maxConnectionsPerIp: 1 });
    const guard = new RealtimeGuard({ config: supplied, nowMs: () => 0 });
    const first = fakeSocket();
    const second = fakeSocket();

    supplied.maxConnectionsGlobal = 100;
    supplied.maxConnectionsPerIp = 100;
    supplied.framePerSocket.messages.capacity = 100_000;

    expect(guard.claimConnection('192.0.2.1', first)).toBe(true);
    expect(guard.claimConnection('192.0.2.2', second)).toBe(false);
    expect(Object.isFrozen(DEFAULT_REALTIME_GUARD_CONFIG)).toBe(true);
    expect(Object.isFrozen(DEFAULT_REALTIME_GUARD_CONFIG.framePerSocket.messages)).toBe(true);
  });

  it('enforces per-IP and global limits and releases identity-safely and idempotently', () => {
    const { guard } = setup({ maxConnectionsGlobal: 2, maxConnectionsPerIp: 1 });
    const first = fakeSocket();
    const second = fakeSocket();
    const third = fakeSocket();

    expect(guard.claimConnection('192.0.2.1', first)).toBe(true);
    expect(guard.claimConnection('192.0.2.1', first)).toBe(true);
    expect(guard.claimConnection('192.0.2.1', second)).toBe(false);
    expect(guard.claimConnection('192.0.2.2', second)).toBe(true);
    expect(guard.claimConnection('192.0.2.3', third)).toBe(false);

    expect(guard.releaseConnection('192.0.2.1', first)).toBe(true);
    expect(guard.releaseConnection('192.0.2.1', first)).toBe(false);
    expect(guard.claimConnection('192.0.2.3', third)).toBe(true);
    expect(guard.stats()).toEqual({
      activeConnections: 2,
      ipEntries: 2,
      roomEntries: 0,
    });

    expect(guard.releaseConnection('wrong-ip', second)).toBe(false);
    expect(guard.releaseConnection('192.0.2.2', second)).toBe(true);
    expect(guard.releaseConnection('192.0.2.3', third)).toBe(true);
    expect(guard.stats()).toEqual({
      activeConnections: 0,
      ipEntries: 0,
      roomEntries: 0,
    });
  });
});

describe('RealtimeGuard sustained frame limits', () => {
  it('limits sequential frames after prior work drains and refills with the injected clock', () => {
    const { guard, advance } = setup({
      framePerSocket: bucket(2, 1),
    });
    const socket = fakeSocket();
    expect(guard.claimConnection('192.0.2.1', socket)).toBe(true);

    expect(guard.allowFrame(socket, 'room-a', 10)).toBe(true);
    expect(guard.allowFrame(socket, 'room-a', 10)).toBe(true);
    expect(guard.allowFrame(socket, 'room-a', 10)).toBe(false);

    advance(999);
    expect(guard.allowFrame(socket, 'room-a', 10)).toBe(false);
    advance(1);
    expect(guard.allowFrame(socket, 'room-a', 10)).toBe(true);
  });

  it('enforces raw-byte capacity and refills bytes with the injected clock', () => {
    const { guard, advance } = setup({
      framePerSocket: bucket(100, 0, 10, 10),
    });
    const socket = fakeSocket();
    expect(guard.claimConnection('192.0.2.1', socket)).toBe(true);

    expect(guard.allowFrame(socket, 'room-a', 6)).toBe(true);
    expect(guard.allowFrame(socket, 'room-a', 5)).toBe(false);
    advance(100);
    expect(guard.allowFrame(socket, 'room-a', 5)).toBe(true);
  });

  it('aggregates the room budget across host and viewer sockets', () => {
    const { guard } = setup({ framePerRoom: bucket(2) });
    const host = fakeSocket();
    const viewer = fakeSocket();
    expect(guard.claimConnection('192.0.2.1', host)).toBe(true);
    expect(guard.claimConnection('192.0.2.2', viewer)).toBe(true);

    expect(guard.allowFrame(host, 'shared-room', 10)).toBe(true);
    expect(guard.allowFrame(viewer, 'shared-room', 10)).toBe(true);
    expect(guard.allowFrame(host, 'shared-room', 10)).toBe(false);
  });

  it('enforces a global budget across multiple rooms and sockets', () => {
    const { guard } = setup({ frameGlobal: bucket(2) });
    const first = fakeSocket();
    const second = fakeSocket();
    expect(guard.claimConnection('192.0.2.1', first)).toBe(true);
    expect(guard.claimConnection('192.0.2.2', second)).toBe(true);

    expect(guard.allowFrame(first, 'room-a', 10)).toBe(true);
    expect(guard.allowFrame(second, 'room-b', 10)).toBe(true);
    expect(guard.allowFrame(first, 'room-a', 10)).toBe(false);
  });

  it('does not partially debit socket or global buckets when the room scope rejects', () => {
    const { guard, advance } = setup({
      framePerSocket: bucket(1),
      framePerRoom: bucket(1, 1),
      frameGlobal: bucket(2),
    });
    const first = fakeSocket();
    const second = fakeSocket();
    expect(guard.claimConnection('192.0.2.1', first)).toBe(true);
    expect(guard.claimConnection('192.0.2.2', second)).toBe(true);

    expect(guard.allowFrame(first, 'room-a', 10)).toBe(true);
    expect(guard.allowFrame(second, 'room-a', 10)).toBe(false);
    advance(1_000);
    expect(guard.allowFrame(second, 'room-a', 10)).toBe(true);
  });

  it('bounds room state and cleans room/IP counters after disconnect', () => {
    const { guard } = setup({ maxRoomEntries: 1 });
    const first = fakeSocket();
    const second = fakeSocket();
    expect(guard.claimConnection('192.0.2.1', first)).toBe(true);
    expect(guard.claimConnection('192.0.2.2', second)).toBe(true);
    expect(guard.allowFrame(first, 'room-a', 10)).toBe(true);
    expect(guard.allowFrame(second, 'room-b', 10)).toBe(false);
    expect(guard.stats().roomEntries).toBe(1);

    expect(guard.releaseConnection('192.0.2.1', first)).toBe(true);
    expect(guard.stats().roomEntries).toBe(0);
    expect(guard.allowFrame(second, 'room-b', 10)).toBe(true);
    expect(guard.releaseConnection('192.0.2.2', second)).toBe(true);
    expect(guard.stats()).toEqual({
      activeConnections: 0,
      ipEntries: 0,
      roomEntries: 0,
    });
  });
});

describe('RealtimeGuard authenticated message limits', () => {
  it('limits voice state through an independent zero-refill bucket', () => {
    const { guard } = setup({
      signalingPerSocket: bucket(1),
      voicePerSocket: bucket(4),
    });
    const socket = fakeSocket();
    admit(guard, socket, '192.0.2.1', 'room-a');

    expect(guard.allowAuthenticated(socket, 'signal.offer', 100)).toBe(true);
    for (let index = 0; index < 4; index += 1) {
      expect(guard.allowAuthenticated(socket, 'voice.state', 100)).toBe(true);
    }
    expect(guard.allowAuthenticated(socket, 'voice.state', 100)).toBe(false);
    expect(guard.allowAuthenticated(socket, 'signal.answer', 100)).toBe(false);
  });

  it('refills one voice state token per second with the injected clock', () => {
    const { guard, advance } = setup({ voicePerSocket: bucket(1, 1) });
    const socket = fakeSocket();
    admit(guard, socket, '192.0.2.1', 'room-a');

    expect(guard.allowAuthenticated(socket, 'voice.state', 100)).toBe(true);
    expect(guard.allowAuthenticated(socket, 'voice.state', 100)).toBe(false);
    advance(999);
    expect(guard.allowAuthenticated(socket, 'voice.state', 100)).toBe(false);
    advance(1);
    expect(guard.allowAuthenticated(socket, 'voice.state', 100)).toBe(true);
  });

  it.each([
    ['signal.offer', 'signalingPerSocket'],
    ['chat.send', 'chatPerSocket'],
    ['playback.command', 'playbackPerSocket'],
  ] as const)('limits %s independently through %s', (type, limitName) => {
    const { guard } = setup({ [limitName]: bucket(1) });
    const socket = fakeSocket();
    admit(guard, socket, '192.0.2.1', 'room-a');

    expect(guard.allowAuthenticated(socket, type, 100)).toBe(true);
    expect(guard.allowAuthenticated(socket, type, 100)).toBe(false);
  });

  it('enforces the signaling raw-byte bucket independently of message capacity', () => {
    const { guard } = setup({
      signalingPerSocket: bucket(100, 0, 100, 0),
    });
    const socket = fakeSocket();
    admit(guard, socket, '192.0.2.1', 'room-a');

    expect(guard.allowAuthenticated(socket, 'signal.offer', 60)).toBe(true);
    expect(guard.allowAuthenticated(socket, 'signal.ice', 50)).toBe(false);
  });

  it('allows one maximum-size SDP plus normal ICE trickle with production defaults', () => {
    const guard = new RealtimeGuard({ nowMs: () => 0 });
    const socket = fakeSocket();
    expect(guard.claimConnection('192.0.2.1', socket)).toBe(true);

    const frames: Array<{ type: ClientMessage['type']; bytes: number }> = [
      { type: 'signal.offer', bytes: 1_050_000 },
      ...Array.from({ length: 64 }, () => ({
        type: 'signal.ice' as const,
        bytes: 1_024,
      })),
    ];
    for (const frame of frames) {
      expect(guard.allowFrame(socket, 'room-a', frame.bytes)).toBe(true);
      expect(guard.allowAuthenticated(socket, frame.type, frame.bytes)).toBe(true);
    }
  });
});
