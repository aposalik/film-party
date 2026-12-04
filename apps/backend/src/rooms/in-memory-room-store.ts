import { timingSafeEqual } from 'node:crypto';
import type {
  AcceptViewerCommandResult,
  AppendChatInput,
  AppendChatResult,
  ApplyHostStateResult,
  ConsumeInviteInput,
  ConsumeInviteResult,
  EndRoomResult,
  RoomStore,
} from './room-store.js';
import { MAX_CHAT_RECORDS, MAX_SEEN_COMMAND_IDS } from './room-store.js';
import type { PlaybackCommand, PlaybackState, RoomRecord } from './room-types.js';

const SHA_256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const ENDED_ROOM_RETENTION_MS = 15 * 60_000;

function cloneRecord(record: RoomRecord): RoomRecord {
  return {
    ...record,
    latestPlayback: { ...record.latestPlayback },
    seenCommandIds: new Set(record.seenCommandIds),
    chat: record.chat.map((message) => ({ ...message })),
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

  async endRoom(roomId: string, endedAtMs: number): Promise<EndRoomResult> {
    // Active check and end marker are one synchronous store operation. A Redis
    // implementation must preserve this winner with a transaction, Lua, or CAS.
    const stored = this.#rooms.get(roomId);
    if (!stored || stored.endedAtMs !== null) return { status: 'not-found' };

    const ended = cloneRecord(stored);
    ended.endedAtMs = endedAtMs;
    this.#rooms.set(roomId, ended);
    return { status: 'ended', endedAtMs };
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
      ...cloneRecord(stored),
      viewerActorId: input.viewerActorId,
      viewerTokenHash: input.viewerTokenHash,
      inviteTokenHash: null,
    };
    this.#rooms.set(input.roomId, consumed);
    return { status: 'consumed', record: cloneRecord(consumed) };
  }

  async appendChat(input: AppendChatInput): Promise<AppendChatResult> {
    // Keep append and retention in one synchronous turn. Redis implementations
    // must preserve this contract with a transaction, Lua script, or CAS.
    const stored = this.#rooms.get(input.roomId);
    if (!stored || stored.endedAtMs !== null) return { status: 'not-found' };

    const message = {
      messageId: input.messageId,
      from: input.from,
      text: input.text,
      createdAt: input.createdAt,
    };
    const updated = cloneRecord(stored);
    updated.chat.push(message);
    if (updated.chat.length > MAX_CHAT_RECORDS) {
      updated.chat.splice(0, updated.chat.length - MAX_CHAT_RECORDS);
    }
    this.#rooms.set(input.roomId, updated);
    return { status: 'appended', message: { ...message } };
  }

  async acceptViewerCommand(
    roomId: string,
    command: PlaybackCommand,
  ): Promise<AcceptViewerCommandResult> {
    // Keep the complete read/check/write sequence synchronous. Redis stores must
    // preserve this contract with a transaction, Lua script, or equivalent CAS.
    const stored = this.#rooms.get(roomId);
    if (!stored || stored.endedAtMs !== null) return { status: 'not-found' };
    if (stored.seenCommandIds.has(command.commandId)) {
      return { status: 'duplicate', state: { ...stored.latestPlayback } };
    }
    if (command.baseRevision !== stored.latestPlayback.revision) {
      return { status: 'stale', state: { ...stored.latestPlayback } };
    }

    const updated = cloneRecord(stored);
    updated.seenCommandIds.add(command.commandId);
    // Idempotency is guaranteed within this newest-first retention window.
    if (updated.seenCommandIds.size > MAX_SEEN_COMMAND_IDS) {
      const oldest = updated.seenCommandIds.values().next();
      if (!oldest.done) updated.seenCommandIds.delete(oldest.value);
    }
    this.#rooms.set(roomId, updated);
    return { status: 'accepted' };
  }

  async applyHostState(
    roomId: string,
    state: PlaybackState,
  ): Promise<ApplyHostStateResult> {
    // Revision validation and persistence are one synchronous store operation.
    const stored = this.#rooms.get(roomId);
    if (!stored || stored.endedAtMs !== null) return { status: 'not-found' };
    if (state.revision !== stored.latestPlayback.revision + 1) {
      return { status: 'invalid-revision', state: { ...stored.latestPlayback } };
    }

    const updated = cloneRecord(stored);
    updated.latestPlayback = { ...state };
    this.#rooms.set(roomId, updated);
    return { status: 'applied', state: { ...state } };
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
