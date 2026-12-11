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
  DEFAULT_REALTIME_GUARD_CONFIG,
  RealtimeGuard,
  type RealtimeGuardConfig,
  type TokenBucketLimit,
} from '../src/realtime/realtime-guard.js';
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

async function connectWithCloseObservation(
  app: Awaited<ReturnType<typeof createTestApp>>,
  roomId: string,
): Promise<{ socket: WebSocket; closed: Promise<{ code: number; reason: string }> }> {
  if (!app.server.listening) await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP test address');
  const socket = new WebSocket(
    `ws://127.0.0.1:${address.port}/v1/rooms/${roomId}/socket`,
  );
  sockets.push(socket);
  const closed = nextClose(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  return { socket, closed };
}

async function authenticate(socket: WebSocket, token: string): Promise<ServerMessage[]> {
  const messages = nextServerMessages(socket, 2);
  socket.send(JSON.stringify(clientMessage('session.authenticate', { token })));
  return messages;
}

function fakeToken(): string {
  return randomBytes(32).toString('base64url');
}

function rateBucket(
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

function testRealtimeGuard(
  overrides: Partial<RealtimeGuardConfig>,
  nowMs: () => number = () => 0,
): RealtimeGuard {
  return new RealtimeGuard({
    nowMs,
    config: { ...DEFAULT_REALTIME_GUARD_CONFIG, ...overrides },
  });
}

class FailingAuthenticationStore extends InMemoryRoomStore {
  override async get(): Promise<never> {
    throw new Error('AUTH_DATABASE_SECRET');
  }
}

class FailingSignalRegistry extends ConnectionRegistry {
  override send(socket: WebSocket, message: ServerMessage): boolean {
    if (message.type.startsWith('signal.')) return false;
    return super.send(socket, message);
  }
}

class FailingPlaybackCommandRegistry extends ConnectionRegistry {
  override send(socket: WebSocket, message: ServerMessage): boolean {
    if (message.type === 'playback.command') return false;
    return super.send(socket, message);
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
    const registry = new ConnectionRegistry();
    const broadcastSpy = vi.spyOn(registry, 'broadcast');
    const app = await appForTest({ registry });
    const room = await createRoom(app);
    const viewer = await joinRoom(app, room);
    const hostSocket = await connect(app, room.roomId);
    await authenticate(hostSocket, room.hostToken);
    const viewerSocket = await connect(app, room.roomId);
    const hostPresence = nextServerMessages(hostSocket);
    await authenticate(viewerSocket, viewer.viewerToken);
    await hostPresence;
    broadcastSpy.mockClear();
    const response = nextServerMessages(hostSocket);

    hostSocket.send(JSON.stringify(clientMessage('presence.ready', { ready: true })));

    expect((await response)[0]).toMatchObject({
      type: 'error.protocol',
      payload: { code: 'MESSAGE_NOT_ENABLED', message: 'Message not enabled' },
    });
    expect(broadcastSpy).not.toHaveBeenCalled();
  });

  it('relays signaling exclusively to the opposite server socket', async () => {
    const registry = new ConnectionRegistry();
    const sendSpy = vi.spyOn(registry, 'send');
    const broadcastSpy = vi.spyOn(registry, 'broadcast');
    const app = await appForTest({ registry });
    const room = await createRoom(app);
    const viewer = await joinRoom(app, room);
    const hostSocket = await connect(app, room.roomId);
    await authenticate(hostSocket, room.hostToken);
    const viewerSocket = await connect(app, room.roomId);
    const hostPresence = nextServerMessages(hostSocket);
    await authenticate(viewerSocket, viewer.viewerToken);
    await hostPresence;
    const hostServerSocket = registry.get(room.roomId, 'host');
    const viewerServerSocket = registry.get(room.roomId, 'viewer');
    expect(hostServerSocket).toBeDefined();
    expect(viewerServerSocket).toBeDefined();

    sendSpy.mockClear();
    const offerOnHost = nextServerMessages(hostSocket);
    viewerSocket.send(
      JSON.stringify(clientMessage('signal.offer', { sdp: 'PRIVATE_VIEWER_OFFER' })),
    );
    expect((await offerOnHost)[0]).toMatchObject({
      type: 'signal.offer',
      payload: { from: 'viewer', sdp: 'PRIVATE_VIEWER_OFFER' },
    });
    expect(
      sendSpy.mock.calls.filter(([, message]) => message.type === 'signal.offer'),
    ).toEqual([[hostServerSocket, expect.objectContaining({ type: 'signal.offer' })]]);
    expect(
      broadcastSpy.mock.calls.some(([, message]) => message.type === 'signal.offer'),
    ).toBe(false);

    sendSpy.mockClear();
    broadcastSpy.mockClear();
    const answerOnViewer = nextServerMessages(viewerSocket);
    hostSocket.send(
      JSON.stringify(clientMessage('signal.answer', { sdp: 'PRIVATE_HOST_ANSWER' })),
    );
    expect((await answerOnViewer)[0]).toMatchObject({
      type: 'signal.answer',
      payload: { from: 'host', sdp: 'PRIVATE_HOST_ANSWER' },
    });
    expect(
      sendSpy.mock.calls.filter(([, message]) => message.type === 'signal.answer'),
    ).toEqual([[viewerServerSocket, expect.objectContaining({ type: 'signal.answer' })]]);
    expect(
      broadcastSpy.mock.calls.some(([, message]) => message.type === 'signal.answer'),
    ).toBe(false);

    sendSpy.mockClear();
    broadcastSpy.mockClear();
    const iceOnHost = nextServerMessages(hostSocket);
    viewerSocket.send(
      JSON.stringify(
        clientMessage('signal.ice', {
          candidate: 'PRIVATE_ICE',
          sdpMid: 'video',
          sdpMLineIndex: 0,
        }),
      ),
    );
    expect((await iceOnHost)[0]).toMatchObject({
      type: 'signal.ice',
      payload: {
        from: 'viewer',
        candidate: 'PRIVATE_ICE',
        sdpMid: 'video',
        sdpMLineIndex: 0,
      },
    });
    expect(
      sendSpy.mock.calls.filter(([, message]) => message.type === 'signal.ice'),
    ).toEqual([[hostServerSocket, expect.objectContaining({ type: 'signal.ice' })]]);
    expect(
      broadcastSpy.mock.calls.some(([, message]) => message.type === 'signal.ice'),
    ).toBe(false);
  });

  it('relays role-stamped voice state only to the opposite server socket', async () => {
    const registry = new ConnectionRegistry();
    const sendSpy = vi.spyOn(registry, 'send');
    const broadcastSpy = vi.spyOn(registry, 'broadcast');
    const app = await appForTest({ registry });
    const room = await createRoom(app);
    const viewer = await joinRoom(app, room);
    const hostSocket = await connect(app, room.roomId);
    await authenticate(hostSocket, room.hostToken);
    const viewerSocket = await connect(app, room.roomId);
    const hostPresence = nextServerMessages(hostSocket);
    await authenticate(viewerSocket, viewer.viewerToken);
    await hostPresence;
    const hostServerSocket = registry.get(room.roomId, 'host');
    const viewerServerSocket = registry.get(room.roomId, 'viewer');
    expect(hostServerSocket).toBeDefined();
    expect(viewerServerSocket).toBeDefined();

    sendSpy.mockClear();
    broadcastSpy.mockClear();
    const stateOnViewer = nextServerMessages(viewerSocket);
    hostSocket.send(
      JSON.stringify(clientMessage('voice.state', { enabled: true, muted: false })),
    );
    expect((await stateOnViewer)[0]).toMatchObject({
      type: 'voice.state',
      payload: { from: 'host', enabled: true, muted: false },
    });
    expect(sendSpy.mock.calls.filter(([, message]) => message.type === 'voice.state')).toEqual([
      [viewerServerSocket, expect.objectContaining({ type: 'voice.state' })],
    ]);
    expect(broadcastSpy.mock.calls.some(([, message]) => message.type === 'voice.state')).toBe(
      false,
    );

    sendSpy.mockClear();
    const stateOnHost = nextServerMessages(hostSocket);
    viewerSocket.send(
      JSON.stringify(clientMessage('voice.state', { enabled: true, muted: true })),
    );
    expect((await stateOnHost)[0]).toMatchObject({
      type: 'voice.state',
      payload: { from: 'viewer', enabled: true, muted: true },
    });
    expect(sendSpy.mock.calls.filter(([, message]) => message.type === 'voice.state')).toEqual([
      [hostServerSocket, expect.objectContaining({ type: 'voice.state' })],
    ]);
  });

  it('returns PEER_UNAVAILABLE when a voice state peer is absent', async () => {
    const app = await appForTest();
    const room = await createRoom(app);
    const hostSocket = await connect(app, room.roomId);
    await authenticate(hostSocket, room.hostToken);
    const response = nextServerMessages(hostSocket);

    hostSocket.send(
      JSON.stringify(clientMessage('voice.state', { enabled: true, muted: false })),
    );

    expect((await response)[0]).toMatchObject({
      type: 'error.protocol',
      payload: { code: 'PEER_UNAVAILABLE', message: 'Peer unavailable' },
    });
  });

  it('rejects a client voice state that tries to spoof the authenticated role', async () => {
    const app = await appForTest();
    const room = await createRoom(app);
    const socket = await connect(app, room.roomId);
    await authenticate(socket, room.hostToken);
    const response = nextServerMessages(socket);
    const closed = nextClose(socket);

    socket.send(
      JSON.stringify({
        protocolVersion: 1,
        eventId: randomUUID(),
        sentAt: TEST_NOW.toISOString(),
        type: 'voice.state',
        payload: { from: 'viewer', enabled: true, muted: false },
      }),
    );

    expect((await response)[0]).toMatchObject({
      type: 'error.protocol',
      payload: { code: 'INVALID_MESSAGE', message: 'Protocol error' },
    });
    expect(await closed).toEqual({ code: 4400, reason: 'Invalid message' });
  });

  it('returns PEER_UNAVAILABLE without echoing signaling payload when the peer is absent', async () => {
    const app = await appForTest();
    const room = await createRoom(app);
    const hostSocket = await connect(app, room.roomId);
    await authenticate(hostSocket, room.hostToken);
    const response = nextServerMessages(hostSocket);

    hostSocket.send(
      JSON.stringify(clientMessage('signal.offer', { sdp: 'SECRET_SDP_MUST_NOT_ECHO' })),
    );

    const [error] = await response;
    expect(error).toMatchObject({
      type: 'error.protocol',
      payload: { code: 'PEER_UNAVAILABLE', message: 'Peer unavailable' },
    });
    expect(JSON.stringify(error)).not.toContain('SECRET_SDP_MUST_NOT_ECHO');
  });

  it('returns PEER_UNAVAILABLE without payload leakage when peer send fails', async () => {
    const app = await appForTest({ registry: new FailingSignalRegistry() });
    const room = await createRoom(app);
    const viewer = await joinRoom(app, room);
    const hostSocket = await connect(app, room.roomId);
    await authenticate(hostSocket, room.hostToken);
    const viewerSocket = await connect(app, room.roomId);
    const hostPresence = nextServerMessages(hostSocket);
    await authenticate(viewerSocket, viewer.viewerToken);
    await hostPresence;
    const response = nextServerMessages(viewerSocket);

    viewerSocket.send(
      JSON.stringify(clientMessage('signal.answer', { sdp: 'FAILED_SEND_SECRET_SDP' })),
    );

    const [error] = await response;
    expect(error).toMatchObject({
      type: 'error.protocol',
      payload: { code: 'PEER_UNAVAILABLE', message: 'Peer unavailable' },
    });
    expect(JSON.stringify(error)).not.toContain('FAILED_SEND_SECRET_SDP');
  });

  it('returns PEER_UNAVAILABLE after the opposite role disconnects', async () => {
    const app = await appForTest();
    const room = await createRoom(app);
    const viewer = await joinRoom(app, room);
    const hostSocket = await connect(app, room.roomId);
    await authenticate(hostSocket, room.hostToken);
    const viewerSocket = await connect(app, room.roomId);
    const hostPresence = nextServerMessages(hostSocket);
    await authenticate(viewerSocket, viewer.viewerToken);
    await hostPresence;
    const disconnectedPresence = nextServerMessages(hostSocket);
    const closed = nextClose(viewerSocket);
    viewerSocket.close();
    await closed;
    await disconnectedPresence;
    const response = nextServerMessages(hostSocket);

    hostSocket.send(
      JSON.stringify(clientMessage('signal.ice', {
        candidate: 'DISCONNECTED_PEER_CANDIDATE',
        sdpMid: null,
        sdpMLineIndex: null,
      })),
    );

    const [error] = await response;
    expect(error).toMatchObject({
      type: 'error.protocol',
      payload: { code: 'PEER_UNAVAILABLE', message: 'Peer unavailable' },
    });
    expect(JSON.stringify(error)).not.toContain('DISCONNECTED_PEER_CANDIDATE');
  });

  it('broadcasts trimmed chat to both participants including the sender', async () => {
    const app = await appForTest();
    const room = await createRoom(app);
    const viewer = await joinRoom(app, room);
    const hostSocket = await connect(app, room.roomId);
    await authenticate(hostSocket, room.hostToken);
    const viewerSocket = await connect(app, room.roomId);
    const hostPresence = nextServerMessages(hostSocket);
    await authenticate(viewerSocket, viewer.viewerToken);
    await hostPresence;
    const hostChat = nextServerMessages(hostSocket);
    const viewerChat = nextServerMessages(viewerSocket);

    viewerSocket.send(
      JSON.stringify(clientMessage('chat.send', { text: '  validated chat  ' })),
    );

    for (const message of [(await hostChat)[0], (await viewerChat)[0]]) {
      expect(message).toMatchObject({
        type: 'chat.message',
        payload: { from: 'viewer', text: 'validated chat', createdAt: TEST_NOW.toISOString() },
      });
    }
  });

  it('returns generic ROOM_NOT_FOUND and keeps the socket open when chat room becomes unavailable', async () => {
    const store = new InMemoryRoomStore();
    const app = buildApp(ConfigSchema.parse({ PUBLIC_BASE_URL: 'https://watch.example' }), {
      store,
      now: () => TEST_NOW,
      logger: false,
    });
    await app.ready();
    apps.push(app);
    const room = await createRoom(app);
    const socket = await connect(app, room.roomId);
    await authenticate(socket, room.hostToken);
    const record = await store.get(room.roomId);
    if (!record) throw new Error('room missing in test setup');
    record.endedAtMs = TEST_NOW.getTime();
    await store.save(record);
    const response = nextServerMessages(socket);

    socket.send(JSON.stringify(clientMessage('chat.send', { text: 'PRIVATE_CHAT' })));

    const [error] = await response;
    expect(error).toMatchObject({
      type: 'error.protocol',
      payload: { code: 'ROOM_NOT_FOUND', message: 'Room not found' },
    });
    expect(JSON.stringify(error)).not.toContain('PRIVATE_CHAT');
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });

  it('forbids host commands and viewer states without mutation or relay', async () => {
    const store = new InMemoryRoomStore();
    const registry = new ConnectionRegistry();
    const sendSpy = vi.spyOn(registry, 'send');
    const broadcastSpy = vi.spyOn(registry, 'broadcast');
    const app = buildApp(ConfigSchema.parse({ PUBLIC_BASE_URL: 'https://watch.example' }), {
      store,
      registry,
      now: () => TEST_NOW,
      logger: false,
    });
    await app.ready();
    apps.push(app);
    const room = await createRoom(app);
    const viewer = await joinRoom(app, room);
    const hostSocket = await connect(app, room.roomId);
    await authenticate(hostSocket, room.hostToken);
    const viewerSocket = await connect(app, room.roomId);
    const hostPresence = nextServerMessages(hostSocket);
    await authenticate(viewerSocket, viewer.viewerToken);
    await hostPresence;
    sendSpy.mockClear();
    broadcastSpy.mockClear();
    const hostError = nextServerMessages(hostSocket);
    const forbiddenCommand = {
      commandId: randomUUID(),
      baseRevision: 0,
      action: 'play' as const,
    };

    hostSocket.send(JSON.stringify(clientMessage('playback.command', forbiddenCommand)));

    expect((await hostError)[0]).toMatchObject({
      type: 'error.protocol',
      payload: { code: 'ROLE_FORBIDDEN', message: 'Role forbidden' },
    });
    expect(
      sendSpy.mock.calls.some(([, message]) => message.type === 'playback.command'),
    ).toBe(false);
    expect(
      broadcastSpy.mock.calls.some(([, message]) => message.type === 'playback.command'),
    ).toBe(false);

    sendSpy.mockClear();
    broadcastSpy.mockClear();
    const viewerError = nextServerMessages(viewerSocket);
    viewerSocket.send(
      JSON.stringify(
        clientMessage('playback.state', {
          revision: 1,
          status: 'playing',
          sourceKind: null,
          positionMs: 0,
          durationMs: null,
          updatedAt: TEST_NOW.toISOString(),
        }),
      ),
    );
    expect((await viewerError)[0]).toMatchObject({
      type: 'error.protocol',
      payload: { code: 'ROLE_FORBIDDEN', message: 'Role forbidden' },
    });
    expect(
      sendSpy.mock.calls.some(([, message]) => message.type === 'playback.state'),
    ).toBe(false);
    expect(
      broadcastSpy.mock.calls.some(([, message]) => message.type === 'playback.state'),
    ).toBe(false);
    expect(await store.get(room.roomId)).toMatchObject({
      latestPlayback: { revision: 0 },
      seenCommandIds: new Set(),
    });
  });

  it('rejects duplicate and stale viewer commands with authoritative state and no host relay', async () => {
    const registry = new ConnectionRegistry();
    const sendSpy = vi.spyOn(registry, 'send');
    const broadcastSpy = vi.spyOn(registry, 'broadcast');
    const app = await appForTest({ registry });
    const room = await createRoom(app);
    const viewer = await joinRoom(app, room);
    const hostSocket = await connect(app, room.roomId);
    await authenticate(hostSocket, room.hostToken);
    const viewerSocket = await connect(app, room.roomId);
    const hostPresence = nextServerMessages(hostSocket);
    await authenticate(viewerSocket, viewer.viewerToken);
    await hostPresence;
    const command = { commandId: randomUUID(), baseRevision: 0, action: 'play' as const };
    const accepted = nextServerMessages(hostSocket);
    viewerSocket.send(JSON.stringify(clientMessage('playback.command', command)));
    await accepted;

    sendSpy.mockClear();
    const duplicateError = nextServerMessages(viewerSocket);
    viewerSocket.send(JSON.stringify(clientMessage('playback.command', command)));
    expect((await duplicateError)[0]).toMatchObject({
      type: 'error.protocol',
      payload: { code: 'DUPLICATE', currentState: { revision: 0 } },
    });
    expect(
      sendSpy.mock.calls.some(([, message]) => message.type === 'playback.command'),
    ).toBe(false);
    expect(
      broadcastSpy.mock.calls.some(([, message]) => message.type === 'playback.command'),
    ).toBe(false);

    sendSpy.mockClear();
    broadcastSpy.mockClear();
    const staleError = nextServerMessages(viewerSocket);
    viewerSocket.send(
      JSON.stringify(
        clientMessage('playback.command', {
          commandId: randomUUID(),
          baseRevision: 9,
          action: 'pause',
        }),
      ),
    );
    expect((await staleError)[0]).toMatchObject({
      type: 'error.protocol',
      payload: { code: 'STALE_REVISION', currentState: { revision: 0 } },
    });
    expect(
      sendSpy.mock.calls.some(([, message]) => message.type === 'playback.command'),
    ).toBe(false);
    expect(
      broadcastSpy.mock.calls.some(([, message]) => message.type === 'playback.command'),
    ).toBe(false);
  });

  it('rejects same and skipped host revisions with current authoritative state and no broadcast', async () => {
    const registry = new ConnectionRegistry();
    const sendSpy = vi.spyOn(registry, 'send');
    const broadcastSpy = vi.spyOn(registry, 'broadcast');
    const app = await appForTest({ registry });
    const room = await createRoom(app);
    const viewer = await joinRoom(app, room);
    const hostSocket = await connect(app, room.roomId);
    await authenticate(hostSocket, room.hostToken);
    const viewerSocket = await connect(app, room.roomId);
    const hostPresence = nextServerMessages(hostSocket);
    await authenticate(viewerSocket, viewer.viewerToken);
    await hostPresence;
    const state = {
      revision: 1,
      status: 'playing' as const,
      sourceKind: null,
      positionMs: 0,
      durationMs: null,
      updatedAt: TEST_NOW.toISOString(),
    };
    const hostState = nextServerMessages(hostSocket);
    const viewerState = nextServerMessages(viewerSocket);
    hostSocket.send(JSON.stringify(clientMessage('playback.state', state)));
    await Promise.all([hostState, viewerState]);

    for (const revision of [1, 3]) {
      sendSpy.mockClear();
      broadcastSpy.mockClear();
      const response = nextServerMessages(hostSocket);
      hostSocket.send(
        JSON.stringify(clientMessage('playback.state', { ...state, revision })),
      );
      expect((await response)[0]).toMatchObject({
        type: 'error.protocol',
        payload: { code: 'INVALID_REVISION', currentState: state },
      });
      expect(
        sendSpy.mock.calls.some(([, message]) => message.type === 'playback.state'),
      ).toBe(false);
      expect(
        broadcastSpy.mock.calls.some(([, message]) => message.type === 'playback.state'),
      ).toBe(false);
    }
  });

  it('does not consume a command while host is unavailable and allows the same ID after reconnect', async () => {
    const app = await appForTest();
    const room = await createRoom(app);
    const viewer = await joinRoom(app, room);
    const viewerSocket = await connect(app, room.roomId);
    await authenticate(viewerSocket, viewer.viewerToken);
    const command = { commandId: randomUUID(), baseRevision: 0, action: 'play' as const };
    const unavailable = nextServerMessages(viewerSocket);
    viewerSocket.send(JSON.stringify(clientMessage('playback.command', command)));
    expect((await unavailable)[0]).toMatchObject({
      type: 'error.protocol',
      payload: { code: 'HOST_UNAVAILABLE', currentState: { revision: 0 } },
    });

    const hostSocket = await connect(app, room.roomId);
    const viewerPresence = nextServerMessages(viewerSocket);
    await authenticate(hostSocket, room.hostToken);
    await viewerPresence;
    const retry = nextServerMessages(hostSocket);
    viewerSocket.send(JSON.stringify(clientMessage('playback.command', command)));
    expect((await retry)[0]).toMatchObject({
      type: 'playback.command',
      payload: { from: 'viewer', command },
    });
  });

  it('reports HOST_UNAVAILABLE when command relay fails after atomic acceptance', async () => {
    const app = await appForTest({ registry: new FailingPlaybackCommandRegistry() });
    const room = await createRoom(app);
    const viewer = await joinRoom(app, room);
    const hostSocket = await connect(app, room.roomId);
    await authenticate(hostSocket, room.hostToken);
    const viewerSocket = await connect(app, room.roomId);
    const hostPresence = nextServerMessages(hostSocket);
    await authenticate(viewerSocket, viewer.viewerToken);
    await hostPresence;
    const command = { commandId: randomUUID(), baseRevision: 0, action: 'play' as const };
    const unavailable = nextServerMessages(viewerSocket);

    viewerSocket.send(JSON.stringify(clientMessage('playback.command', command)));

    expect((await unavailable)[0]).toMatchObject({
      type: 'error.protocol',
      payload: { code: 'HOST_UNAVAILABLE' },
    });
    const duplicate = nextServerMessages(viewerSocket);
    viewerSocket.send(JSON.stringify(clientMessage('playback.command', command)));
    expect((await duplicate)[0]).toMatchObject({
      type: 'error.protocol',
      payload: { code: 'DUPLICATE', currentState: { revision: 0 } },
    });
  });

  it.each([
    ['global admission', { maxConnectionsGlobal: 1, maxConnectionsPerIp: 10 }],
    ['per-IP admission', { maxConnectionsGlobal: 10, maxConnectionsPerIp: 1 }],
  ] as const)('rejects %s excess and admits a later socket after idempotent release', async (_name, limits) => {
    const guard = testRealtimeGuard(limits);
    const app = await appForTest({ realtimeGuard: guard });
    const room = await createRoom(app);
    const first = await connect(app, room.roomId);
    const excess = await connectWithCloseObservation(app, room.roomId);

    expect(await excess.closed).toEqual({ code: 4408, reason: 'Rate limited' });
    const firstClosed = nextClose(first);
    first.close();
    await firstClosed;
    await vi.waitFor(() => expect(guard.stats().activeConnections).toBe(0));

    const replacement = await connect(app, room.roomId);
    await authenticate(replacement, room.hostToken);
    expect(replacement.readyState).toBe(WebSocket.OPEN);
    expect(guard.stats().activeConnections).toBe(1);
  });

  it('closes authenticated sockets after sustained sequential frames exceed the total bucket', async () => {
    const guard = testRealtimeGuard({ framePerSocket: rateBucket(2) });
    const app = await appForTest({ realtimeGuard: guard });
    const room = await createRoom(app);
    const socket = await connect(app, room.roomId);
    await authenticate(socket, room.hostToken);

    const first = nextServerMessages(socket);
    socket.send(JSON.stringify(clientMessage('presence.ready', { ready: true })));
    expect((await first)[0]).toMatchObject({
      type: 'error.protocol',
      payload: { code: 'MESSAGE_NOT_ENABLED' },
    });

    const limited = nextServerMessages(socket);
    const closed = nextClose(socket);
    socket.send(JSON.stringify(clientMessage('presence.ready', { ready: true })));
    expect((await limited)[0]).toMatchObject({
      type: 'error.protocol',
      payload: { code: 'RATE_LIMITED', message: 'Rate limit exceeded' },
    });
    expect(await closed).toEqual({ code: 4408, reason: 'Rate limited' });
  });

  it('allows a sequential frame after deterministic token refill', async () => {
    let nowMs = 0;
    const guard = testRealtimeGuard(
      { framePerSocket: rateBucket(2, 1) },
      () => nowMs,
    );
    const app = await appForTest({ realtimeGuard: guard });
    const room = await createRoom(app);
    const socket = await connect(app, room.roomId);
    await authenticate(socket, room.hostToken);
    const first = nextServerMessages(socket);
    socket.send(JSON.stringify(clientMessage('presence.ready', { ready: true })));
    await first;

    nowMs += 1_000;
    const refilled = nextServerMessages(socket);
    socket.send(JSON.stringify(clientMessage('presence.ready', { ready: true })));
    expect((await refilled)[0]).toMatchObject({
      type: 'error.protocol',
      payload: { code: 'MESSAGE_NOT_ENABLED' },
    });
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });

  it('aggregates the sustained room bucket across host and viewer', async () => {
    const guard = testRealtimeGuard({ framePerRoom: rateBucket(2) });
    const app = await appForTest({ realtimeGuard: guard });
    const room = await createRoom(app);
    const viewer = await joinRoom(app, room);
    const hostSocket = await connect(app, room.roomId);
    await authenticate(hostSocket, room.hostToken);
    const viewerSocket = await connect(app, room.roomId);
    const hostPresence = nextServerMessages(hostSocket);
    await authenticate(viewerSocket, viewer.viewerToken);
    await hostPresence;
    const limited = nextServerMessages(hostSocket);
    const closed = nextClose(hostSocket);

    hostSocket.send(JSON.stringify(clientMessage('presence.ready', { ready: true })));

    expect((await limited)[0]).toMatchObject({
      type: 'error.protocol',
      payload: { code: 'RATE_LIMITED' },
    });
    expect(await closed).toEqual({ code: 4408, reason: 'Rate limited' });
    expect(viewerSocket.readyState).toBe(WebSocket.OPEN);
  });

  it('enforces the sustained global bucket across separate rooms', async () => {
    const guard = testRealtimeGuard({ frameGlobal: rateBucket(2) });
    const app = await appForTest({ realtimeGuard: guard });
    const firstRoom = await createRoom(app);
    const secondRoom = await createRoom(app);
    const first = await connect(app, firstRoom.roomId);
    await authenticate(first, firstRoom.hostToken);
    const second = await connect(app, secondRoom.roomId);
    await authenticate(second, secondRoom.hostToken);
    const limited = nextServerMessages(first);
    const closed = nextClose(first);

    first.send(JSON.stringify(clientMessage('presence.ready', { ready: true })));

    expect((await limited)[0]).toMatchObject({
      type: 'error.protocol',
      payload: { code: 'RATE_LIMITED' },
    });
    expect(await closed).toEqual({ code: 4408, reason: 'Rate limited' });
    expect(second.readyState).toBe(WebSocket.OPEN);
  });

  it.each([
    [
      'signalingPerSocket',
      'signal.offer',
      { sdp: 'bounded-offer' },
      { type: 'error.protocol', payload: { code: 'PEER_UNAVAILABLE' } },
    ],
    [
      'chatPerSocket',
      'chat.send',
      { text: 'bounded-chat' },
      { type: 'chat.message', payload: { text: 'bounded-chat' } },
    ],
    [
      'playbackPerSocket',
      'playback.command',
      { commandId: randomUUID(), baseRevision: 0, action: 'play' },
      { type: 'error.protocol', payload: { code: 'ROLE_FORBIDDEN' } },
    ],
  ] as const)(
    'enforces the authenticated %s bucket with validated RATE_LIMITED response',
    async (limitName, type, payload, firstExpected) => {
      const guard = testRealtimeGuard({ [limitName]: rateBucket(1) });
      const app = await appForTest({ realtimeGuard: guard });
      const room = await createRoom(app);
      const socket = await connect(app, room.roomId);
      await authenticate(socket, room.hostToken);
      const first = nextServerMessages(socket);
      socket.send(JSON.stringify(clientMessage(type, payload)));
      expect((await first)[0]).toMatchObject(firstExpected);

      const limited = nextServerMessages(socket);
      const closed = nextClose(socket);
      socket.send(JSON.stringify(clientMessage(type, payload)));
      expect((await limited)[0]).toMatchObject({
        type: 'error.protocol',
        payload: { code: 'RATE_LIMITED', message: 'Rate limit exceeded' },
      });
      expect(await closed).toEqual({ code: 4408, reason: 'Rate limited' });
    },
  );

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

  it('closes pre-authentication rate excess without response amplification', async () => {
    const blocked = blockingAuthenticationStore();
    const guard = testRealtimeGuard({ framePerSocket: rateBucket(1) });
    const app = buildApp(ConfigSchema.parse({ PUBLIC_BASE_URL: 'https://watch.example' }), {
      store: blocked.store,
      realtimeGuard: guard,
      now: () => TEST_NOW,
      logger: false,
      socketAuthTimeoutMs: 1_000,
    });
    await app.ready();
    apps.push(app);
    const room = await createRoom(app);
    const socket = await connect(app, room.roomId);
    const frame = JSON.stringify(clientMessage('session.authenticate', { token: room.hostToken }));
    const observed = vi.fn();
    socket.on('message', observed);
    const closed = nextClose(socket);

    socket.send(frame);
    await blocked.started;
    socket.send(frame);

    try {
      expect(await closed).toEqual({ code: 4408, reason: 'Rate limited' });
    } finally {
      blocked.releaseGate();
    }
    expect(observed).not.toHaveBeenCalled();
    expect(guard.stats()).toEqual({
      activeConnections: 0,
      ipEntries: 0,
      roomEntries: 0,
    });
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

    expect(registry.trackPending('room', stale)).toBe(true);
    expect(registry.claim('room', 'host', stale)).toBe(true);
    expect(registry.trackPending('room', current)).toBe(true);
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
