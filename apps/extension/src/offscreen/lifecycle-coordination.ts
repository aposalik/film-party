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

export async function applyRemoteAnswerAndIce(
  peer: {
    setRemoteDescription(description: RTCSessionDescriptionInit): Promise<unknown>;
    addIceCandidate(candidate: RTCIceCandidateInit): Promise<unknown>;
  },
  answer: RTCSessionDescriptionInit,
  queuedIce: RTCIceCandidateInit[],
  isCurrent: () => boolean,
  markComplete: () => void,
): Promise<boolean> {
  if (!isCurrent()) return false;
  await peer.setRemoteDescription(answer);
  if (!isCurrent()) return false;
  for (const candidate of queuedIce) {
    await peer.addIceCandidate(candidate);
    if (!isCurrent()) return false;
  }
  markComplete();
  return true;
}

export async function recoverPeerUnavailable(
  isCurrent: () => boolean,
  signalingState: RTCSignalingState,
  clearNegotiating: () => void,
  replacePeer: () => Promise<boolean>,
  scheduleRetry: () => void,
): Promise<boolean> {
  if (!isCurrent()) return false;
  clearNegotiating();
  if (signalingState === 'have-local-offer') {
    if (!(await replacePeer())) return false;
  }
  scheduleRetry();
  return true;
}

export interface PartialSessionResources {
  stream?: MediaStream;
  audioContext?: AudioContext | null;
  peer?: RTCPeerConnection;
  voiceSession?: { dispose(): Promise<void> };
  socket?: WebSocket;
}

export function cleanupPartialSessionResources(
  resources: PartialSessionResources,
  scheduler: TimeoutScheduler = DEFAULT_TIMEOUT_SCHEDULER,
): Promise<void> {
  return shutdownSessionResources(
    {
      disposeVoice: () => resources.voiceSession?.dispose() ?? Promise.resolve(),
      stopMovieTracks: () => {
        for (const track of resources.stream?.getTracks() ?? []) track.stop();
      },
      closeSocket: () => {
        if (resources.socket?.readyState === 0 || resources.socket?.readyState === 1) {
          resources.socket.close(1000, 'Startup failed');
        }
      },
      closePeer: () => resources.peer?.close(),
      closeAudio: () => resources.audioContext?.close() ?? Promise.resolve(),
    },
    scheduler,
  );
}

export async function monitorCapturedAudio(
  stream: MediaStream,
  createContext: () => AudioContext,
  reportFailure: () => void,
): Promise<AudioContext | null> {
  if (stream.getAudioTracks().length === 0) return null;
  const context = createContext();
  try {
    context.createMediaStreamSource(stream).connect(context.destination);
    await context.resume();
    return context;
  } catch (error) {
    await context.close().catch(() => undefined);
    reportFailure();
    throw error;
  }
}

export async function handleUnexpectedSocketClose(
  isCurrent: () => boolean,
  stopped: boolean,
  notifyDisconnected: () => void,
  notifyCaptureEnded: () => void,
  stop: () => Promise<void>,
): Promise<boolean> {
  if (stopped || !isCurrent()) return false;
  notifyDisconnected();
  notifyCaptureEnded();
  await stop();
  return true;
}

export function resetVoiceAfterPeerReplacement(
  target: { localVoiceState: VoiceState },
  publish: (status: VoiceStatusMessage) => void,
): void {
  target.localVoiceState = { enabled: false, muted: false };
  publish({ ...OFF_VOICE_STATUS });
}
