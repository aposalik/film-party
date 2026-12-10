import type { VoiceState } from '@watch-together/protocol';
import type { VoiceStatusMessage } from '../types.js';

export const VOICE_CLEANUP_TIMEOUT_MS = 750;

export const OFF_VOICE_STATUS: VoiceStatusMessage = {
  type: 'VOICE_STATUS',
  localPhase: 'off',
  remoteEnabled: false,
  remoteMuted: false,
  remoteVolume: 1,
};

export interface TimeoutScheduler {
  set(callback: () => void, delayMs: number): unknown;
  clear(handle: unknown): void;
}

export function clearRetryTimer(
  target: { retryTimer: number | null },
  clear: (handle: number) => void,
): void {
  if (target.retryTimer === null) return;
  clear(target.retryTimer);
  target.retryTimer = null;
}

export function schedulePeerRetry<Identity>(
  identity: Identity,
  isCurrent: (identity: Identity) => boolean,
  schedule: (callback: () => void, delayMs: number) => unknown,
  delayMs: number,
  retry: () => void,
): unknown {
  return schedule(() => {
    if (isCurrent(identity)) retry();
  }, delayMs);
}

const DEFAULT_TIMEOUT_SCHEDULER: TimeoutScheduler = {
  set: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clear: (handle) => globalThis.clearTimeout(handle as number),
};

export class OrderedCurrentWork<Identity> {
  private tail: Promise<void> = Promise.resolve();

  constructor(private readonly isCurrentIdentity: (identity: Identity) => boolean) {}

  enqueue(
    identity: Identity,
    work: (isCurrent: () => boolean) => Promise<void>,
    requireCurrent = true,
  ): Promise<boolean> {
    const isCurrent = () => this.isCurrentIdentity(identity);
    const result = this.tail.then(async () => {
      if (requireCurrent && !isCurrent()) return false;
      await work(isCurrent);
      return isCurrent();
    });
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

export async function settleWithin(
  cleanup: Promise<void>,
  timeoutMs: number,
  scheduler: TimeoutScheduler = DEFAULT_TIMEOUT_SCHEDULER,
): Promise<boolean> {
  let timeoutHandle: unknown;
  const settled = cleanup.then(
    () => true,
    () => false,
  );
  const timedOut = new Promise<false>((resolve) => {
    timeoutHandle = scheduler.set(() => resolve(false), timeoutMs);
  });
  const completed = await Promise.race([settled, timedOut]);
  scheduler.clear(timeoutHandle);
  return completed;
}

export interface SessionShutdownResources {
  disposeVoice(): Promise<void>;
  stopMovieTracks(): void;
  closeSocket(): void;
  closePeer(): void;
  closeAudio(): Promise<void>;
}

function beginCleanup(action: () => Promise<void>): Promise<void> {
  try {
    return Promise.resolve(action());
  } catch {
    return Promise.resolve();
  }
}

function runCleanup(action: () => void): void {
  try {
    action();
  } catch {
    // Continue shutting down the remaining independently owned resources.
  }
}

export async function shutdownSessionResources(
  resources: SessionShutdownResources,
  scheduler: TimeoutScheduler = DEFAULT_TIMEOUT_SCHEDULER,
): Promise<void> {
  const voiceCleanup = beginCleanup(() => resources.disposeVoice());
  runCleanup(() => resources.stopMovieTracks());
  runCleanup(() => resources.closeSocket());
  runCleanup(() => resources.closePeer());
  const audioCleanup = beginCleanup(() => resources.closeAudio()).catch(() => undefined);

  await Promise.all([
    settleWithin(voiceCleanup, VOICE_CLEANUP_TIMEOUT_MS, scheduler),
    settleWithin(audioCleanup, VOICE_CLEANUP_TIMEOUT_MS, scheduler),
  ]);
}

export async function applyRemoteAnswerWithRecovery(
  applyAnswer: () => Promise<void>,
  isCurrent: () => boolean,
  recovery: {
    clearNegotiating(): void;
    replacePeer(): Promise<boolean>;
    scheduleRetry(): void;
    notifyFailure(): void;
  },
): Promise<boolean> {
  try {
    await applyAnswer();
    return true;
  } catch {
    if (!isCurrent()) return false;
    recovery.clearNegotiating();
    recovery.notifyFailure();
    const replaced = await recovery.replacePeer();
    if (replaced) recovery.scheduleRetry();
    return replaced;
  }
}

export function resetVoiceAfterPeerReplacement(
  target: { localVoiceState: VoiceState },
  publish: (status: VoiceStatusMessage) => void,
): void {
  target.localVoiceState = { enabled: false, muted: false };
  publish({ ...OFF_VOICE_STATUS });
}
