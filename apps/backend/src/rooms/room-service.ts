import { randomUUID } from 'node:crypto';
import type { ActorRole, PlaybackCommand, PlaybackState } from '@watch-together/protocol';
import { TokenService } from '../security/token-service.js';
import { RoomDomainError, type RoomDomainErrorCode } from './room-errors.js';
import type { ConsumeInviteResult, RoomStore } from './room-store.js';
import type {
  AuthenticatedActor,
  ChatRecord,
  CreatedRoom,
  HostStateResult,
  JoinedRoom,
  RoomRecord,
  ViewerCommandResult,
} from './room-types.js';

const INVITE_TTL_MS = 10 * 60_000;

const INVITE_ERROR_CODES: Record<
  Exclude<ConsumeInviteResult['status'], 'consumed'>,
  RoomDomainErrorCode
> = {
  'not-found': 'ROOM_NOT_FOUND',
  'already-consumed': 'INVITE_CONSUMED',
  expired: 'INVITE_EXPIRED',
  invalid: 'INVALID_INVITE',
};

export class RoomService {
  constructor(
    private readonly store: RoomStore,
    private readonly tokens: TokenService,
    private readonly now: () => Date,
  ) {}

  async createRoom(publicBaseUrl: string): Promise<CreatedRoom> {
    const createdAt = this.now();
    const roomId = randomUUID();
    const host = this.tokens.issue();
    const invite = this.tokens.issue();
    const inviteExpiresAtMs = createdAt.getTime() + INVITE_TTL_MS;
    const inviteUrl = new URL(publicBaseUrl);
    const basePath = inviteUrl.pathname.replace(/\/+$/, '');
    inviteUrl.pathname = `${basePath}/join/${roomId}`;
    inviteUrl.search = '';
    inviteUrl.hash = `token=${invite.plaintext}`;

    const record: RoomRecord = {
      id: roomId,
      hostActorId: randomUUID(),
      viewerActorId: null,
      hostTokenHash: host.hash,
      viewerTokenHash: null,
      inviteTokenHash: invite.hash,
      inviteExpiresAtMs,
      reconnectExpiresAtMs: null,
      latestPlayback: {
        revision: 0,
        status: 'idle',
        sourceKind: null,
        positionMs: 0,
        durationMs: null,
        updatedAt: createdAt.toISOString(),
      },
      seenCommandIds: new Set(),
      chat: [],
      createdAtMs: createdAt.getTime(),
      endedAtMs: null,
    };
    await this.store.save(record);

    return {
      roomId,
      hostToken: host.plaintext,
      viewerInviteToken: invite.plaintext,
      inviteUrl: inviteUrl.toString(),
      inviteExpiresAt: new Date(inviteExpiresAtMs).toISOString(),
    };
  }

  async joinRoom(roomId: string, plaintextInvite: string): Promise<JoinedRoom> {
    const viewerActorId = randomUUID();
    const viewerToken = this.tokens.issue();
    const result = await this.store.consumeInvite({
      roomId,
      candidateInviteHash: this.tokens.hash(plaintextInvite),
      nowMs: this.now().getTime(),
      viewerActorId,
      viewerTokenHash: viewerToken.hash,
    });

    if (result.status !== 'consumed') {
      throw new RoomDomainError(INVITE_ERROR_CODES[result.status]);
    }

    return { roomId, viewerToken: viewerToken.plaintext, actorId: viewerActorId };
  }

  async endRoom(roomId: string): Promise<{ endedAtMs: number }> {
    const result = await this.store.endRoom(roomId, this.now().getTime());
    if (result.status === 'not-found') throw new RoomDomainError('ROOM_NOT_FOUND');
    return { endedAtMs: result.endedAtMs };
  }

  async authenticate(roomId: string, plaintextToken: string): Promise<AuthenticatedActor> {
    const room = await this.requireRoom(roomId);
    if (this.tokens.matches(plaintextToken, room.hostTokenHash)) {
      return { actorId: room.hostActorId, role: 'host' };
    }
    if (
      room.viewerActorId !== null &&
      room.viewerTokenHash !== null &&
      this.tokens.matches(plaintextToken, room.viewerTokenHash)
    ) {
      return { actorId: room.viewerActorId, role: 'viewer' };
    }
    throw new RoomDomainError('UNAUTHORIZED');
  }

  async acceptViewerCommand(
    roomId: string,
    command: PlaybackCommand,
  ): Promise<ViewerCommandResult> {
    const result = await this.store.acceptViewerCommand(roomId, command);
    if (result.status === 'not-found') throw new RoomDomainError('ROOM_NOT_FOUND');
    if (result.status === 'duplicate') {
      return { accepted: false, reason: 'DUPLICATE', state: result.state };
    }
    if (result.status === 'stale') {
      return { accepted: false, reason: 'STALE_REVISION', state: result.state };
    }
    return { accepted: true };
  }

  async appendChat(roomId: string, from: ActorRole, text: string): Promise<ChatRecord> {
    const result = await this.store.appendChat({
      roomId,
      messageId: randomUUID(),
      from,
      text,
      createdAt: this.now().toISOString(),
    });
    if (result.status === 'not-found') throw new RoomDomainError('ROOM_NOT_FOUND');
    return result.message;
  }

  async applyHostState(roomId: string, state: PlaybackState): Promise<HostStateResult> {
    const result = await this.store.applyHostState(roomId, state);
    if (result.status === 'not-found') throw new RoomDomainError('ROOM_NOT_FOUND');
    if (result.status === 'invalid-revision') {
      return { applied: false, reason: 'INVALID_REVISION', state: result.state };
    }
    return { applied: true, state: result.state };
  }

  async requireRoom(roomId: string): Promise<RoomRecord> {
    const room = await this.store.get(roomId);
    if (!room || room.endedAtMs !== null) {
      throw new RoomDomainError('ROOM_NOT_FOUND');
    }
    return room;
  }
}
