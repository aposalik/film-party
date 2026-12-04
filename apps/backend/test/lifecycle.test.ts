import { randomBytes, randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import {
  ClientMessageSchema,
  ServerMessageSchema,
  type ServerMessage,
} from '@watch-together/protocol';
import type { FastifyInstance } from 'fastify';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { ConfigSchema } from '../src/config.js';
import { DEFAULT_HTTP_GUARD_CONFIG, HttpGuard } from '../src/http/http-guard.js';
import { ConnectionRegistry } from '../src/realtime/connection-registry.js';
import { InMemoryRoomStore } from '../src/rooms/in-memory-room-store.js';
import { RoomDomainError } from '../src/rooms/room-errors.js';
import { RoomService } from '../src/rooms/room-service.js';
import { TokenService } from '../src/security/token-service.js';
import { createTestApp, TEST_NOW } from './helpers/test-app.js';

const apps: FastifyInstance[] = [];
const sockets: WebSocket[] = [];

async function appForTest(options: Parameters<typeof createTestApp>[0] = {}) {
  const app = await createTestApp(options);
  apps.push(app);
  return app;
}

async function createRoom(app: FastifyInstance) {
  const response = await app.inject({ method: 'POST', url: '/v1/rooms' });
  expect(response.statusCode).toBe(201);
  return response.json<{ roomId: string; hostToken: string; inviteUrl: string }>();
}

async function joinRoom(app: FastifyInstance, room: Awaited<ReturnType<typeof createRoom>>) {
  const inviteToken = new URL(room.inviteUrl).hash.slice('#token='.length);
  const response = await app.inject({
    method: 'POST',
    url: '/v1/rooms/join',
    payload: { roomId: room.roomId, inviteToken },
  });
  expect(response.statusCode).toBe(200);
  return response.json<{ viewerToken: string }>();
}

function fakeToken(): string {
  return randomBytes(32).toString('base64url');
}

function logCapture() {
  const stream = new PassThrough();
  stream.setEncoding('utf8');
  let output = '';
  stream.on('data', (chunk: string) => {
    output += chunk;
  });
  return { stream, read: () => output };
}

function clientAuthenticate(token: string): string {
  return JSON.stringify(
    ClientMessageSchema.parse({
      protocolVersion: 1,
      eventId: randomUUID(),
      sentAt: TEST_NOW.toISOString(),
      type: 'session.authenticate',
      payload: { token },
    }),
  );
}

async function connect(app: FastifyInstance, roomId: string): Promise<WebSocket> {
  if (!app.server.listening) await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP address');
  const socket = new WebSocket(`ws://127.0.0.1:${address.port}/v1/rooms/${roomId}/socket`);
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  return socket;
}

function nextMessageOfType<Type extends ServerMessage['type']>(
  socket: WebSocket,
  type: Type,
): Promise<Extract<ServerMessage, { type: Type }>> {
  return new Promise((resolve, reject) => {
    const onMessage = (data: WebSocket.RawData) => {
      try {
        const message = ServerMessageSchema.parse(JSON.parse(data.toString()));
        if (message.type !== type) return;
        cleanup();
        resolve(message as Extract<ServerMessage, { type: Type }>);
      } catch (error) {
        cleanup();
        reject(error);
      }
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      socket.off('message', onMessage);
      socket.off('error', onError);
    };
    socket.on('message', onMessage);
    socket.once('error', onError);
  });
}

function nextClose(socket: WebSocket): Promise<{ code: number; reason: string }> {
  return new Promise((resolve) => {
    socket.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
  });
}

async function authenticate(socket: WebSocket, token: string): Promise<void> {
  const authenticated = nextMessageOfType(socket, 'session.authenticated');
  socket.send(clientAuthenticate(token));
  await authenticated;
}

async function expectRoomError(operation: Promise<unknown>, code: RoomDomainError['code']) {
  await expect(operation).rejects.toMatchObject({ code });
}

function serverEndedEvent(reason: 'host-ended' | 'server-restart'): ServerMessage {
  return ServerMessageSchema.parse({
    protocolVersion: 1,
    eventId: randomUUID(),
    sentAt: TEST_NOW.toISOString(),
    type: 'room.ended',
    payload: { reason },
  });
}

class FailingEndStore extends InMemoryRoomStore {
  override async endRoom(): Promise<never> {
    throw new Error('END_STORE_SECRET');
  }
}

class ControlledSweepStore extends InMemoryRoomStore {
  readonly sweepCalls: number[] = [];
  #pending: Array<{ resolve: (removed: number) => void; reject: (error: Error) => void }> = [];

  override async sweep(nowMs: number): Promise<number> {
    this.sweepCalls.push(nowMs);
    return new Promise<number>((resolve, reject) => {
      this.#pending.push({ resolve, reject });
    });
  }

  resolveNext(removed = 0): void {
    const pending = this.#pending.shift();
    if (!pending) throw new Error('No sweep is pending');
    pending.resolve(removed);
  }
}

class RejectingSweepStore extends InMemoryRoomStore {
  readonly sweepCalls: number[] = [];

  override async sweep(nowMs: number): Promise<number> {
    this.sweepCalls.push(nowMs);
    throw new Error('SWEEP_DATABASE_SECRET');
  }
}

class NeverResolvingSweepStore extends InMemoryRoomStore {
  readonly sweepCalls: number[] = [];

  override async sweep(nowMs: number): Promise<number> {
    this.sweepCalls.push(nowMs);
    return new Promise<number>(() => undefined);
  }
}

class GatedAuthenticationStore extends InMemoryRoomStore {
  readonly started: Promise<void>;
  #markStarted: () => void = () => undefined;
  #releaseGate: () => void = () => undefined;
  #blockNextGet = true;
  readonly #gate: Promise<void>;

  constructor() {
    super();
    this.started = new Promise<void>((resolve) => {
      this.#markStarted = resolve;
    });
    this.#gate = new Promise<void>((resolve) => {
      this.#releaseGate = resolve;
    });
  }

  release(): void {
    this.#releaseGate();
  }

  override async get(roomId: string) {
    if (this.#blockNextGet) {
      this.#blockNextGet = false;
      this.#markStarted();
      await this.#gate;
    }
    return super.get(roomId);
  }
}

afterEach(async () => {
  vi.useRealTimers();
  for (const socket of sockets.splice(0)) {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      socket.terminate();
    }
  }
  await Promise.allSettled(apps.splice(0).map((app) => app.close()));
});

describe('health and host DELETE lifecycle', () => {
  it('returns an exact cache-disabled health response without internals', async () => {
    const app = await appForTest();

    const response = await app.inject({ method: 'GET', url: '/health' });

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toEqual({ status: 'ok', protocolVersion: 1 });
    expect(Object.keys(response.json())).toEqual(['status', 'protocolVersion']);
  });

  it('uses strict UUID and bearer parsing without room enumeration', async () => {
    const app = await appForTest();
    const room = await createRoom(app);
    const malformedHeaders = [
      undefined,
      'Bearer',
      'Bearer ',
      `bearer ${fakeToken()}`,
      `Bearer  ${fakeToken()}`,
      `Bearer ${fakeToken()} extra`,
      `Basic ${fakeToken()}`,
      'Bearer abc+',
    ];

    for (const authorization of malformedHeaders) {
      const response = await app.inject({
        method: 'DELETE',
        url: `/v1/rooms/${room.roomId}`,
        ...(authorization === undefined ? {} : { headers: { authorization } }),
      });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ code: 'UNAUTHORIZED' });
    }

    const invalidParam = await app.inject({
      method: 'DELETE',
      url: '/v1/rooms/not-a-uuid',
      headers: { authorization: `Bearer ${fakeToken()}` },
    });
    expect(invalidParam.statusCode).toBe(400);
    expect(invalidParam.json()).toEqual({ code: 'INVALID_REQUEST' });

    for (const attempt of [
      { roomId: room.roomId, token: fakeToken() },
      { roomId: randomUUID(), token: fakeToken() },
    ]) {
      const response = await app.inject({
        method: 'DELETE',
        url: `/v1/rooms/${attempt.roomId}`,
        headers: { authorization: `Bearer ${attempt.token}` },
      });
      expect(response.statusCode).toBe(401);
      expect(response.json()).toEqual({ code: 'UNAUTHORIZED' });
    }

    const misplacedToken = fakeToken();
    const queryCredential = await app.inject({
      method: 'DELETE',
      url: `/v1/rooms/${room.roomId}?token=${misplacedToken}`,
    });
    const bodyCredential = await app.inject({
      method: 'DELETE',
      url: `/v1/rooms/${room.roomId}`,
      payload: { token: misplacedToken },
    });
    expect(queryCredential.statusCode).toBe(401);
    expect(bodyCredential.statusCode).toBe(401);
  });

  it('rejects a viewer, lets the host end once, and makes the second delete unauthorized', async () => {
    const app = await appForTest();
    const room = await createRoom(app);
    const viewer = await joinRoom(app, room);

    const viewerResponse = await app.inject({
      method: 'DELETE',
      url: `/v1/rooms/${room.roomId}`,
      headers: { authorization: `Bearer ${viewer.viewerToken}` },
    });
    expect(viewerResponse.statusCode).toBe(403);
    expect(viewerResponse.json()).toEqual({ code: 'HOST_REQUIRED' });

    const ended = await app.inject({
      method: 'DELETE',
      url: `/v1/rooms/${room.roomId}`,
      headers: { authorization: `Bearer ${room.hostToken}` },
    });
    expect(ended.statusCode).toBe(204);
    expect(ended.body).toBe('');

    const repeated = await app.inject({
      method: 'DELETE',
      url: `/v1/rooms/${room.roomId}`,
      headers: { authorization: `Bearer ${room.hostToken}` },
    });
    expect(repeated.statusCode).toBe(401);
    expect(repeated.json()).toEqual({ code: 'UNAUTHORIZED' });
  });

  it('sends one schema-valid host-ended event to both roles before clean close', async () => {
    const registry = new ConnectionRegistry();
    const app = await appForTest({ registry });
    const room = await createRoom(app);
    const viewer = await joinRoom(app, room);
    const hostSocket = await connect(app, room.roomId);
    await authenticate(hostSocket, room.hostToken);
    const viewerSocket = await connect(app, room.roomId);
    await authenticate(viewerSocket, viewer.viewerToken);

    const hostEnded = nextMessageOfType(hostSocket, 'room.ended');
    const viewerEnded = nextMessageOfType(viewerSocket, 'room.ended');
    const hostClosed = nextClose(hostSocket);
    const viewerClosed = nextClose(viewerSocket);
    const response = await app.inject({
      method: 'DELETE',
      url: `/v1/rooms/${room.roomId}`,
      headers: { authorization: `Bearer ${room.hostToken}` },
    });

    expect(response.statusCode).toBe(204);
    expect((await hostEnded).payload).toEqual({ reason: 'host-ended' });
    expect((await viewerEnded).payload).toEqual({ reason: 'host-ended' });
    expect(await hostClosed).toEqual({ code: 1000, reason: 'Room ended' });
    expect(await viewerClosed).toEqual({ code: 1000, reason: 'Room ended' });
    expect(registry.roomCount).toBe(0);
  });

  it('closes a pending authentication when room termination wins the race', async () => {
    const store = new GatedAuthenticationStore();
    const registry = new ConnectionRegistry();
    const app = await appForTest({ store, registry });
    const room = await createRoom(app);
    const socket = await connect(app, room.roomId);
    const observed: ServerMessage[] = [];
    socket.on('message', (data) => {
      observed.push(ServerMessageSchema.parse(JSON.parse(data.toString())));
    });
    const closed = nextClose(socket);

    socket.send(clientAuthenticate(room.hostToken));
    await store.started;
    expect(await store.endRoom(room.roomId, TEST_NOW.getTime())).toEqual({
      status: 'ended',
      endedAtMs: TEST_NOW.getTime(),
    });
    expect(registry.closeRoom(room.roomId, serverEndedEvent('host-ended'))).toBe(1);
    expect(await closed).toEqual({ code: 1000, reason: 'Room ended' });

    store.release();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(observed).toEqual([]);
    expect(registry.roomCount).toBe(0);
  });

  it('does not leak authorization or unexpected store errors in responses or logs', async () => {
    const capture = logCapture();
    const token = fakeToken();
    const app = buildApp(ConfigSchema.parse({ PUBLIC_BASE_URL: 'https://watch.example' }), {
      store: new FailingEndStore(),
      now: () => TEST_NOW,
      loggerStream: capture.stream,
      sweepIntervalMs: false,
    });
    await app.ready();
    apps.push(app);
    const room = await createRoom(app);

    const response = await app.inject({
      method: 'DELETE',
      url: `/v1/rooms/${room.roomId}`,
      headers: { authorization: `Bearer ${room.hostToken}` },
    });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ code: 'INTERNAL_ERROR' });
    expect(response.body).not.toContain(room.hostToken);
    expect(response.body).not.toContain('END_STORE_SECRET');
    expect(capture.read()).not.toContain(room.hostToken);
    expect(capture.read()).not.toContain(token);
    expect(capture.read()).not.toContain('END_STORE_SECRET');
    expect(capture.read()).toContain('UnexpectedError');
  });

  it('returns a stable 429 when the create route admission budget is exhausted', async () => {
    const httpGuard = new HttpGuard({
      nowMs: () => 0,
      config: {
        ...DEFAULT_HTTP_GUARD_CONFIG,
        perIp: {
          ...DEFAULT_HTTP_GUARD_CONFIG.perIp,
          create: { capacity: 1, refillPerSecond: 0 },
        },
        global: {
          ...DEFAULT_HTTP_GUARD_CONFIG.global,
          create: { capacity: 1, refillPerSecond: 0 },
        },
      },
    });
    const app = await appForTest({ httpGuard });

    expect((await app.inject({ method: 'POST', url: '/v1/rooms' })).statusCode).toBe(201);
    const limited = await app.inject({ method: 'POST', url: '/v1/rooms' });

    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toEqual({ code: 'RATE_LIMITED' });
  });
});

describe('atomic room termination and retention', () => {
  function setup() {
    let now = TEST_NOW;
    const store = new InMemoryRoomStore();
    const service = new RoomService(store, new TokenService(), () => now);
    return { store, service, setNow: (value: Date) => (now = value) };
  }

  it('atomically stores the exact end timestamp and treats ended as missing', async () => {
    const { store, service, setNow } = setup();
    const room = await service.createRoom('https://watch.example');
    const endedAt = new Date(TEST_NOW.getTime() + 12_345);
    setNow(endedAt);

    await expect(service.endRoom(room.roomId)).resolves.toEqual({ endedAtMs: endedAt.getTime() });
    expect((await store.get(room.roomId))?.endedAtMs).toBe(endedAt.getTime());
    await expectRoomError(service.endRoom(room.roomId), 'ROOM_NOT_FOUND');
    await expectRoomError(service.endRoom(randomUUID()), 'ROOM_NOT_FOUND');
  });

  it('rejects authentication and every domain mutation after termination', async () => {
    const { service } = setup();
    const room = await service.createRoom('https://watch.example');
    await service.endRoom(room.roomId);

    await expectRoomError(service.requireRoom(room.roomId), 'ROOM_NOT_FOUND');
    await expectRoomError(service.authenticate(room.roomId, room.hostToken), 'ROOM_NOT_FOUND');
    await expectRoomError(
      service.joinRoom(room.roomId, room.viewerInviteToken),
      'ROOM_NOT_FOUND',
    );
    await expectRoomError(service.appendChat(room.roomId, 'host', 'late'), 'ROOM_NOT_FOUND');
    await expectRoomError(
      service.acceptViewerCommand(room.roomId, {
        commandId: randomUUID(),
        baseRevision: 0,
        action: 'play',
      }),
      'ROOM_NOT_FOUND',
    );
    await expectRoomError(
      service.applyHostState(room.roomId, {
        revision: 1,
        status: 'playing',
        sourceKind: null,
        positionMs: 0,
        durationMs: null,
        updatedAt: TEST_NOW.toISOString(),
      }),
      'ROOM_NOT_FOUND',
    );
  });

  it('prevents a concurrently invoked write from mutating after termination wins', async () => {
    const { store, service } = setup();
    const room = await service.createRoom('https://watch.example');

    const [ended, lateWrite] = await Promise.allSettled([
      service.endRoom(room.roomId),
      service.appendChat(room.roomId, 'host', 'must not commit'),
    ]);

    expect(ended.status).toBe('fulfilled');
    expect(lateWrite).toMatchObject({
      status: 'rejected',
      reason: expect.objectContaining({ code: 'ROOM_NOT_FOUND' }),
    });
    expect((await store.get(room.roomId))?.chat).toEqual([]);
  });

  it('retains ended data until the exact fifteen-minute boundary', async () => {
    const { store, service } = setup();
    const room = await service.createRoom('https://watch.example');
    await service.endRoom(room.roomId);
    const endedAt = (await store.get(room.roomId))?.endedAtMs;
    if (endedAt === null || endedAt === undefined) throw new Error('Missing end time');

    expect(await store.sweep(endedAt + 15 * 60_000 - 1)).toBe(0);
    expect(await store.get(room.roomId)).toBeDefined();
    expect(await store.sweep(endedAt + 15 * 60_000)).toBe(1);
    expect(await store.get(room.roomId)).toBeUndefined();
  });
});

describe('ConnectionRegistry lifecycle closure', () => {
  function fakeSocket() {
    return {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      send: vi.fn(),
      close: vi.fn(),
      terminate: vi.fn(),
    } as unknown as WebSocket;
  }

  it('closes only the selected room once and removes ownership before stale releases', () => {
    const registry = new ConnectionRegistry();
    const host = fakeSocket();
    const viewer = fakeSocket();
    const other = fakeSocket();
    registry.trackPending('target', host);
    registry.claim('target', 'host', host);
    registry.trackPending('target', viewer);
    registry.claim('target', 'viewer', viewer);
    registry.trackPending('other', other);
    registry.claim('other', 'host', other);
    const event = serverEndedEvent('host-ended');

    expect(registry.closeRoom('target', event)).toBe(2);
    expect(host.send).toHaveBeenCalledOnce();
    expect(viewer.send).toHaveBeenCalledOnce();
    expect(other.send).not.toHaveBeenCalled();
    expect(host.send).toHaveBeenCalledWith(JSON.stringify(event));
    expect(host.close).toHaveBeenCalledWith(1000, 'Room ended');
    expect(viewer.close).toHaveBeenCalledWith(1000, 'Room ended');
    expect(registry.snapshot('target')).toEqual({
      hostConnected: false,
      viewerConnected: false,
    });
    expect(registry.release('target', 'host', host)).toBe(false);
    expect(registry.closeRoom('target', event)).toBe(0);
    expect(registry.roomCount).toBe(1);
  });

  it('closes every room with one server-restart event and clears all maps', () => {
    const registry = new ConnectionRegistry();
    const first = fakeSocket();
    const second = fakeSocket();
    registry.trackPending('one', first);
    registry.claim('one', 'host', first);
    registry.trackPending('two', second);
    registry.claim('two', 'viewer', second);
    const events = new Map<string, ServerMessage>();

    expect(
      registry.closeAll((roomId) => {
        const event = serverEndedEvent('server-restart');
        events.set(roomId, event);
        return event;
      }),
    ).toBe(2);
    expect(first.send).toHaveBeenCalledWith(JSON.stringify(events.get('one')));
    expect(second.send).toHaveBeenCalledWith(JSON.stringify(events.get('two')));
    expect(events.get('one')?.eventId).not.toBe(events.get('two')?.eventId);
    for (const socket of [first, second]) {
      expect(socket.send).toHaveBeenCalledOnce();
      expect(socket.close).toHaveBeenCalledWith(1012, 'Service restart');
    }
    expect(registry.roomCount).toBe(0);
    expect(registry.closeAll(serverEndedEvent('server-restart'))).toBe(0);
  });
});

describe('retention scheduler and application shutdown', () => {
  it('runs with the injected clock and skips overlapping interval ticks', async () => {
    vi.useFakeTimers();
    let now = TEST_NOW;
    const store = new ControlledSweepStore();
    const app = await appForTest({ store, now: () => now, sweepIntervalMs: 1_000 });

    now = new Date(TEST_NOW.getTime() + 1_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(store.sweepCalls).toEqual([now.getTime()]);

    now = new Date(TEST_NOW.getTime() + 4_000);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(store.sweepCalls).toHaveLength(1);

    store.resolveNext();
    await Promise.resolve();
    now = new Date(TEST_NOW.getTime() + 5_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(store.sweepCalls).toEqual([
      TEST_NOW.getTime() + 1_000,
      TEST_NOW.getTime() + 5_000,
    ]);
    store.resolveNext();
    await Promise.resolve();
  });

  it('handles sweep rejection with a fixed safe log and continues scheduling', async () => {
    vi.useFakeTimers();
    const capture = logCapture();
    const store = new RejectingSweepStore();
    const app = buildApp(ConfigSchema.parse({ PUBLIC_BASE_URL: 'https://watch.example' }), {
      store,
      now: () => TEST_NOW,
      loggerStream: capture.stream,
      sweepIntervalMs: 1_000,
    });
    await app.ready();
    apps.push(app);

    await vi.advanceTimersByTimeAsync(2_000);

    expect(store.sweepCalls.length).toBeGreaterThanOrEqual(1);
    expect(capture.read()).toContain('RoomSweepError');
    expect(capture.read()).not.toContain('SWEEP_DATABASE_SECRET');
  });

  it('clears the timer and awaits an in-flight sweep during close', async () => {
    vi.useFakeTimers();
    const store = new ControlledSweepStore();
    const app = await appForTest({ store, sweepIntervalMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(store.sweepCalls).toHaveLength(1);

    let closed = false;
    const closing = app.close().then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);

    store.resolveNext();
    await closing;
    expect(closed).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(store.sweepCalls).toHaveLength(1);
    apps.splice(apps.indexOf(app), 1);
  });

  it('bounds shutdown wait for a never-resolving sweep and still closes clients', async () => {
    const capture = logCapture();
    const store = new NeverResolvingSweepStore();
    const registry = new ConnectionRegistry();
    const app = buildApp(ConfigSchema.parse({ PUBLIC_BASE_URL: 'https://watch.example' }), {
      store,
      registry,
      now: () => TEST_NOW,
      loggerStream: capture.stream,
      sweepIntervalMs: 10,
      shutdownSweepTimeoutMs: 20,
    });
    await app.ready();
    apps.push(app);
    const room = await createRoom(app);
    const socket = await connect(app, room.roomId);
    await authenticate(socket, room.hostToken);
    await vi.waitFor(() => expect(store.sweepCalls).toHaveLength(1), { timeout: 500 });
    const ended = nextMessageOfType(socket, 'room.ended');
    const closed = nextClose(socket);

    await expect(
      Promise.race([
        app.close(),
        new Promise<never>((_resolve, reject) =>
          setTimeout(() => reject(new Error('app.close timed out')), 500),
        ),
      ]),
    ).resolves.toBeUndefined();

    expect((await ended).payload).toEqual({ reason: 'server-restart' });
    expect(await closed).toEqual({ code: 1012, reason: 'Service restart' });
    expect(registry.roomCount).toBe(0);
    expect(capture.read()).toContain('RoomSweepShutdownTimeout');
    apps.splice(apps.indexOf(app), 1);
  });

  it('sends a server-restart event and 1012 close to connected clients on app shutdown', async () => {
    const registry = new ConnectionRegistry();
    const app = await appForTest({ registry });
    const room = await createRoom(app);
    const socket = await connect(app, room.roomId);
    await authenticate(socket, room.hostToken);
    const ended = nextMessageOfType(socket, 'room.ended');
    const closed = nextClose(socket);

    await app.close();

    expect((await ended).payload).toEqual({ reason: 'server-restart' });
    expect(await closed).toEqual({ code: 1012, reason: 'Service restart' });
    expect(registry.roomCount).toBe(0);
    apps.splice(apps.indexOf(app), 1);
  });
});
