import type { PlaybackCommand, PlaybackState } from '@watch-together/protocol';

export const INITIAL_PLAYBACK_STATE: PlaybackState = {
  revision: 0,
  status: 'idle',
  sourceKind: null,
  positionMs: 0,
  durationMs: null,
  updatedAt: new Date(0).toISOString(),
};

export function applyCommand(
  state: PlaybackState,
  command: PlaybackCommand,
  now: Date,
): PlaybackState {
  const next: PlaybackState = {
    ...state,
    revision: state.revision + 1,
    updatedAt: now.toISOString(),
  };
  switch (command.action) {
    case 'play':
      return { ...next, status: 'playing' };
    case 'pause':
      return { ...next, status: 'paused' };
    case 'seek':
      return { ...next, status: 'seeking', positionMs: command.targetPositionMs };
  }
}

export function withPlaybackDefaults(
  state: PlaybackState,
  durationMs = 7_200_000,
): PlaybackState {
  return {
    ...state,
    sourceKind: state.sourceKind ?? 'chrome-tab',
    durationMs: state.durationMs ?? durationMs,
  };
}

interface PendingPlaybackState {
  command: PlaybackCommand;
  state: PlaybackState;
}

/** Serializes host-authoritative state updates so only one revision is in flight. */
export class PlaybackAutoApplyQueue {
  private confirmed: PlaybackState;
  private readonly queued: PlaybackCommand[] = [];
  private inFlight: PendingPlaybackState | null = null;

  constructor(initialState: PlaybackState) {
    this.confirmed = { ...initialState };
  }

  enqueue(command: PlaybackCommand, now = new Date()): PlaybackState | null {
    this.queued.push(command);
    return this.advance(now);
  }

  acknowledge(state: PlaybackState, now = new Date()): PlaybackState | null {
    this.confirmed = { ...state };
    if (this.inFlight && state.revision >= this.inFlight.state.revision) {
      this.inFlight = null;
    }
    return this.advance(now);
  }

  reconcile(state: PlaybackState, now = new Date()): PlaybackState | null {
    this.confirmed = { ...state };
    if (this.inFlight) this.queued.unshift(this.inFlight.command);
    this.inFlight = null;
    return this.advance(now);
  }

  clear(state: PlaybackState): void {
    this.confirmed = { ...state };
    this.queued.length = 0;
    this.inFlight = null;
  }

  private advance(now: Date): PlaybackState | null {
    if (this.inFlight) return null;
    const command = this.queued.shift();
    if (!command) return null;
    const state = withPlaybackDefaults(applyCommand(this.confirmed, command, now));
    this.inFlight = { command, state };
    return state;
  }
}
