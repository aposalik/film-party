import { timingSafeEqual } from 'node:crypto';
import type {
  ConsumeInviteInput,
  ConsumeInviteResult,
  RoomStore,
} from './room-store.js';
import type { RoomRecord } from './room-types.js';

const SHA_256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const ENDED_ROOM_RETENTION_MS = 15 * 60_000;

function cloneRecord(record: RoomRecord): RoomRecord {
  return {
    ...record,
    latestPlayback: { ...record.latestPlayback },
    seenCommandIds: new Set(record.seenCommandIds),
  };
}

function hashesMatch(candidate: string, expected: string): boolean {
  if (!SHA_256_HEX_PATTERN.test(candidate) || !SHA_256_HEX_PATTERN.test(expected)) {
    return false;
  }

  const candidateBuffer = Buffer.from(candidate, 'hex');
  const expectedBuffer = Buffer.from(expected, 'hex');
  return (
    candidateBuffer.length === expectedBuffer.length &&
    timingSafeEqual(candidateBuffer, expectedBuffer)
  );
}

export class InMemoryRoomStore implements RoomStore {
  readonly #rooms = new Map<string, RoomRecord>();

  async get(roomId: string): Promise<RoomRecord | undefined> {
    const record = this.#rooms.get(roomId);
    return record ? cloneRecord(record) : undefined;
  }

  async save(record: RoomRecord): Promise<void> {
    this.#rooms.set(record.id, cloneRecord(record));
  }

  async delete(roomId: string): Promise<boolean> {
    return this.#rooms.delete(roomId);
  }

  async consumeInvite(input: ConsumeInviteInput): Promise<ConsumeInviteResult> {
    // This method intentionally has no await: lookup, validation, and mutation happen
    // in one synchronous turn, so two callers cannot consume the same invite.
    const stored = this.#rooms.get(input.roomId);
    if (!stored || stored.endedAtMs !== null) return { status: 'not-found' };
    if (stored.inviteTokenHash === null || stored.viewerActorId !== null) {
      return { status: 'already-consumed' };
    }
    if (input.nowMs >= stored.inviteExpiresAtMs) return { status: 'expired' };
    if (!hashesMatch(input.candidateInviteHash, stored.inviteTokenHash)) {
      return { status: 'invalid' };
    }

    const consumed: RoomRecord = {
      ...stored,
      viewerActorId: input.viewerActorId,
      viewerTokenHash: input.viewerTokenHash,
      inviteTokenHash: null,
      seenCommandIds: new Set(stored.seenCommandIds),
      latestPlayback: { ...stored.latestPlayback },
    };
    this.#rooms.set(input.roomId, consumed);
    return { status: 'consumed', record: cloneRecord(consumed) };
  }

  async sweep(nowMs: number): Promise<number> {
    let removed = 0;

    for (const [roomId, room] of this.#rooms) {
      const endedRetentionElapsed =
        room.endedAtMs !== null && nowMs >= room.endedAtMs + ENDED_ROOM_RETENTION_MS;
      const unusedInviteExpired =
        room.endedAtMs === null &&
        room.viewerActorId === null &&
        nowMs >= room.inviteExpiresAtMs;
      const reconnectExpired =
        room.endedAtMs === null &&
        room.reconnectExpiresAtMs !== null &&
        nowMs >= room.reconnectExpiresAtMs;

      if (endedRetentionElapsed || unusedInviteExpired || reconnectExpired) {
        this.#rooms.delete(roomId);
        removed += 1;
      }
    }

    return removed;
  }
}
