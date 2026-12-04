import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ConfigSchema } from '../src/config.js';
import { createTestApp, TEST_NOW } from './helpers/test-app.js';

const TURN_SECRET = 'test-only-turn-secret-32-characters-minimum';
const TURN_URLS = 'turn:turn.example:3478,turns:turn.example:5349?transport=tcp';

async function createAndJoin() {
  const app = await createTestApp({
    config: { TURN_SECRET, TURN_URLS, TURN_TTL_SECONDS: 600 },
  });
  const createdResponse = await app.inject({ method: 'POST', url: '/v1/rooms' });
  const created = createdResponse.json<{
    roomId: string;
    hostToken: string;
    inviteUrl: string;
  }>();
  const inviteToken = new URL(created.inviteUrl).hash.slice('#token='.length);
  const joinedResponse = await app.inject({
    method: 'POST',
    url: '/v1/rooms/join',
    payload: { roomId: created.roomId, inviteToken },
  });
  const joined = joinedResponse.json<{ actorId: string; viewerToken: string }>();
  return { app, created, joined };
}

describe('TURN credential route', () => {
  it('returns authenticated short-lived coturn REST credentials without caching', async () => {
    const { app, created, joined } = await createAndJoin();
    try {
      const response = await app.inject({
        method: 'POST',
        url: `/v1/rooms/${created.roomId}/turn-credentials`,
        headers: { authorization: `Bearer ${joined.viewerToken}` },
      });

      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      const body = response.json<{
        username: string;
        credential: string;
        ttlSeconds: number;
        iceServers: Array<{ urls: string; username: string; credential: string }>;
      }>();
      const expiresAt = Math.floor(TEST_NOW.getTime() / 1_000) + 600;
      expect(body.username).toBe(`${expiresAt}:${joined.actorId}`);
      expect(body.credential).toBe(
        createHmac('sha1', TURN_SECRET).update(body.username).digest('base64'),
      );
      expect(body.ttlSeconds).toBe(600);
      expect(body.iceServers.map((server) => server.urls)).toEqual([
        'turn:turn.example:3478',
        'turns:turn.example:5349?transport=tcp',
      ]);
      expect(body.iceServers.every((server) => server.credential === body.credential)).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('does not enumerate rooms and is absent when TURN is disabled', async () => {
    const disabled = await createTestApp();
    try {
      expect(
        (
          await disabled.inject({
            method: 'POST',
            url: `/v1/rooms/${randomUUID()}/turn-credentials`,
          })
        ).statusCode,
      ).toBe(404);
    } finally {
      await disabled.close();
    }

    const { app, created } = await createAndJoin();
    try {
      for (const authorization of [undefined, `Bearer ${randomBytes(32).toString('base64url')}`]) {
        const response = await app.inject({
          method: 'POST',
          url: `/v1/rooms/${created.roomId}/turn-credentials`,
          ...(authorization ? { headers: { authorization } } : {}),
        });
        expect(response.statusCode).toBe(401);
        expect(response.json()).toEqual({ code: 'UNAUTHORIZED' });
      }
    } finally {
      await app.close();
    }
  });

  it('requires secret and validated TURN URLs as one configuration unit', () => {
    expect(() =>
      ConfigSchema.parse({ TURN_SECRET, PUBLIC_BASE_URL: 'http://localhost:3000' }),
    ).toThrow(/configured together/);
    expect(() =>
      ConfigSchema.parse({ TURN_URLS, PUBLIC_BASE_URL: 'http://localhost:3000' }),
    ).toThrow(/configured together/);
    expect(() =>
      ConfigSchema.parse({
        TURN_SECRET,
        TURN_URLS: 'https://not-turn.example',
        PUBLIC_BASE_URL: 'http://localhost:3000',
      }),
    ).toThrow(/TURN URLs/);
  });
});
