import type { ClientMessage } from '@watch-together/protocol';
import type { WebSocket } from 'ws';

export interface ScalarTokenBucketLimit {
  capacity: number;
  refillPerSecond: number;
}

export interface TokenBucketLimit {
  messages: ScalarTokenBucketLimit;
  bytes: ScalarTokenBucketLimit;
}

export interface RealtimeGuardConfig {
  maxConnectionsGlobal: number;
  maxConnectionsPerIp: number;
  maxRoomEntries: number;
  framePerSocket: TokenBucketLimit;
  framePerRoom: TokenBucketLimit;
  frameGlobal: TokenBucketLimit;
  signalingPerSocket: TokenBucketLimit;
  voicePerSocket: TokenBucketLimit;
  chatPerSocket: TokenBucketLimit;
  playbackPerSocket: TokenBucketLimit;
}

const MEBIBYTE = 1024 * 1024;

function cloneScalar(limit: ScalarTokenBucketLimit): ScalarTokenBucketLimit {
  return { capacity: limit.capacity, refillPerSecond: limit.refillPerSecond };
}

function cloneLimit(limit: TokenBucketLimit): TokenBucketLimit {
  return { messages: cloneScalar(limit.messages), bytes: cloneScalar(limit.bytes) };
}

function cloneConfig(config: RealtimeGuardConfig): RealtimeGuardConfig {
  return {
    maxConnectionsGlobal: config.maxConnectionsGlobal,
    maxConnectionsPerIp: config.maxConnectionsPerIp,
    maxRoomEntries: config.maxRoomEntries,
    framePerSocket: cloneLimit(config.framePerSocket),
    framePerRoom: cloneLimit(config.framePerRoom),
    frameGlobal: cloneLimit(config.frameGlobal),
    signalingPerSocket: cloneLimit(config.signalingPerSocket),
    voicePerSocket: cloneLimit(config.voicePerSocket),
    chatPerSocket: cloneLimit(config.chatPerSocket),
    playbackPerSocket: cloneLimit(config.playbackPerSocket),
  };
}

function deepFreezeConfig(config: RealtimeGuardConfig): RealtimeGuardConfig {
  for (const limit of [
    config.framePerSocket,
    config.framePerRoom,
    config.frameGlobal,
    config.signalingPerSocket,
    config.voicePerSocket,
    config.chatPerSocket,
    config.playbackPerSocket,
  ]) {
    Object.freeze(limit.messages);
    Object.freeze(limit.bytes);
    Object.freeze(limit);
  }
  return Object.freeze(config);
}

/**
 * Defaults allow one maximum-size SDP plus normal ICE/control headroom while
 * bounding sustained work. Signaling is intentionally more generous than chat
 * and playback because ICE trickle can legitimately burst.
 */
export const DEFAULT_REALTIME_GUARD_CONFIG: RealtimeGuardConfig = deepFreezeConfig({
  maxConnectionsGlobal: 1_000,
  maxConnectionsPerIp: 32,
  maxRoomEntries: 1_000,
  framePerSocket: {
    messages: { capacity: 256, refillPerSecond: 64 },
    bytes: { capacity: 6.5 * MEBIBYTE, refillPerSecond: 1.5 * MEBIBYTE },
  },
  framePerRoom: {
    messages: { capacity: 384, refillPerSecond: 96 },
    bytes: { capacity: 10 * MEBIBYTE, refillPerSecond: 2.5 * MEBIBYTE },
  },
  frameGlobal: {
    messages: { capacity: 4_096, refillPerSecond: 1_024 },
    bytes: { capacity: 128 * MEBIBYTE, refillPerSecond: 32 * MEBIBYTE },
  },
  signalingPerSocket: {
    messages: { capacity: 128, refillPerSecond: 32 },
    bytes: { capacity: 4.5 * MEBIBYTE, refillPerSecond: 1.25 * MEBIBYTE },
  },
  voicePerSocket: {
    messages: { capacity: 12, refillPerSecond: 2 },
    bytes: { capacity: 32 * 1024, refillPerSecond: 4 * 1024 },
  },
  chatPerSocket: {
    messages: { capacity: 20, refillPerSecond: 2 },
    bytes: { capacity: 64 * 1024, refillPerSecond: 8 * 1024 },
  },
  playbackPerSocket: {
    messages: { capacity: 60, refillPerSecond: 10 },
    bytes: { capacity: 256 * 1024, refillPerSecond: 32 * 1024 },
  },
});

interface RealtimeGuardOptions {
  config?: RealtimeGuardConfig;
  nowMs?: () => number;
}

class DualTokenBucket {
  readonly #limit: TokenBucketLimit;
  #messageTokens: number;
  #byteTokens: number;
  #lastRefillMs: number;

  constructor(limit: TokenBucketLimit, nowMs: number) {
    this.#limit = cloneLimit(limit);
    this.#messageTokens = this.#limit.messages.capacity;
    this.#byteTokens = this.#limit.bytes.capacity;
    this.#lastRefillMs = nowMs;
  }

  canConsume(nowMs: number, bytes: number): boolean {
    this.#refill(nowMs);
    return this.#messageTokens >= 1 && this.#byteTokens >= bytes;
  }

  consume(bytes: number): void {
    this.#messageTokens -= 1;
    this.#byteTokens -= bytes;
  }

  #refill(nowMs: number): void {
    const elapsedMs = Math.max(0, nowMs - this.#lastRefillMs);
    if (elapsedMs === 0) return;
    this.#lastRefillMs = nowMs;
    this.#messageTokens = Math.min(
      this.#limit.messages.capacity,
      this.#messageTokens + (elapsedMs / 1_000) * this.#limit.messages.refillPerSecond,
    );
    this.#byteTokens = Math.min(
      this.#limit.bytes.capacity,
      this.#byteTokens + (elapsedMs / 1_000) * this.#limit.bytes.refillPerSecond,
    );
  }
}

interface SocketRateState {
  frame: DualTokenBucket;
  signaling: DualTokenBucket;
  voice: DualTokenBucket;
  chat: DualTokenBucket;
  playback: DualTokenBucket;
}

interface RoomRateState {
  frame: DualTokenBucket;
  activeConnections: number;
}

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
}

function assertBucket(limit: TokenBucketLimit, name: string): void {
  for (const [dimension, value] of [
    ['message capacity', limit.messages.capacity],
    ['message refill', limit.messages.refillPerSecond],
    ['byte capacity', limit.bytes.capacity],
    ['byte refill', limit.bytes.refillPerSecond],
  ] as const) {
    if (!Number.isFinite(value) || value < 0 || (dimension.includes('capacity') && value === 0)) {
      throw new Error(`${name} ${dimension} must be finite and non-negative`);
    }
  }
}

export class RealtimeGuard {
  readonly #config: RealtimeGuardConfig;
  readonly #nowMs: () => number;
  readonly #connections = new WeakMap<WebSocket, string>();
  readonly #socketRates = new WeakMap<WebSocket, SocketRateState>();
  readonly #socketRooms = new WeakMap<WebSocket, string>();
  readonly #connectionsPerIp = new Map<string, number>();
  readonly #rooms = new Map<string, RoomRateState>();
  readonly #globalFrame: DualTokenBucket;
  #activeConnections = 0;

  constructor(options: RealtimeGuardOptions = {}) {
    this.#config = cloneConfig(options.config ?? DEFAULT_REALTIME_GUARD_CONFIG);
    this.#nowMs = options.nowMs ?? Date.now;
    assertPositiveInteger(this.#config.maxConnectionsGlobal, 'maxConnectionsGlobal');
    assertPositiveInteger(this.#config.maxConnectionsPerIp, 'maxConnectionsPerIp');
    assertPositiveInteger(this.#config.maxRoomEntries, 'maxRoomEntries');
    assertBucket(this.#config.framePerSocket, 'framePerSocket');
    assertBucket(this.#config.framePerRoom, 'framePerRoom');
    assertBucket(this.#config.frameGlobal, 'frameGlobal');
    assertBucket(this.#config.signalingPerSocket, 'signalingPerSocket');
    assertBucket(this.#config.voicePerSocket, 'voicePerSocket');
    assertBucket(this.#config.chatPerSocket, 'chatPerSocket');
    assertBucket(this.#config.playbackPerSocket, 'playbackPerSocket');
    this.#globalFrame = new DualTokenBucket(this.#config.frameGlobal, this.#nowMs());
  }

  claimConnection(ip: string, socket: WebSocket): boolean {
    const claimedIp = this.#connections.get(socket);
    if (claimedIp !== undefined) return claimedIp === ip;

    const ipConnections = this.#connectionsPerIp.get(ip) ?? 0;
    if (
      this.#activeConnections >= this.#config.maxConnectionsGlobal ||
      ipConnections >= this.#config.maxConnectionsPerIp
    ) {
      return false;
    }

    const nowMs = this.#nowMs();
    this.#connections.set(socket, ip);
    this.#socketRates.set(socket, {
      frame: new DualTokenBucket(this.#config.framePerSocket, nowMs),
      signaling: new DualTokenBucket(this.#config.signalingPerSocket, nowMs),
      voice: new DualTokenBucket(this.#config.voicePerSocket, nowMs),
      chat: new DualTokenBucket(this.#config.chatPerSocket, nowMs),
      playback: new DualTokenBucket(this.#config.playbackPerSocket, nowMs),
    });
    this.#connectionsPerIp.set(ip, ipConnections + 1);
    this.#activeConnections += 1;
    return true;
  }

  releaseConnection(ip: string, socket: WebSocket): boolean {
    if (this.#connections.get(socket) !== ip) return false;

    this.#connections.delete(socket);
    this.#socketRates.delete(socket);
    this.#activeConnections -= 1;
    const ipConnections = this.#connectionsPerIp.get(ip);
    if (ipConnections === 1) this.#connectionsPerIp.delete(ip);
    else if (ipConnections !== undefined) this.#connectionsPerIp.set(ip, ipConnections - 1);

    const roomId = this.#socketRooms.get(socket);
    if (roomId !== undefined) {
      this.#socketRooms.delete(socket);
      const room = this.#rooms.get(roomId);
      if (room) {
        room.activeConnections -= 1;
        if (room.activeConnections === 0) this.#rooms.delete(roomId);
      }
    }
    return true;
  }

  allowFrame(socket: WebSocket, roomId: string, bytes: number): boolean {
    if (!Number.isFinite(bytes) || bytes < 0 || this.#connections.get(socket) === undefined) {
      return false;
    }
    const socketRates = this.#socketRates.get(socket);
    if (!socketRates) return false;

    const associatedRoom = this.#socketRooms.get(socket);
    if (associatedRoom !== undefined && associatedRoom !== roomId) return false;

    let room = this.#rooms.get(roomId);
    if (!room) {
      if (this.#rooms.size >= this.#config.maxRoomEntries) return false;
      room = {
        frame: new DualTokenBucket(this.#config.framePerRoom, this.#nowMs()),
        activeConnections: 0,
      };
      this.#rooms.set(roomId, room);
    }
    if (associatedRoom === undefined) {
      this.#socketRooms.set(socket, roomId);
      room.activeConnections += 1;
    }

    return this.#consumeCoherently(
      [socketRates.frame, room.frame, this.#globalFrame],
      bytes,
    );
  }

  allowAuthenticated(socket: WebSocket, type: ClientMessage['type'], bytes: number): boolean {
    const state = this.#socketRates.get(socket);
    if (!state || !Number.isFinite(bytes) || bytes < 0) return false;
    const bucket = this.#bucketForType(state, type);
    if (!bucket) return true;
    return this.#consumeCoherently([bucket], bytes);
  }

  stats(): { activeConnections: number; ipEntries: number; roomEntries: number } {
    return {
      activeConnections: this.#activeConnections,
      ipEntries: this.#connectionsPerIp.size,
      roomEntries: this.#rooms.size,
    };
  }

  #bucketForType(
    state: SocketRateState,
    type: ClientMessage['type'],
  ): DualTokenBucket | undefined {
    switch (type) {
      case 'signal.offer':
      case 'signal.answer':
      case 'signal.ice':
        return state.signaling;
      case 'voice.state':
        return state.voice;
      case 'chat.send':
        return state.chat;
      case 'playback.command':
      case 'playback.state':
        return state.playback;
      case 'session.authenticate':
      case 'presence.ready':
        return undefined;
    }
  }

  #consumeCoherently(buckets: DualTokenBucket[], bytes: number): boolean {
    const nowMs = this.#nowMs();
    if (!buckets.every((bucket) => bucket.canConsume(nowMs, bytes))) return false;
    for (const bucket of buckets) bucket.consume(bytes);
    return true;
  }
}
