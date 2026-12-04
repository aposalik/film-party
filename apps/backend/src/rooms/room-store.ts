import type { PlaybackCommand, PlaybackState, RoomRecord } from './room-types.js';

export const MAX_SEEN_COMMAND_IDS = 1_000;

export interface ConsumeInviteInput {
  roomId: string;
  candidateInviteHash: string;
  nowMs: number;
  viewerActorId: string;
  viewerTokenHash: string;
}

export type ConsumeInviteResult =
  | { status: 'consumed'; record: RoomRecord }
  | { status: 'not-found' }
  | { status: 'already-consumed' }
  | { status: 'expired' }
  | { status: 'invalid' };

export type AcceptViewerCommandResult =
  | { status: 'accepted' }
  | { status: 'not-found' }
  | { status: 'duplicate'; state: PlaybackState }
  | { status: 'stale'; state: PlaybackState };

export type ApplyHostStateResult =
  | { status: 'applied'; state: PlaybackState }
  | { status: 'not-found' }
  | { status: 'invalid-revision' };

export interface RoomStore {
  get(roomId: string): Promise<RoomRecord | undefined>;
  save(record: RoomRecord): Promise<void>;
  delete(roomId: string): Promise<boolean>;
  consumeInvite(input: ConsumeInviteInput): Promise<ConsumeInviteResult>;
  acceptViewerCommand(
    roomId: string,
    command: PlaybackCommand,
  ): Promise<AcceptViewerCommandResult>;
  applyHostState(roomId: string, state: PlaybackState): Promise<ApplyHostStateResult>;
  sweep(nowMs: number): Promise<number>;
}
