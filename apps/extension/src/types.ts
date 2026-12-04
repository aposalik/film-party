import type { PlaybackCommand, PlaybackState } from '@watch-together/protocol';

export interface StartCaptureMessage {
  type: 'START_CAPTURE';
  streamId: string;
  roomId: string;
  hostToken: string;
  backendUrl: string;
  turnCredentials: TurnCredentials | null;
}

export interface StopCaptureMessage {
  type: 'STOP_CAPTURE';
}

export interface PlaybackCommandMessage {
  type: 'PLAYBACK_COMMAND';
  command: PlaybackCommand;
}

export interface PlaybackStateFromContentMessage {
  type: 'PLAYBACK_STATE_FROM_CONTENT';
  state: PlaybackObservation;
}

export interface PlayerAvailabilityMessage {
  type: 'PLAYER_AVAILABILITY';
  available: boolean;
}

export interface CaptureEndedMessage {
  type: 'CAPTURE_ENDED';
  reason: 'track-ended' | 'source-unavailable' | 'connection-failed';
}

export interface PlaybackObservation {
  status: PlaybackState['status'];
  positionMs: number;
  durationMs: number | null;
  sourceKind: 'chrome-tab';
}

export interface PlaybackStateMessage {
  type: 'PLAYBACK_STATE';
  state: PlaybackState;
}

export interface ConnectionStatusMessage {
  type: 'CONNECTION_STATUS';
  status:
    | 'capturing'
    | 'connecting'
    | 'authenticated'
    | 'waiting-for-viewer'
    | 'negotiating'
    | 'peer-connected'
    | 'disconnected'
    | 'error';
  error?: string;
}

export interface SessionState {
  roomId: string;
  hostToken: string;
  inviteUrl: string;
  androidInviteUrl: string;
  backendUrl: string;
  captureTabId: number;
  lastStatus?: ConnectionStatusMessage;
  lastPlayback?: PlaybackState;
}

export type OffscreenMessage = StartCaptureMessage | StopCaptureMessage;
export type ContentMessage = PlaybackCommandMessage;
export type FromContentMessage = PlaybackStateFromContentMessage | PlayerAvailabilityMessage;
export type FromOffscreenMessage =
  | ConnectionStatusMessage
  | PlaybackStateMessage
  | PlaybackCommandMessage
  | CaptureEndedMessage;

export interface TurnCredentials {
  username: string;
  credential: string;
  ttlSeconds: number;
  iceServers: { urls: string; username: string; credential: string }[];
}

export interface CreateRoomResponse {
  roomId: string;
  hostToken: string;
  inviteUrl: string;
  inviteExpiresAt: string;
}

export interface StartSharingResponse {
  ok: boolean;
  inviteUrl?: string;
  error?: string;
}
