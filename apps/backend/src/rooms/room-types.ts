import type {
  ActorRole,
  PlaybackCommand,
  PlaybackState,
} from '@watch-together/protocol';

export interface RoomRecord {
  id: string;
  hostActorId: string;
  viewerActorId: string | null;
  hostTokenHash: string;
  viewerTokenHash: string | null;
  inviteTokenHash: string | null;
  inviteExpiresAtMs: number;
  reconnectExpiresAtMs: number | null;
  latestPlayback: PlaybackState;
  seenCommandIds: Set<string>;
  chat: ChatRecord[];
  createdAtMs: number;
  endedAtMs: number | null;
}

export interface ChatRecord {
  messageId: string;
  from: ActorRole;
  text: string;
  createdAt: string;
}

export interface CreatedRoom {
  roomId: string;
  hostToken: string;
  viewerInviteToken: string;
  inviteUrl: string;
  inviteExpiresAt: string;
}

export interface JoinedRoom {
  roomId: string;
  viewerToken: string;
  actorId: string;
}

export interface AuthenticatedActor {
  role: ActorRole;
  actorId: string;
}

export type ViewerCommandRejectionReason = 'DUPLICATE' | 'STALE_REVISION';

export type ViewerCommandResult =
  | { accepted: true }
  | {
      accepted: false;
      reason: ViewerCommandRejectionReason;
      state: PlaybackState;
    };

export type HostStateResult =
  | { applied: true; state: PlaybackState }
  | { applied: false; reason: 'INVALID_REVISION'; state: PlaybackState };

export type { PlaybackCommand, PlaybackState };
