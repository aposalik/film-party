import type { ClientMessage, PlaybackState, ServerMessage } from '@watch-together/protocol';

export type ClientMessageType = ClientMessage['type'];
export type ClientPayload<Type extends ClientMessageType> = Extract<
  ClientMessage,
  { type: Type }
>['payload'];

const SERVER_MESSAGE_TYPES = new Set<ServerMessage['type']>([
  'session.authenticated',
  'presence.snapshot',
  'signal.offer',
  'signal.answer',
  'signal.ice',
  'playback.command',
  'playback.state',
  'voice.state',
  'chat.message',
  'room.ended',
  'error.protocol',
]);

export function createEnvelope<Type extends ClientMessageType>(
  type: Type,
  payload: ClientPayload<Type>,
): Extract<ClientMessage, { type: Type }> {
  return {
    protocolVersion: 1,
    eventId: crypto.randomUUID(),
    sentAt: new Date().toISOString(),
    type,
    payload,
  } as Extract<ClientMessage, { type: Type }>;
}

export function parseServerMessage(raw: string): ServerMessage {
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== 'object') throw new Error('Invalid server message');
  const envelope = value as Record<string, unknown>;
  if (
    envelope['protocolVersion'] !== 1 ||
    typeof envelope['eventId'] !== 'string' ||
    typeof envelope['sentAt'] !== 'string' ||
    typeof envelope['type'] !== 'string' ||
    !SERVER_MESSAGE_TYPES.has(envelope['type'] as ServerMessage['type']) ||
    !envelope['payload'] ||
    typeof envelope['payload'] !== 'object'
  ) {
    throw new Error('Invalid server message');
  }
  return value as ServerMessage;
}

export function normalizeBackendUrl(raw: string): string {
  const url = new URL(raw.trim());
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Backend URL must use HTTP or HTTPS');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('Backend URL must not contain credentials, query, or fragment');
  }
  return url.toString().replace(/\/$/, '');
}

export function buildAndroidInviteUrl(inviteUrl: string, backendUrl: string): string {
  const invite = new URL(inviteUrl);
  const roomId = invite.pathname.split('/').filter(Boolean).at(-1) ?? '';
  const token = new URLSearchParams(invite.hash.slice(1)).get('token') ?? '';
  if (!/^[0-9a-f-]{36}$/i.test(roomId) || !/^[A-Za-z0-9_-]{32,256}$/.test(token)) {
    throw new Error('Backend returned an invalid invite URL');
  }
  const deepLink = new URL('watchtogether://join');
  deepLink.searchParams.set('backend', normalizeBackendUrl(backendUrl));
  deepLink.searchParams.set('room', roomId);
  deepLink.hash = new URLSearchParams({ token }).toString();
  return deepLink.toString();
}

export interface PlaybackObservation {
  status: PlaybackState['status'];
  positionMs: number;
  durationMs: number | null;
  sourceKind: 'chrome-tab';
}

export class PlaybackStateSequencer {
  #authoritative: PlaybackState;
  #inFlight: PlaybackState | null = null;
  #pending: PlaybackObservation | null = null;

  constructor(initial?: PlaybackState) {
    this.#authoritative = initial ?? {
      revision: 0,
      status: 'idle',
      sourceKind: null,
      positionMs: 0,
      durationMs: null,
      updatedAt: new Date(0).toISOString(),
    };
  }

  enqueue(observation: PlaybackObservation, now = new Date()): PlaybackState | null {
    this.#pending = sanitizeObservation(observation);
    return this.#dequeue(now);
  }

  acknowledge(state: PlaybackState, now = new Date()): PlaybackState | null {
    if (state.revision < this.#authoritative.revision) return null;
    this.#authoritative = { ...state };
    if (this.#inFlight && state.revision >= this.#inFlight.revision) this.#inFlight = null;
    return this.#dequeue(now);
  }

  reconcile(state: PlaybackState, now = new Date()): PlaybackState | null {
    this.#authoritative = { ...state };
    this.#inFlight = null;
    return this.#dequeue(now);
  }

  get revision(): number {
    return this.#authoritative.revision;
  }

  #dequeue(now: Date): PlaybackState | null {
    if (this.#inFlight || !this.#pending) return null;
    const pending = this.#pending;
    this.#pending = null;
    this.#inFlight = {
      revision: this.#authoritative.revision + 1,
      status: pending.status,
      sourceKind: pending.sourceKind,
      positionMs: pending.positionMs,
      durationMs: pending.durationMs,
      updatedAt: now.toISOString(),
    };
    return { ...this.#inFlight };
  }
}

function sanitizeObservation(observation: PlaybackObservation): PlaybackObservation {
  return {
    status: observation.status,
    sourceKind: 'chrome-tab',
    positionMs: Math.max(0, Math.trunc(observation.positionMs)),
    durationMs:
      observation.durationMs === null ? null : Math.max(1, Math.trunc(observation.durationMs)),
  };
}
