import { randomBytes, randomUUID } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildApp } from '../src/app.js';
import { ConfigSchema } from '../src/config.js';
import { InMemoryRoomStore } from '../src/rooms/in-memory-room-store.js';
import { createTestApp, TEST_NOW } from './helpers/test-app.js';

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const CreatedRoomResponseSchema = z
  .object({
    roomId: z.uuid(),
    hostToken: z.string().regex(TOKEN_PATTERN),
    inviteUrl: z.url(),
    inviteExpiresAt: z.iso.datetime(),
  })
  .strict();

const JoinedRoomResponseSchema = z
  .object({
    roomId: z.uuid(),
    viewerToken: z.string().regex(TOKEN_PATTERN),
    actorId: z.uuid(),
  })
  .strict();

const ErrorResponseSchema = z.object({ code: z.string() }).strict();

type CreatedRoomResponse = z.infer<typeof CreatedRoomResponseSchema>;

const apps: Awaited<ReturnType<typeof createTestApp>>[] = [];

async function appForTest(options?: Parameters<typeof createTestApp>[0]) {
  const app = await createTestApp(options);
  apps.push(app);
  return app;
}

async function createRoom(
  app: Awaited<ReturnType<typeof createTestApp>>,
): Promise<CreatedRoomResponse> {
  const response = await app.inject({ method: 'POST', url: '/v1/rooms' });
  expect(response.statusCode).toBe(201);
  return CreatedRoomResponseSchema.parse(response.json());
}

function inviteTokenFrom(inviteUrl: string): string {
  const token = new URL(inviteUrl).hash.match(/^#token=([A-Za-z0-9_-]+)$/)?.[1];
  if (!token) throw new Error('Expected invite token in URL fragment');
  return token;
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

class FailingRoomStore extends InMemoryRoomStore {
  override async consumeInvite(): Promise<never> {
    throw new Error('DB_PASSWORD=leaked');
  }
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe('ConfigSchema', () => {
  it('applies safe local defaults and accepts unrelated process environment keys', () => {
    expect(ConfigSchema.parse({ PATH: '/usr/bin' })).toEqual({
      PORT: 3000,
      HOST: '127.0.0.1',
      PUBLIC_BASE_URL: 'http://localhost:3000/',
      TURN_URLS: [],
      TURN_TTL_SECONDS: 3_600,
    });
  });

  it('coerces a valid string port', () => {
    expect(ConfigSchema.parse({ PORT: '4321' }).PORT).toBe(4321);
  });

  it.each(['0', '65536', '1.5', 'not-a-port'])('rejects invalid port %s', (PORT) => {
    expect(() => ConfigSchema.parse({ PORT })).toThrow(z.ZodError);
  });

  it('canonicalizes safe root and path-prefix base URLs through URL', () => {
    expect(ConfigSchema.parse({ PUBLIC_BASE_URL: 'https://WATCH.example:443' }).PUBLIC_BASE_URL).toBe(
      'https://watch.example/',
    );
    expect(
      ConfigSchema.parse({ PUBLIC_BASE_URL: 'https://watch.example/app path' }).PUBLIC_BASE_URL,
    ).toBe('https://watch.example/app%20path');
  });

  it.each([
    'ftp://watch.example',
    'https://user:password@watch.example',
    'https://watch.example/?invite=secret',
    'https://watch.example/?',
    'https://watch.example/#secret',
    'https://watch.example/#',
    'not-a-url',
  ])('rejects unsafe public base URL %s', (PUBLIC_BASE_URL) => {
    expect(() => ConfigSchema.parse({ PUBLIC_BASE_URL })).toThrow(z.ZodError);
  });
});

describe('room HTTP routes', () => {
  it('creates a room without a request body and returns only intended host credentials', async () => {
    const app = await appForTest();

    const response = await app.inject({ method: 'POST', url: '/v1/rooms' });
    const room = CreatedRoomResponseSchema.parse(response.json());

    expect(response.statusCode).toBe(201);
    expect(room.roomId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(room.hostToken).toMatch(TOKEN_PATTERN);
    expect(room.inviteUrl).toBe(
      `https://watch.example/join/${room.roomId}#token=${inviteTokenFrom(room.inviteUrl)}`,
    );
    expect(room.inviteExpiresAt).toBe('2026-12-04T08:10:00.000Z');
    expect(response.json()).not.toHaveProperty('viewerInviteToken');
    expect(Object.keys(response.json())).toEqual([
      'roomId',
      'hostToken',
      'inviteUrl',
      'inviteExpiresAt',
    ]);
    expect(response.body).not.toMatch(/hash/i);
  });

  it.each([
    ['root URL', 'https://watch.example', '/join/'],
    ['root URL with slash', 'https://watch.example/', '/join/'],
    ['path prefix', 'https://watch.example/watch', '/watch/join/'],
    ['path prefix with slash', 'https://watch.example/watch/', '/watch/join/'],
  ])('constructs invite URLs safely from a %s', async (_name, PUBLIC_BASE_URL, pathPrefix) => {
    const injectedNow = new Date('2030-01-02T03:04:05.000Z');
    const app = await appForTest({
      config: { PUBLIC_BASE_URL },
      now: () => injectedNow,
    });

    const room = await createRoom(app);
    const inviteUrl = new URL(room.inviteUrl);

    expect(room.inviteExpiresAt).toBe('2030-01-02T03:14:05.000Z');
    expect(inviteUrl.pathname).toBe(`${pathPrefix}${room.roomId}`);
    expect(inviteUrl.search).toBe('');
    expect(inviteUrl.hash).toBe(`#token=${inviteTokenFrom(room.inviteUrl)}`);
    expect(room.inviteUrl).not.toContain('watch.example//join');
  });

  it('joins once and returns only the intended viewer credential and actor', async () => {
    const app = await appForTest();
    const room = await createRoom(app);

    const response = await app.inject({
      method: 'POST',
      url: '/v1/rooms/join',
      payload: {
        roomId: room.roomId,
        inviteToken: inviteTokenFrom(room.inviteUrl),
      },
    });
    const joined = JoinedRoomResponseSchema.parse(response.json());

    expect(response.statusCode).toBe(200);
    expect(joined.roomId).toBe(room.roomId);
    expect(joined.viewerToken).toMatch(TOKEN_PATTERN);
    expect(joined.actorId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(Object.keys(response.json())).toEqual(['roomId', 'viewerToken', 'actorId']);
    expect(response.body).not.toMatch(/hash|inviteToken|hostToken/i);
  });

  it('maps invite replay to a stable 409 response', async () => {
    const app = await appForTest();
    const room = await createRoom(app);
    const payload = {
      roomId: room.roomId,
      inviteToken: inviteTokenFrom(room.inviteUrl),
    };
    expect((await app.inject({ method: 'POST', url: '/v1/rooms/join', payload })).statusCode).toBe(
      200,
    );

    const replay = await app.inject({ method: 'POST', url: '/v1/rooms/join', payload });

    expect(replay.statusCode).toBe(409);
    expect(ErrorResponseSchema.parse(replay.json())).toEqual({ code: 'INVITE_CONSUMED' });
  });

  it('maps an expired invite to a stable 410 response using the injected clock', async () => {
    let now = TEST_NOW;
    const app = await appForTest({ now: () => now });
    const room = await createRoom(app);
    now = new Date(TEST_NOW.getTime() + 10 * 60_000);

    const response = await app.inject({
      method: 'POST',
      url: '/v1/rooms/join',
      payload: {
        roomId: room.roomId,
        inviteToken: inviteTokenFrom(room.inviteUrl),
      },
    });

    expect(response.statusCode).toBe(410);
    expect(ErrorResponseSchema.parse(response.json())).toEqual({ code: 'INVITE_EXPIRED' });
  });

  it('maps a wrong well-formed invite to a stable 401 response', async () => {
    const app = await appForTest();
    const room = await createRoom(app);

    const response = await app.inject({
      method: 'POST',
      url: '/v1/rooms/join',
      payload: { roomId: room.roomId, inviteToken: fakeToken() },
    });

    expect(response.statusCode).toBe(401);
    expect(ErrorResponseSchema.parse(response.json())).toEqual({ code: 'INVALID_INVITE' });
  });

  it('maps an unknown room to a stable 404 response', async () => {
    const app = await appForTest();

    const response = await app.inject({
      method: 'POST',
      url: '/v1/rooms/join',
      payload: { roomId: randomUUID(), inviteToken: fakeToken() },
    });

    expect(response.statusCode).toBe(404);
    expect(ErrorResponseSchema.parse(response.json())).toEqual({ code: 'ROOM_NOT_FOUND' });
  });

  it('returns a generic 500 and never logs an unexpected error secret', async () => {
    const capture = logCapture();
    const app = buildApp(ConfigSchema.parse({ PUBLIC_BASE_URL: 'https://watch.example' }), {
      store: new FailingRoomStore(),
      now: () => TEST_NOW,
      loggerStream: capture.stream,
    });
    await app.ready();
    apps.push(app);
    const room = await createRoom(app);

    const response = await app.inject({
      method: 'POST',
      url: '/v1/rooms/join',
      payload: { roomId: room.roomId, inviteToken: inviteTokenFrom(room.inviteUrl) },
    });

    expect(response.statusCode).toBe(500);
    expect(response.json()).toEqual({ code: 'INTERNAL_ERROR' });
    expect(response.body).not.toContain('DB_PASSWORD=leaked');
    expect(capture.read()).not.toContain('DB_PASSWORD=leaked');
    expect(capture.read()).toContain('UnexpectedError');
  });

  it('strips query strings from production-style request logs', async () => {
    const capture = logCapture();
    const app = buildApp(ConfigSchema.parse({ PUBLIC_BASE_URL: 'https://watch.example' }), {
      now: () => TEST_NOW,
      loggerStream: capture.stream,
    });
    await app.ready();
    apps.push(app);

    await app.inject({ method: 'POST', url: '/v1/rooms?inviteToken=LEAKME' });
    const logs = capture.read();

    expect(logs).not.toContain('LEAKME');
    expect(logs).not.toContain('inviteToken=');
    expect(logs).toContain('/v1/rooms');
    expect(logs).toContain('POST');
  });

  it.each([
    ['unmatched path', '/missing?inviteToken=LEAKME', '/missing'],
    ['unsupported method', '/v1/rooms?inviteToken=LEAKME', '/v1/rooms'],
  ])('returns a fixed secret-free 404 for an %s', async (_name, url, safePath) => {
    const capture = logCapture();
    const app = buildApp(ConfigSchema.parse({ PUBLIC_BASE_URL: 'https://watch.example' }), {
      now: () => TEST_NOW,
      loggerStream: capture.stream,
    });
    await app.ready();
    apps.push(app);

    const response = await app.inject({ method: 'GET', url });
    const logs = capture.read();

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ code: 'NOT_FOUND' });
    expect(response.body).not.toContain('LEAKME');
    expect(response.body).not.toContain('inviteToken=');
    expect(logs).not.toContain('LEAKME');
    expect(logs).not.toContain('inviteToken=');
    expect(logs).toContain(safePath);
    expect(logs).toContain('GET');
  });

  it('keeps domain error mappings unchanged with production-style logging', async () => {
    const capture = logCapture();
    const app = buildApp(ConfigSchema.parse({ PUBLIC_BASE_URL: 'https://watch.example' }), {
      now: () => TEST_NOW,
      loggerStream: capture.stream,
    });
    await app.ready();
    apps.push(app);
    const room = await createRoom(app);
    const wrongInvite = fakeToken();

    const response = await app.inject({
      method: 'POST',
      url: '/v1/rooms/join',
      payload: { roomId: room.roomId, inviteToken: wrongInvite },
    });

    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ code: 'INVALID_INVITE' });
    expect(capture.read()).not.toContain(wrongInvite);
  });

  it('preserves a safe 415 response for unsupported content types', async () => {
    const app = await appForTest();

    const response = await app.inject({
      method: 'POST',
      url: '/v1/rooms/join',
      headers: { 'content-type': 'application/xml' },
      payload: '<join />',
    });

    expect(response.statusCode).toBe(415);
    expect(response.json()).toEqual({ code: 'INVALID_REQUEST' });
  });

  it.each([
    ['invalid UUID', { roomId: 'not-a-uuid', inviteToken: fakeToken() }],
    ['missing roomId', { inviteToken: fakeToken() }],
    ['missing inviteToken', { roomId: randomUUID() }],
    ['extra field', { roomId: randomUUID(), inviteToken: fakeToken(), extra: true }],
    ['invalid token characters', { roomId: randomUUID(), inviteToken: 'x'.repeat(42) + '+' }],
    ['short token', { roomId: randomUUID(), inviteToken: 'short' }],
  ])('rejects %s with a stable 400 response', async (_name, payload) => {
    const app = await appForTest();

    const response = await app.inject({ method: 'POST', url: '/v1/rooms/join', payload });

    expect(response.statusCode).toBe(400);
    expect(ErrorResponseSchema.parse(response.json())).toEqual({ code: 'INVALID_REQUEST' });
  });
});
