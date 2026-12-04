import { describe, expect, it } from 'vitest';
import type { PlaybackCommand, PlaybackState } from '@watch-together/protocol';
import { InMemoryRoomStore } from '../src/rooms/in-memory-room-store.js';
import { RoomDomainError } from '../src/rooms/room-errors.js';
import type { ViewerCommandResult } from '../src/rooms/room-types.js';
import { RoomService } from '../src/rooms/room-service.js';
import { TokenService } from '../src/security/token-service.js';

const START = new Date('2026-12-04T07:49:00.000Z');

function setup(now = START) {
  let current = now;
  const store = new InMemoryRoomStore();
  const tokens = new TokenService();
  const service = new RoomService(store, tokens, () => current);

  return {
    store,
    tokens,
    service,
    setNow(value: Date) {
      current = value;
    },
  };
}

async function expectDomainError(
  operation: Promise<unknown>,
  code: RoomDomainError['code'],
): Promise<RoomDomainError> {
  try {
    await operation;
  } catch (error) {
    if (!(error instanceof RoomDomainError)) throw error;
    expect(error.code).toBe(code);
    expect(error.message.length).toBeGreaterThan(0);
    expect(error.message.length).toBeLessThanOrEqual(120);
    return error;
  }

  throw new Error(`Expected RoomDomainError with code ${code}`);
}

function playCommand(
  options: { commandId?: string; baseRevision?: number } = {},
): PlaybackCommand {
  return {
    commandId: options.commandId ?? crypto.randomUUID(),
    baseRevision: options.baseRevision ?? 0,
    action: 'play',
  } satisfies PlaybackCommand;
}

function nextState(current: PlaybackState, revision = current.revision + 1): PlaybackState {
  return {
    ...current,
    revision,
    status: 'playing',
    updatedAt: new Date(START.getTime() + revision * 1_000).toISOString(),
  };
}

function rejectionState(result: ViewerCommandResult): PlaybackState | undefined {
  if (!result.accepted) {
    const reason: 'DUPLICATE' | 'STALE_REVISION' = result.reason;
    expect(reason).toMatch(/^(DUPLICATE|STALE_REVISION)$/);
    return result.state;
  }
  return undefined;
}

describe('TokenService', () => {
  it('issues 256-bit base64url tokens and hashes them without retaining plaintext', () => {
    const tokens = new TokenService();
    const issued = tokens.issue();

    expect(Buffer.from(issued.plaintext, 'base64url')).toHaveLength(32);
    expect(issued.plaintext).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(issued.hash).toMatch(/^[a-f0-9]{64}$/);
    expect(issued.hash).toBe(tokens.hash(issued.plaintext));
    expect(issued.hash).not.toContain(issued.plaintext);
  });

  it('matches only the correct plaintext and safely rejects malformed hashes', () => {
    const tokens = new TokenService();
    const issued = tokens.issue();

    expect(tokens.matches(issued.plaintext, issued.hash)).toBe(true);
    expect(tokens.matches(`${issued.plaintext}x`, issued.hash)).toBe(false);
    expect(tokens.matches(issued.plaintext, 'not-hex')).toBe(false);
    expect(tokens.matches(issued.plaintext, 'ab'.repeat(31))).toBe(false);
  });
});

describe('RoomService', () => {
  it('creates a room with fragment invite URL, ten-minute expiry, and idle revision-zero state', async () => {
    const { service } = setup();

    const created = await service.createRoom('https://watch.example');
    const record = await service.requireRoom(created.roomId);

    expect(created.inviteUrl).toBe(
      `https://watch.example/join/${created.roomId}#token=${created.viewerInviteToken}`,
    );
    expect(created.inviteExpiresAt).toBe('2026-12-04T07:59:00.000Z');
    expect(record.latestPlayback).toEqual({
      revision: 0,
      status: 'idle',
      sourceKind: null,
      positionMs: 0,
      durationMs: null,
      updatedAt: START.toISOString(),
    });
  });

  it('builds the join path with URL semantics instead of placing it in query or fragment data', async () => {
    const { service } = setup();

    const created = await service.createRoom(
      'https://watch.example/prefix/?redirect=/old-join#old-fragment',
    );
    const inviteUrl = new URL(created.inviteUrl);

    expect(inviteUrl.pathname).toBe(`/prefix/join/${created.roomId}`);
    expect(inviteUrl.search).toBe('');
    expect(inviteUrl.hash).toBe(`#token=${created.viewerInviteToken}`);
  });

  it('stores hashes and never stores returned plaintext credentials', async () => {
    const { service, store, tokens } = setup();
    const created = await service.createRoom('https://watch.example/');
    const record = await store.get(created.roomId);

    expect(record).toBeDefined();
    expect(record?.hostTokenHash).toBe(tokens.hash(created.hostToken));
    expect(record?.inviteTokenHash).toBe(tokens.hash(created.viewerInviteToken));
    expect(record?.viewerTokenHash).toBeNull();
    expect(JSON.stringify(record)).not.toContain(created.hostToken);
    expect(JSON.stringify(record)).not.toContain(created.viewerInviteToken);
    expect(Object.keys(record ?? {})).not.toContain('hostToken');
    expect(Object.keys(record ?? {})).not.toContain('viewerToken');
    expect(Object.keys(record ?? {})).not.toContain('inviteToken');
  });

  it('consumes an invite exactly once and reports replay with a typed code', async () => {
    const { service } = setup();
    const created = await service.createRoom('https://watch.example');

    const joined = await service.joinRoom(created.roomId, created.viewerInviteToken);

    expect(joined.roomId).toBe(created.roomId);
    expect(joined.actorId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(Buffer.from(joined.viewerToken, 'base64url')).toHaveLength(32);
    await expectDomainError(
      service.joinRoom(created.roomId, created.viewerInviteToken),
      'INVITE_CONSUMED',
    );
  });

  it('rejects expired and invalid invites with distinct typed codes', async () => {
    const expired = setup();
    const expiredRoom = await expired.service.createRoom('https://watch.example');
    expired.setNow(new Date(START.getTime() + 10 * 60_000 + 1));

    await expectDomainError(
      expired.service.joinRoom(expiredRoom.roomId, expiredRoom.viewerInviteToken),
      'INVITE_EXPIRED',
    );

    const invalid = setup();
    const invalidRoom = await invalid.service.createRoom('https://watch.example');
    await expectDomainError(
      invalid.service.joinRoom(invalidRoom.roomId, 'wrong-invite'),
      'INVALID_INVITE',
    );
  });

  it('allows exactly one of two concurrent joins to consume the invite', async () => {
    const { service } = setup();
    const created = await service.createRoom('https://watch.example');

    const results = await Promise.allSettled([
      service.joinRoom(created.roomId, created.viewerInviteToken),
      service.joinRoom(created.roomId, created.viewerInviteToken),
    ]);

    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({
      reason: expect.objectContaining({ code: 'INVITE_CONSUMED' }),
    });
  });

  it('authenticates the host and viewer with their correct actor and role', async () => {
    const { service } = setup();
    const created = await service.createRoom('https://watch.example');
    const joined = await service.joinRoom(created.roomId, created.viewerInviteToken);

    await expect(service.authenticate(created.roomId, created.hostToken)).resolves.toEqual({
      actorId: (await service.requireRoom(created.roomId)).hostActorId,
      role: 'host',
    });
    await expect(service.authenticate(created.roomId, joined.viewerToken)).resolves.toEqual({
      actorId: joined.actorId,
      role: 'viewer',
    });
    await expectDomainError(service.authenticate(created.roomId, 'wrong-token'), 'UNAUTHORIZED');
  });

  it('returns typed duplicate and stale command rejections while accepting a valid command', async () => {
    const { service } = setup();
    const created = await service.createRoom('https://watch.example');
    const valid = playCommand();

    const accepted = await service.acceptViewerCommand(created.roomId, valid);
    expect(accepted).toEqual({ accepted: true });
    expect(rejectionState(accepted)).toBeUndefined();

    const duplicate = await service.acceptViewerCommand(created.roomId, valid);
    expect(duplicate).toMatchObject({
      accepted: false,
      reason: 'DUPLICATE',
      state: { revision: 0 },
    });
    expect(rejectionState(duplicate)?.revision).toBe(0);

    const stale = await service.acceptViewerCommand(
      created.roomId,
      playCommand({ baseRevision: 99 }),
    );
    expect(stale).toMatchObject({
      accepted: false,
      reason: 'STALE_REVISION',
      state: { revision: 0 },
    });
  });

  it('atomically accepts one concurrent copy of the same viewer command', async () => {
    const { service } = setup();
    const created = await service.createRoom('https://watch.example');
    const duplicate = playCommand();

    const results = await Promise.all([
      service.acceptViewerCommand(created.roomId, duplicate),
      service.acceptViewerCommand(created.roomId, duplicate),
    ]);

    expect(results.filter((result) => result.accepted)).toHaveLength(1);
    expect(results.filter((result) => !result.accepted)).toEqual([
      expect.objectContaining({ accepted: false, reason: 'DUPLICATE' }),
    ]);
    expect((await service.requireRoom(created.roomId)).seenCommandIds).toEqual(
      new Set([duplicate.commandId]),
    );
  });

  it('retains only the newest one thousand accepted command IDs', async () => {
    const { service } = setup();
    const created = await service.createRoom('https://watch.example');
    const commandIds = Array.from({ length: 1_001 }, () => crypto.randomUUID());

    for (const commandId of commandIds) {
      await expect(
        service.acceptViewerCommand(created.roomId, playCommand({ commandId })),
      ).resolves.toEqual({ accepted: true });
    }

    const oldestCommandId = commandIds[0];
    const newestCommandId = commandIds.at(-1);
    if (!oldestCommandId || !newestCommandId) throw new Error('command IDs missing in test setup');
    const seen = (await service.requireRoom(created.roomId)).seenCommandIds;
    expect(seen).toHaveLength(1_000);
    expect(seen.has(oldestCommandId)).toBe(false);
    expect(seen.has(newestCommandId)).toBe(true);
  });

  it('atomically appends concurrent host and viewer chat without losing either', async () => {
    const { service } = setup();
    const created = await service.createRoom('https://watch.example');

    const [hostMessage, viewerMessage] = await Promise.all([
      service.appendChat(created.roomId, 'host', 'host message'),
      service.appendChat(created.roomId, 'viewer', 'viewer message'),
    ]);

    expect((await service.requireRoom(created.roomId)).chat).toEqual([
      hostMessage,
      viewerMessage,
    ]);
  });

  it('retains the newest one hundred chat records with exact validated text', async () => {
    const { service } = setup();
    const created = await service.createRoom('https://watch.example');

    for (let index = 0; index < 101; index += 1) {
      await service.appendChat(created.roomId, index % 2 === 0 ? 'host' : 'viewer', `message-${index}`);
    }

    const chat = (await service.requireRoom(created.roomId)).chat;
    expect(chat).toHaveLength(100);
    expect(chat[0]?.text).toBe('message-1');
    expect(chat.at(-1)?.text).toBe('message-100');
  });

  it('deep-clones chat records across save, get, and atomic append results', async () => {
    const { service, store } = setup();
    const created = await service.createRoom('https://watch.example');
    const appended = await service.appendChat(created.roomId, 'host', 'immutable');
    appended.text = 'mutated append result';

    const firstRead = await store.get(created.roomId);
    if (!firstRead) throw new Error('room missing in test setup');
    firstRead.chat[0]!.text = 'mutated read';
    firstRead.chat.push({
      messageId: crypto.randomUUID(),
      from: 'viewer',
      text: 'injected',
      createdAt: START.toISOString(),
    });

    const secondRead = await store.get(created.roomId);
    expect(secondRead?.chat).toEqual([
      expect.objectContaining({ from: 'host', text: 'immutable' }),
    ]);

    if (!secondRead) throw new Error('room missing in test setup');
    await store.save(secondRead);
    secondRead.chat[0]!.text = 'mutated after save';
    expect((await store.get(created.roomId))?.chat[0]?.text).toBe('immutable');
  });

  it('accepts only the next host state revision and returns authoritative state on rejection', async () => {
    const { service } = setup();
    const created = await service.createRoom('https://watch.example');
    const current = (await service.requireRoom(created.roomId)).latestPlayback;
    const accepted = nextState(current);

    await expect(service.applyHostState(created.roomId, accepted)).resolves.toEqual({
      applied: true,
      state: accepted,
    });
    await expect(service.applyHostState(created.roomId, accepted)).resolves.toEqual({
      applied: false,
      reason: 'INVALID_REVISION',
      state: accepted,
    });
    await expect(
      service.applyHostState(created.roomId, nextState(accepted, accepted.revision + 2)),
    ).resolves.toEqual({
      applied: false,
      reason: 'INVALID_REVISION',
      state: accepted,
    });
  });

  it('atomically applies one of two concurrent host states for the same next revision', async () => {
    const { service } = setup();
    const created = await service.createRoom('https://watch.example');
    const current = (await service.requireRoom(created.roomId)).latestPlayback;
    const playing = nextState(current);
    const paused = { ...nextState(current), status: 'paused' } satisfies PlaybackState;

    const results = await Promise.allSettled([
      service.applyHostState(created.roomId, playing),
      service.applyHostState(created.roomId, paused),
    ]);

    const applied = results.filter(
      (result) => result.status === 'fulfilled' && result.value.applied,
    );
    const rejected = results.filter(
      (result) => result.status === 'fulfilled' && !result.value.applied,
    );
    expect(applied).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    if (applied[0]?.status !== 'fulfilled' || !applied[0].value.applied) {
      throw new Error('expected one applied host state');
    }
    expect((await service.requireRoom(created.roomId)).latestPlayback).toEqual(
      applied[0].value.state,
    );
  });

  it('requires an active room and rejects missing or ended rooms', async () => {
    const { service, store } = setup();

    await expectDomainError(service.requireRoom(crypto.randomUUID()), 'ROOM_NOT_FOUND');

    const created = await service.createRoom('https://watch.example');
    const record = await store.get(created.roomId);
    expect(record).toBeDefined();
    if (!record) throw new Error('room missing in test setup');
    record.endedAtMs = START.getTime();
    await store.save(record);

    await expectDomainError(service.requireRoom(created.roomId), 'ROOM_NOT_FOUND');
    await expectDomainError(service.authenticate(created.roomId, created.hostToken), 'ROOM_NOT_FOUND');
    await expectDomainError(
      service.acceptViewerCommand(created.roomId, playCommand()),
      'ROOM_NOT_FOUND',
    );
    await expectDomainError(
      service.applyHostState(created.roomId, nextState(record.latestPlayback)),
      'ROOM_NOT_FOUND',
    );
  });
});

describe('InMemoryRoomStore sweep', () => {
  it('removes an unused room after its invite expires', async () => {
    const { service, store } = setup();
    const room = await service.createRoom('https://watch.example');

    expect(await store.sweep(START.getTime() + 10 * 60_000)).toBe(1);
    await expect(store.get(room.roomId)).resolves.toBeUndefined();
  });

  it('removes a room after its reconnect window expires', async () => {
    const { service, store } = setup();
    const room = await service.createRoom('https://watch.example');
    await service.joinRoom(room.roomId, room.viewerInviteToken);
    const record = await store.get(room.roomId);
    if (!record) throw new Error('room missing in test setup');
    record.reconnectExpiresAtMs = START.getTime() + 1_000;
    await store.save(record);

    expect(await store.sweep(START.getTime() + 1_000)).toBe(1);
    await expect(store.get(room.roomId)).resolves.toBeUndefined();
  });

  it('retains an ended room for fifteen minutes and removes it at the boundary', async () => {
    const { service, store } = setup();
    const room = await service.createRoom('https://watch.example');
    const record = await store.get(room.roomId);
    if (!record) throw new Error('room missing in test setup');
    record.endedAtMs = START.getTime();
    await store.save(record);

    expect(await store.sweep(START.getTime() + 15 * 60_000 - 1)).toBe(0);
    await expect(store.get(room.roomId)).resolves.toBeDefined();
    expect(await store.sweep(START.getTime() + 15 * 60_000)).toBe(1);
    await expect(store.get(room.roomId)).resolves.toBeUndefined();
  });

  it('keeps active rooms whose expiry windows have not elapsed', async () => {
    const { service, store } = setup();
    const unused = await service.createRoom('https://watch.example');
    const reconnect = await service.createRoom('https://watch.example');
    await service.joinRoom(reconnect.roomId, reconnect.viewerInviteToken);
    const reconnectRecord = await store.get(reconnect.roomId);
    if (!reconnectRecord) throw new Error('room missing in test setup');
    reconnectRecord.reconnectExpiresAtMs = START.getTime() + 10 * 60_000;
    await store.save(reconnectRecord);

    expect(await store.sweep(START.getTime() + 10 * 60_000 - 1)).toBe(0);
    await expect(store.get(unused.roomId)).resolves.toBeDefined();
    await expect(store.get(reconnect.roomId)).resolves.toBeDefined();
  });
});
