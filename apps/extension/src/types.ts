import type { PlaybackCommand, PlaybackState } from '@watch-together/protocol';

export interface StartCaptureMessage {
  type: 'START_CAPTURE';
  sessionNonce: string;
  streamId: string;
  roomId: string;
  hostToken: string;
  backendUrl: string;
  turnCredentials: TurnCredentials | null;
}

export interface StopCaptureMessage {
  type: 'STOP_CAPTURE';
  sessionNonce: string;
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

export type VoicePhase = 'off' | 'requesting' | 'live' | 'muted' | 'denied' | 'unavailable';

export interface SetHostVoiceMessage {
  type: 'SET_HOST_VOICE';
  sessionNonce: string;
  action: 'enable' | 'mute' | 'unmute' | 'disable';
}

export interface SetViewerVoiceVolumeMessage {
  type: 'SET_VIEWER_VOICE_VOLUME';
  sessionNonce: string;
  volume: number;
}

export interface VoiceStatusMessage {
  type: 'VOICE_STATUS';
  localPhase: VoicePhase;
  remoteEnabled: boolean;
  remoteMuted: boolean;
  remoteVolume: number;
  error?: string;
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
  sessionNonce: string;
  hostToken: string;
  inviteUrl: string;
  androidInviteUrl: string;
  backendUrl: string;
  captureTabId: number;
  lastStatus?: ConnectionStatusMessage;
  lastPlayback?: PlaybackState;
  lastVoice?: VoiceStatusMessage;
}

export type OffscreenMessage =
  | StartCaptureMessage
  | StopCaptureMessage
  | SetHostVoiceMessage
  | SetViewerVoiceVolumeMessage;
export type ContentMessage = PlaybackCommandMessage;
export type FromContentMessage = PlaybackStateFromContentMessage | PlayerAvailabilityMessage;
export interface SessionBoundMessage {
  sessionNonce: string;
}

export type FromOffscreenMessage = SessionBoundMessage & (
  | ConnectionStatusMessage
  | PlaybackStateMessage
  | PlaybackCommandMessage
  | CaptureEndedMessage
  | VoiceStatusMessage
);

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
