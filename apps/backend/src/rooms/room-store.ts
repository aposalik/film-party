import type { RoomRecord } from './room-types.js';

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

export interface RoomStore {
  get(roomId: string): Promise<RoomRecord | undefined>;
  save(record: RoomRecord): Promise<void>;
  delete(roomId: string): Promise<boolean>;
  consumeInvite(input: ConsumeInviteInput): Promise<ConsumeInviteResult>;
  sweep(nowMs: number): Promise<number>;
}
