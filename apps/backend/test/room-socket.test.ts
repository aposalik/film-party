import { randomBytes, randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import {
  ClientMessageSchema,
  ServerMessageSchema,
  type ClientMessage,
  type ServerMessage,
} from '@watch-together/protocol';
import { WebSocket } from 'ws';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../src/app.js';
import { ConfigSchema } from '../src/config.js';
import {
  ConnectionRegistry,
  MAX_OUTBOUND_BUFFER_BYTES,
} from '../src/realtime/connection-registry.js';
import {
  MAX_PENDING_FRAME_BYTES,
  MAX_PENDING_FRAME_COUNT,
  rawDataByteLength,
} from '../src/realtime/room-socket.js';
import { InMemoryRoomStore } from '../src/rooms/in-memory-room-store.js';
import { createTestApp, TEST_NOW } from './helpers/test-app.js';

const apps: Awaited<ReturnType<typeof createTestApp>>[] = [];
const sockets: WebSocket[] = [];

async function appForTest(options?: Parameters<typeof createTestApp>[0]) {
  const app = await createTestApp(options);
  apps.push(app);
  return app;
}

async function createRoom(app: Awaited<ReturnType<typeof createTestApp>>) {
  const response = await app.inject({ method: 'POST', url: '/v1/rooms' });
  expect(response.statusCode).toBe(201);
  return response.json<{
    roomId: string;
    hostToken: string;
    inviteUrl: string;
  }>();
}

async function joinRoom(
  app: Awaited<ReturnType<typeof createTestApp>>,
  room: Awaited<ReturnType<typeof createRoom>>,
) {
  const inviteToken = new URL(room.inviteUrl).hash.slice('#token='.length);
  const response = await app.inject({
    method: 'POST',
    url: '/v1/rooms/join',
    payload: { roomId: room.roomId, inviteToken },
  });
  expect(response.statusCode).toBe(200);
  return response.json<{ viewerToken: string; actorId: string }>();
}

function clientMessage(
  type: ClientMessage['type'],
  payload: ClientMessage['payload'],
): ClientMessage {
  return ClientMessageSchema.parse({
    protocolVersion: 1,
    eventId: randomUUID(),
    sentAt: TEST_NOW.toISOString(),
    type,
    payload,
  });
}

function nextServerMessages(socket: WebSocket, count = 1): Promise<ServerMessage[]> {
  return new Promise((resolve, reject) => {
    const messages: ServerMessage[] = [];
    const onMessage = (data: WebSocket.RawData) => {
      try {
        messages.push(ServerMessageSchema.parse(JSON.parse(data.toString())));
        if (messages.length === count) {
          socket.off('message', onMessage);
          socket.off('error', onError);
          resolve(messages);
        }
      } catch (error) {
        socket.off('message', onMessage);
        socket.off('error', onError);
        reject(error);
      }
    };
    const onError = (error: Error) => {
      socket.off('message', onMessage);
      reject(error);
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

async function connect(
  app: Awaited<ReturnType<typeof createTestApp>>,
  roomId: string,
  suffix = '',
): Promise<WebSocket> {
  if (!app.server.listening) await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP test address');
  const socket = new WebSocket(
    `ws://127.0.0.1:${address.port}/v1/rooms/${roomId}/socket${suffix}`,
  );
  sockets.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  return socket;
}

async function authenticate(socket: WebSocket, token: string): Promise<ServerMessage[]> {
  const messages = nextServerMessages(socket, 2);
  socket.send(JSON.stringify(clientMessage('session.authenticate', { token })));
  return messages;
}

function fakeToken(): string {
  return randomBytes(32).toString('base64url');
}

class FailingAuthenticationStore extends InMemoryRoomStore {
  override async get(): Promise<never> {
    throw new Error('AUTH_DATABASE_SECRET');
  }
}

class BlockingAuthenticationStore extends InMemoryRoomStore {
  getCalls = 0;

  constructor(
    private readonly gate: Promise<void>,
    private readonly markStarted: () => void,
  ) {
    super();
  }

  override async get(roomId: string) {
    this.getCalls += 1;
    this.markStarted();
    await this.gate;
    return super.get(roomId);
  }
}

function blockingAuthenticationStore() {
  let releaseGate = () => {};
  let markStarted = () => {};
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });
  return {
    store: new BlockingAuthenticationStore(gate, markStarted),
    started,
    releaseGate,
  };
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

afterEach(async () => {
  for (const socket of sockets.splice(0)) {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      socket.terminate();
    }
  }
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe('room WebSocket sessions', () => {
  it('authenticates a host from the first message and sends a host-only presence snapshot', async () => {
    const app = await appForTest();
    const room = await createRoom(app);
    const socket = await connect(app, room.roomId);

    const [authenticated, presence] = await authenticate(socket, room.hostToken);

    expect(authenticated).toMatchObject({
      protocolVersion: 1,
      sentAt: TEST_NOW.toISOString(),
      type: 'session.authenticated',
      payload: { role: 'host' },
    });
    expect(presence).toMatchObject({
      type: 'presence.snapshot',
      payload: { hostConnected: true, viewerConnected: false },
    });
  });

  it('broadcasts true/true presence after the viewer authenticates', async () => {
    const app = await appForTest();
    const room = await createRoom(app);
    const viewer = await joinRoom(app, room);
    const hostSocket = await connect(app, room.roomId);
    await authenticate(hostSocket, room.hostToken);
    const viewerSocket = await connect(app, room.roomId);

    const hostPresence = nextServerMessages(hostSocket);
    const viewerMessages = authenticate(viewerSocket, viewer.viewerToken);

    expect((await hostPresence)[0]).toMatchObject({
      type: 'presence.snapshot',
      payload: { hostConnected: true, viewerConnected: true },
    });
    expect(await viewerMessages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'session.authenticated',
          payload: expect.objectContaining({ role: 'viewer' }),
        }),
        expect.objectContaining({
          type: 'presence.snapshot',
          payload: { hostConnected: true, viewerConnected: true },
        }),
      ]),
    );
  });

  it('broadcasts disconnect presence and removes empty room registry entries', async () => {
    const registry = new ConnectionRegistry();
    const app = await appForTest({ registry });
    const room = await createRoom(app);
    const viewer = await joinRoom(app, room);
    const hostSocket = await connect(app, room.roomId);
    await authenticate(hostSocket, room.hostToken);
    const viewerSocket = await connect(app, room.roomId);
    const connectedPresence = nextServerMessages(hostSocket);
    await authenticate(viewerSocket, viewer.viewerToken);
    await connectedPresence;

    const hostPresence = nextServerMessages(hostSocket);
    const viewerClosed = nextClose(viewerSocket);
    viewerSocket.close();
    await viewerClosed;

    expect((await hostPresence)[0]).toMatchObject({
      type: 'presence.snapshot',
      payload: { hostConnected: true, viewerConnected: false },
    });

    const hostClosed = nextClose(hostSocket);
    hostSocket.close();
    await hostClosed;
    await app.close();
    apps.splice(apps.indexOf(app), 1);
    await vi.waitFor(() => expect(registry.roomCount).toBe(0), { timeout: 500 });
  });

  it('uses the same generic 4403 close for invalid credentials and unknown rooms', async () => {
    const app = await appForTest();
    const room = await createRoom(app);
    const attempts = [
      { roomId: room.roomId, token: fakeToken() },
      { roomId: randomUUID(), token: fakeToken() },
    ];
    const closes: { code: number; reason: string }[] = [];

    for (const attempt of attempts) {
      const socket = await connect(app, attempt.roomId);
      const closed = nextClose(socket);
      socket.send(
        JSON.stringify(clientMessage('session.authenticate', { token: attempt.token })),
      );
      closes.push(await closed);
    }

    expect(closes).toEqual([
      { code: 4403, reason: 'Authentication failed' },
      { code: 4403, reason: 'Authentication failed' },
    ]);
  });

  it('closes 4401 when the first valid message is not authentication', async () => {
    const app = await appForTest();
    const room = await createRoom(app);
    const socket = await connect(app, room.roomId);
    const closed = nextClose(socket);

    socket.send(JSON.stringify(clientMessage('presence.ready', { ready: true })));

    expect(await closed).toEqual({ code: 4401, reason: 'Authentication required' });
  });

  it.each([
    ['malformed JSON', '{secret-parser-input'],
    [
      'schema-invalid authentication',
      JSON.stringify({
        protocolVersion: 1,
        eventId: randomUUID(),
        sentAt: TEST_NOW.toISOString(),
        type: 'session.authenticate',
        payload: { token: 'secret-too-short' },
      }),
    ],
  ])('sends one generic protocol error then closes 4400 for %s', async (_name, frame) => {
    const app = await appForTest();
    const room = await createRoom(app);
    const socket = await connect(app, room.roomId);
    const message = nextServerMessages(socket);
    const closed = nextClose(socket);

    socket.send(frame);

    const [error] = await message;
    expect(error).toMatchObject({
      type: 'error.protocol',
      payload: { code: 'INVALID_MESSAGE', message: 'Protocol error' },
    });
    expect(JSON.stringify(error)).not.toMatch(/secret|parser|zod|token/i);
    expect(await closed).toEqual({ code: 4400, reason: 'Invalid message' });
  });

  it('closes unauthenticated sockets after the injected authentication timeout', async () => {
    const app = await appForTest({ socketAuthTimeoutMs: 15 });
    const room = await createRoom(app);
    const socket = await connect(app, room.roomId);

    expect(await nextClose(socket)).toEqual({
      code: 4401,
      reason: 'Authentication required',
    });
  });

  it('rejects every URL query with 4400 and omits its credential from logs', async () => {
    const capture = logCapture();
    const token = 'QUERY_CREDENTIAL_MUST_NOT_APPEAR';
    const app = buildApp(ConfigSchema.parse({ PUBLIC_BASE_URL: 'https://watch.example' }), {
      now: () => TEST_NOW,
      loggerStream: capture.stream,
      socketAuthTimeoutMs: 100,
    });
    await app.ready();
    apps.push(app);
    const room = await createRoom(app);
    const socket = await connect(app, room.roomId, `?token=${token}`);

    expect(await nextClose(socket)).toEqual({ code: 4400, reason: 'Query not allowed' });
    expect(capture.read()).not.toContain(token);
    expect(capture.read()).not.toContain('token=');
  });

  it.each(['host', 'viewer'] as const)(
    'rejects a duplicate active %s without replacing the original',
    async (role) => {
      const registry = new ConnectionRegistry();
      const app = await appForTest({ registry });
      const room = await createRoom(app);
      const viewer = await joinRoom(app, room);
      const token = role === 'host' ? room.hostToken : viewer.viewerToken;
      const original = await connect(app, room.roomId);
      await authenticate(original, token);
      const duplicate = await connect(app, room.roomId);
      const duplicateClosed = nextClose(duplicate);

      duplicate.send(JSON.stringify(clientMessage('session.authenticate', { token })));

      expect(await duplicateClosed).toEqual({ code: 4409, reason: 'Role already connected' });
      expect(registry.snapshot(room.roomId)).toEqual({
        hostConnected: role === 'host',
        viewerConnected: role === 'viewer',
      });
      expect(original.readyState).toBe(WebSocket.OPEN);
    },
  );

  it('returns MESSAGE_NOT_ENABLED after auth and never broadcasts Task 6 messages', async () => {
    const app = await appForTest();
    const room = await createRoom(app);
    const viewer = await joinRoom(app, room);
    const hostSocket = await connect(app, room.roomId);
    await authenticate(hostSocket, room.hostToken);
    const viewerSocket = await connect(app, room.roomId);
    const hostPresence = nextServerMessages(hostSocket);
    await authenticate(viewerSocket, viewer.viewerToken);
    await hostPresence;
    const viewerObserver = vi.fn();
    viewerSocket.on('message', viewerObserver);
    const response = nextServerMessages(hostSocket);

    hostSocket.send(JSON.stringify(clientMessage('presence.ready', { ready: true })));

    expect((await response)[0]).toMatchObject({
      type: 'error.protocol',
      payload: { code: 'MESSAGE_NOT_ENABLED', message: 'Message not enabled' },
    });
    expect(viewerObserver).not.toHaveBeenCalled();
  });

  it('rejects repeated authentication without changing the established identity', async () => {
    const registry = new ConnectionRegistry();
    const app = await appForTest({ registry });
    const room = await createRoom(app);
    const viewer = await joinRoom(app, room);
    const hostSocket = await connect(app, room.roomId);
    await authenticate(hostSocket, room.hostToken);
    const response = nextServerMessages(hostSocket);

    hostSocket.send(
      JSON.stringify(clientMessage('session.authenticate', { token: viewer.viewerToken })),
    );

    expect((await response)[0]).toMatchObject({
      type: 'error.protocol',
      payload: { code: 'INVALID_MESSAGE', message: 'Protocol error' },
    });
    expect(registry.snapshot(room.roomId)).toEqual({
      hostConnected: true,
      viewerConnected: false,
    });
  });

  it('closes an oversized inbound payload safely', async () => {
    const app = await appForTest();
    const room = await createRoom(app);
    const socket = await connect(app, room.roomId);
    const closed = nextClose(socket);

    socket.send('x'.repeat(1_200_000));

    expect((await closed).code).toBe(1009);
  });

  it('bounds pending frame count and cancels queued work after terminal overflow', async () => {
    const blocked = blockingAuthenticationStore();
    const registry = new ConnectionRegistry();
    const app = buildApp(ConfigSchema.parse({ PUBLIC_BASE_URL: 'https://watch.example' }), {
      store: blocked.store,
      registry,
      now: () => TEST_NOW,
      logger: false,
      socketAuthTimeoutMs: 1_000,
    });
    await app.ready();
    apps.push(app);
    const room = await createRoom(app);
    const socket = await connect(app, room.roomId);
    const frame = JSON.stringify(clientMessage('session.authenticate', { token: room.hostToken }));
    const closed = nextClose(socket);

    socket.send(frame);
    await blocked.started;
    for (let index = 0; index < MAX_PENDING_FRAME_COUNT; index += 1) socket.send(frame);

    try {
      expect(await closed).toEqual({ code: 1013, reason: 'Try again later' });
    } finally {
      blocked.releaseGate();
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(blocked.store.getCalls).toBe(1);
    expect(registry.roomCount).toBe(0);
  });

  it('bounds aggregate pending bytes below the per-frame WebSocket payload limit', async () => {
    const blocked = blockingAuthenticationStore();
    const registry = new ConnectionRegistry();
    const app = buildApp(ConfigSchema.parse({ PUBLIC_BASE_URL: 'https://watch.example' }), {
      store: blocked.store,
      registry,
      now: () => TEST_NOW,
      logger: false,
      socketAuthTimeoutMs: 1_000,
    });
    await app.ready();
    apps.push(app);
    const room = await createRoom(app);
    const socket = await connect(app, room.roomId);
    const closed = nextClose(socket);

    socket.send(
      JSON.stringify(clientMessage('session.authenticate', { token: room.hostToken })),
    );
    await blocked.started;
    const chunkLength = Math.floor(MAX_PENDING_FRAME_BYTES / 3) + 1;
    expect(chunkLength).toBeLessThan(1_100_000);
    socket.send('x'.repeat(chunkLength));
    socket.send('y'.repeat(chunkLength));
    socket.send('z'.repeat(chunkLength));

    try {
      expect(await closed).toEqual({ code: 1013, reason: 'Try again later' });
    } finally {
      blocked.releaseGate();
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(blocked.store.getCalls).toBe(1);
    expect(registry.roomCount).toBe(0);
  });

  it('releases authenticated ownership once across socket error and close cleanup', async () => {
    const registry = new ConnectionRegistry();
    const release = vi.spyOn(registry, 'release');
    const app = await appForTest({ registry });
    const room = await createRoom(app);
    const socket = await connect(app, room.roomId);
    await authenticate(socket, room.hostToken);
    const closed = nextClose(socket);

    socket.send('x'.repeat(1_200_000));

    expect((await closed).code).toBe(1009);
    await vi.waitFor(() => expect(registry.roomCount).toBe(0), { timeout: 500 });
    expect(release).toHaveBeenCalledTimes(1);
  });

  it('catches asynchronous listener failures without logging raw error details', async () => {
    const capture = logCapture();
    const app = buildApp(ConfigSchema.parse({ PUBLIC_BASE_URL: 'https://watch.example' }), {
      store: new FailingAuthenticationStore(),
      now: () => TEST_NOW,
      loggerStream: capture.stream,
    });
    await app.ready();
    apps.push(app);
    const room = await createRoom(app);
    const socket = await connect(app, room.roomId);
    const closed = nextClose(socket);

    socket.send(
      JSON.stringify(clientMessage('session.authenticate', { token: room.hostToken })),
    );

    expect(await closed).toEqual({ code: 1011, reason: 'Internal error' });
    expect(capture.read()).toContain('SocketHandlerError');
    expect(capture.read()).not.toContain('AUTH_DATABASE_SECRET');
  });
});

describe('room socket queue bounds', () => {
  it('counts Buffer, ArrayBuffer, and fragmented Buffer[] payload bytes', () => {
    expect(rawDataByteLength(Buffer.alloc(3))).toBe(3);
    expect(rawDataByteLength(new Uint8Array(4).buffer)).toBe(4);
    expect(rawDataByteLength([Buffer.alloc(2), Buffer.alloc(5)])).toBe(7);
    expect(MAX_PENDING_FRAME_BYTES).toBeGreaterThan(1_100_000);
  });
});

describe('ConnectionRegistry', () => {
  function fakeSocket(options: { readyState?: number; bufferedAmount?: number } = {}) {
    return {
      readyState: options.readyState ?? WebSocket.OPEN,
      bufferedAmount: options.bufferedAmount ?? 0,
      send: vi.fn(),
      close: vi.fn(),
    } as unknown as WebSocket;
  }

  it('does not let a stale release remove a replacement owner', () => {
    const registry = new ConnectionRegistry();
    const stale = fakeSocket({ readyState: WebSocket.CLOSED });
    const current = fakeSocket();

    expect(registry.claim('room', 'host', stale)).toBe(true);
    expect(registry.claim('room', 'host', current)).toBe(true);
    expect(registry.release('room', 'host', stale)).toBe(false);
    expect(registry.get('room', 'host')).toBe(current);
  });

  it('refuses outbound backpressure beyond the bounded buffer and closes with 1013', () => {
    const registry = new ConnectionRegistry();
    const socket = fakeSocket({ bufferedAmount: MAX_OUTBOUND_BUFFER_BYTES + 1 });
    const event = ServerMessageSchema.parse({
      protocolVersion: 1,
      eventId: randomUUID(),
      sentAt: TEST_NOW.toISOString(),
      type: 'presence.snapshot',
      payload: { hostConnected: true, viewerConnected: false },
    });

    expect(registry.send(socket, event)).toBe(false);
    expect(socket.send).not.toHaveBeenCalled();
    expect(socket.close).toHaveBeenCalledWith(1013, 'Try again later');
  });
});
