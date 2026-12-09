import type { VoiceState } from '@watch-together/protocol';
import type { VoicePhase, VoiceStatusMessage } from '../types.js';

export interface VoiceSessionDependencies {
  hostSender: RTCRtpSender;
  getUserMedia: typeof navigator.mediaDevices.getUserMedia;
  createAudioContext: () => AudioContext;
  onLocalState: (state: VoiceState) => void;
  onStatus: (status: VoiceStatusMessage) => void;
}

interface RemoteGraph {
  context: AudioContext;
  source: MediaStreamAudioSourceNode;
  gain: GainNode;
}

const VOICE_OFF: VoiceState = { enabled: false, muted: false };
const MICROPHONE_UNAVAILABLE = 'Microphone became unavailable';
const MICROPHONE_DENIED = 'Microphone permission denied';

export class VoiceSession {
  private phase: VoicePhase = 'off';
  private localStream: MediaStream | null = null;
  private localTrack: MediaStreamTrack | null = null;
  private localTrackEnded: (() => void) | null = null;
  private remoteGraph: RemoteGraph | null = null;
  private remoteEnabled = false;
  private remoteMuted = false;
  private remoteVolume = 1;
  private disposed = false;
  private readonly stoppedTracks = new WeakSet<MediaStreamTrack>();
  private generation = 0;
  private enablePromise: Promise<void> | null = null;
  private readonly activeEnableOperations = new Set<Promise<void>>();
  private readonly activeTrackEndOperations = new Set<Promise<void>>();
  private cancellationClearPromise: Promise<void> | null = null;
  private disposePromise: Promise<void> | null = null;
  private readonly remoteClosePromises = new Set<Promise<void>>();
  private senderQueue: Promise<void> = Promise.resolve();

  constructor(private readonly dependencies: VoiceSessionDependencies) {}

  get localPhase(): VoicePhase {
    return this.phase;
  }

  attachRemoteTrack(_track: MediaStreamTrack, stream: MediaStream): void {
    if (this.disposed) return;
    this.clearRemoteGraph();

    const context = this.dependencies.createAudioContext();
    const source = context.createMediaStreamSource(stream);
    const gain = context.createGain();
    source.connect(gain);
    gain.connect(context.destination);
    this.remoteGraph = { context, source, gain };
    this.updateEffectiveRemoteGain();
  }

  applyRemoteState(state: VoiceState): void {
    if (this.disposed) return;
    this.remoteEnabled = state.enabled;
    this.remoteMuted = state.enabled && state.muted;
    this.updateEffectiveRemoteGain();
    this.publishStatus();
  }

  enableHostMicrophone(): Promise<void> {
    if (this.disposed || this.phase === 'live' || this.phase === 'muted') {
      return Promise.resolve();
    }
    if (this.enablePromise) return this.enablePromise;

    const generation = ++this.generation;
    this.phase = 'requesting';
    this.publishStatus();

    const operation = this.acquireAndAttachMicrophone(generation);
    this.enablePromise = operation;
    this.activeEnableOperations.add(operation);
    const finishEnable = () => {
      if (this.enablePromise === operation) this.enablePromise = null;
      this.activeEnableOperations.delete(operation);
    };
    void operation.then(finishEnable, finishEnable);
    return operation;
  }

  async setHostMuted(muted: boolean): Promise<void> {
    if (this.disposed || !this.localTrack || (this.phase !== 'live' && this.phase !== 'muted')) {
      return;
    }
    if (this.phase === (muted ? 'muted' : 'live')) return;

    this.localTrack.enabled = !muted;
    this.phase = muted ? 'muted' : 'live';
    this.publishLocalState({ enabled: true, muted });
    this.publishStatus();
  }

  async disableHostMicrophone(): Promise<void> {
    if (this.disposed) return;

    ++this.generation;
    this.enablePromise = null;
    const stream = this.detachLocalStream();
    const wasInactive = this.phase === 'off' && stream === null;
    this.phase = 'off';
    const senderClear = wasInactive ? null : this.beginSenderClear();

    if (senderClear) {
      await senderClear;
      this.stopStream(stream);
      this.publishLocalState(VOICE_OFF);
      this.publishStatus();
    }
  }

  setRemoteVolume(volume: number): void {
    if (this.disposed) return;
    this.remoteVolume = Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : 1;
    this.updateEffectiveRemoteGain();
    this.publishStatus();
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;

    this.disposed = true;
    ++this.generation;
    const stream = this.detachLocalStream();
    const pendingEnables = [...this.activeEnableOperations];
    const pendingTrackEnds = [...this.activeTrackEndOperations];
    this.phase = 'off';
    const senderClear = this.beginSenderClear();
    this.disposePromise = this.finishDispose(stream, pendingEnables, pendingTrackEnds, senderClear);
    return this.disposePromise;
  }

  private async acquireAndAttachMicrophone(generation: number): Promise<void> {
    let stream: MediaStream;
    try {
      stream = await this.dependencies.getUserMedia({
        video: false,
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (error) {
      if (!this.isCurrent(generation)) return;
      this.phase = this.isPermissionDenied(error) ? 'denied' : 'unavailable';
      this.publishLocalState(VOICE_OFF);
      this.publishStatus(this.phase === 'denied' ? MICROPHONE_DENIED : MICROPHONE_UNAVAILABLE);
      return;
    }

    if (!this.isCurrent(generation)) {
      await this.awaitCancellationClear();
      this.stopStream(stream);
      return;
    }

    const track = stream.getAudioTracks()[0];
    for (const candidate of stream.getTracks()) {
      if (candidate !== track) this.stopTrack(candidate);
    }
    if (!track) {
      this.stopStream(stream);
      this.phase = 'unavailable';
      this.publishLocalState(VOICE_OFF);
      this.publishStatus(MICROPHONE_UNAVAILABLE);
      return;
    }

    let endedDuringAttach = track.readyState === 'ended';
    const ended = () => {
      if (this.localTrack !== track) endedDuringAttach = true;
      const operation = this.handleLocalTrackEnded(track);
      this.activeTrackEndOperations.add(operation);
      const finishTrackEnd = () => this.activeTrackEndOperations.delete(operation);
      void operation.then(finishTrackEnd, finishTrackEnd);
    };
    track.addEventListener('ended', ended);

    const attached = await this.queueSenderMutation(async () => {
      if (!this.isCurrent(generation)) return false;
      try {
        await this.dependencies.hostSender.replaceTrack(track);
        return true;
      } catch {
        try {
          await this.dependencies.hostSender.replaceTrack(null);
        } catch {
          // The local stream is still stopped below, leaving voice wire state safely off.
        }
        return false;
      }
    });

    if (!attached || !this.isCurrent(generation)) {
      track.removeEventListener('ended', ended);
      await this.awaitCancellationClear();
      this.stopStream(stream);
      if (this.isCurrent(generation)) {
        this.phase = 'unavailable';
        this.publishLocalState(VOICE_OFF);
        this.publishStatus(MICROPHONE_UNAVAILABLE);
      }
      return;
    }

    if (endedDuringAttach || track.readyState === 'ended') {
      track.removeEventListener('ended', ended);
      await this.beginSenderClear();
      this.stopStream(stream);
      if (this.isCurrent(generation)) {
        this.phase = 'unavailable';
        this.publishLocalState(VOICE_OFF);
        this.publishStatus(MICROPHONE_UNAVAILABLE);
      }
      return;
    }

    this.localStream = stream;
    this.localTrack = track;
    this.localTrackEnded = ended;
    this.phase = 'live';
    this.publishLocalState({ enabled: true, muted: false });
    this.publishStatus();
  }

  private async handleLocalTrackEnded(track: MediaStreamTrack): Promise<void> {
    if (this.disposed || this.localTrack !== track) return;

    const generation = ++this.generation;
    const stream = this.detachLocalStream();
    this.phase = 'unavailable';
    await this.beginSenderClear();
    this.stopStream(stream);
    if (this.isCurrent(generation)) {
      this.publishLocalState(VOICE_OFF);
      this.publishStatus(MICROPHONE_UNAVAILABLE);
    }
  }

  private detachLocalStream(): MediaStream | null {
    const stream = this.localStream;
    if (this.localTrack && this.localTrackEnded) {
      this.localTrack.removeEventListener('ended', this.localTrackEnded);
    }
    this.localStream = null;
    this.localTrack = null;
    this.localTrackEnded = null;
    return stream;
  }

  private stopStream(stream: MediaStream | null): void {
    for (const track of stream?.getTracks() ?? []) this.stopTrack(track);
  }

  private stopTrack(track: MediaStreamTrack): void {
    if (this.stoppedTracks.has(track)) return;
    this.stoppedTracks.add(track);
    track.stop();
  }

  private beginSenderClear(): Promise<void> {
    const senderClear = this.replaceSenderTrack(null);
    this.cancellationClearPromise = senderClear;
    return senderClear;
  }

  private awaitCancellationClear(): Promise<void> {
    return this.cancellationClearPromise ?? Promise.resolve();
  }

  private replaceSenderTrack(track: MediaStreamTrack | null): Promise<void> {
    return this.queueSenderMutation(async () => {
      try {
        await this.dependencies.hostSender.replaceTrack(track);
      } catch {
        // Cleanup must continue even when the peer connection is already closed.
      }
    });
  }

  private queueSenderMutation<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.senderQueue.then(operation, operation);
    this.senderQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async finishDispose(
    stream: MediaStream | null,
    pendingEnables: Promise<void>[],
    pendingTrackEnds: Promise<void>[],
    senderClear: Promise<void>,
  ): Promise<void> {
    await senderClear;
    await Promise.all(pendingEnables);
    await Promise.all(pendingTrackEnds);
    this.stopStream(stream);
    this.clearRemoteGraph();
    await Promise.all(this.remoteClosePromises);
    this.publishLocalState(VOICE_OFF);
    this.publishStatus();
  }

  private clearRemoteGraph(): void {
    const graph = this.remoteGraph;
    this.remoteGraph = null;
    if (!graph) return;
    try {
      graph.source.disconnect();
    } catch {
      // A partially connected graph is safe to discard.
    }
    try {
      graph.gain.disconnect();
    } catch {
      // A partially connected graph is safe to discard.
    }
    const closePromise = Promise.resolve()
      .then(() => graph.context.close())
      .catch(() => undefined);
    this.remoteClosePromises.add(closePromise);
    void closePromise.then(() => this.remoteClosePromises.delete(closePromise));
  }

  private updateEffectiveRemoteGain(): void {
    if (!this.remoteGraph) return;
    this.remoteGraph.gain.gain.value =
      this.remoteEnabled && !this.remoteMuted ? this.remoteVolume : 0;
  }

  private isCurrent(generation: number): boolean {
    return !this.disposed && this.generation === generation;
  }

  private isPermissionDenied(error: unknown): boolean {
    if (typeof error !== 'object' || error === null || !('name' in error)) return false;
    const name = (error as { name?: unknown }).name;
    return name === 'NotAllowedError' || name === 'SecurityError';
  }

  private publishLocalState(state: VoiceState): void {
    this.dependencies.onLocalState(state);
  }

  private publishStatus(error?: string): void {
    this.dependencies.onStatus({
      type: 'VOICE_STATUS',
      localPhase: this.phase,
      remoteEnabled: this.remoteEnabled,
      remoteMuted: this.remoteMuted,
      remoteVolume: this.remoteVolume,
      ...(error === undefined ? {} : { error }),
    });
  }
}
