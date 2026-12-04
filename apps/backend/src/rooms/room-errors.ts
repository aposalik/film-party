export const ROOM_DOMAIN_ERROR_CODES = [
  'ROOM_NOT_FOUND',
  'INVITE_CONSUMED',
  'INVITE_EXPIRED',
  'INVALID_INVITE',
  'UNAUTHORIZED',
  'INVALID_REVISION',
] as const;

export type RoomDomainErrorCode = (typeof ROOM_DOMAIN_ERROR_CODES)[number];

const ERROR_MESSAGES: Record<RoomDomainErrorCode, string> = {
  ROOM_NOT_FOUND: 'Room not found',
  INVITE_CONSUMED: 'Invite has already been consumed',
  INVITE_EXPIRED: 'Invite has expired',
  INVALID_INVITE: 'Invite is invalid',
  UNAUTHORIZED: 'Room credential is invalid',
  INVALID_REVISION: 'Playback revision is invalid',
};

export class RoomDomainError extends Error {
  readonly code: RoomDomainErrorCode;

  constructor(code: RoomDomainErrorCode) {
    super(ERROR_MESSAGES[code]);
    this.name = 'RoomDomainError';
    this.code = code;
  }
}
