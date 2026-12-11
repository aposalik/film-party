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

interface RemoteAttachment {
  generation: number;
  track: MediaStreamTrack;
  ended: () => void;
  graph: RemoteGraph | null;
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
  private remoteAttachment: RemoteAttachment | null = null;
  private remoteEnabled = false;
  private remoteMuted = false;
  private remoteSignaledEnabled = false;
  private remoteSignaledMuted = false;
  private remoteGeneration = 0;
  private remoteVolume = 1;
  private disposed = false;
  private readonly stoppedTracks = new WeakSet<MediaStreamTrack>();
  private readonly pendingLocalStreams = new Set<MediaStream>();
  private generation = 0;
  private enablePromise: Promise<void> | null = null;
  private readonly activeEnableOperations = new Set<Promise<void>>();
  private readonly activeTrackEndOperations = new Set<Promise<void>>();
  private disposePromise: Promise<void> | null = null;
  private readonly remoteClosePromises = new Set<Promise<void>>();
  private readonly closedRemoteGraphs = new WeakSet<RemoteGraph>();
  private senderQueue: Promise<void> = Promise.resolve();

  constructor(private readonly dependencies: VoiceSessionDependencies) {}

  get localPhase(): VoicePhase {
    return this.phase;
  }

  async attachRemoteTrack(track: MediaStreamTrack, stream: MediaStream): Promise<void> {
    if (this.disposed) return;

    const generation = ++this.remoteGeneration;
    this.clearRemoteAttachment();
    this.syncRemoteState();
    this.publishStatus();

    const ended = () => this.handleRemoteTrackEnded(track, generation);
    const attachment: RemoteAttachment = { generation, track, ended, graph: null };
    this.remoteAttachment = attachment;
    track.addEventListener('ended', ended);

    let graph: RemoteGraph | null = null;
    try {
      const context = this.dependencies.createAudioContext();
      const source = context.createMediaStreamSource(stream);
      const gain = context.createGain();
      gain.gain.value = 0;
      graph = { context, source, gain };
      attachment.graph = graph;
      source.connect(gain);
      gain.connect(context.destination);

      if (context.state === 'suspended') await context.resume();
      if (!this.isCurrentRemoteAttachment(attachment)) {
        this.closeRemoteGraph(graph);
        return;
      }

      this.remoteGraph = graph;
      this.syncRemoteState();
      this.updateEffectiveRemoteGain();
      this.publishStatus();
    } catch (error) {
      if (this.isCurrentRemoteAttachment(attachment)) {
        this.clearRemoteAttachment();
        this.remoteSignaledEnabled = false;
        this.remoteSignaledMuted = false;
        this.syncRemoteState();
        this.publishStatus();
      } else if (graph) {
        this.closeRemoteGraph(graph);
      }
      throw error;
    }
  }

  applyRemoteState(state: VoiceState): void {
    if (this.disposed) return;
    this.remoteSignaledEnabled = state.enabled;
    this.remoteSignaledMuted = state.enabled && state.muted;
    this.syncRemoteState();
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
    this.stopStream(stream);
    this.stopPendingStreams();
    const senderClear = wasInactive ? null : this.beginSenderClear();

    if (senderClear) {
      await senderClear;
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
    ++this.remoteGeneration;
    const remoteGraph = this.detachRemoteAttachment();
    this.remoteSignaledEnabled = false;
    this.remoteSignaledMuted = false;
    this.syncRemoteState();
    const stream = this.detachLocalStream();
    this.stopStream(stream);
    this.stopPendingStreams();
    const pendingEnables = [...this.activeEnableOperations];
    const pendingTrackEnds = [...this.activeTrackEndOperations];
    this.phase = 'off';
    const senderClear = this.beginSenderClear();
    this.disposePromise = this.finishDispose(
      remoteGraph,
      pendingEnables,
      pendingTrackEnds,
      senderClear,
    );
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

    this.pendingLocalStreams.add(stream);
    if (!this.isCurrent(generation)) {
      this.stopStream(stream);
      this.pendingLocalStreams.delete(stream);
      return;
    }

    const track = stream.getAudioTracks()[0];
    for (const candidate of stream.getTracks()) {
      if (candidate !== track) this.stopTrack(candidate);
    }
    if (!track) {
      this.stopStream(stream);
      this.pendingLocalStreams.delete(stream);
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
      this.stopStream(stream);
      this.pendingLocalStreams.delete(stream);
      if (this.isCurrent(generation)) {
        this.phase = 'unavailable';
        this.publishLocalState(VOICE_OFF);
        this.publishStatus(MICROPHONE_UNAVAILABLE);
      }
      return;
    }

    if (endedDuringAttach || track.readyState === 'ended') {
      track.removeEventListener('ended', ended);
      this.stopStream(stream);
      this.pendingLocalStreams.delete(stream);
      await this.beginSenderClear();
      if (this.isCurrent(generation)) {
        this.phase = 'unavailable';
        this.publishLocalState(VOICE_OFF);
        this.publishStatus(MICROPHONE_UNAVAILABLE);
      }
      return;
    }

    this.localStream = stream;
    this.pendingLocalStreams.delete(stream);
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
    this.stopStream(stream);
    await this.beginSenderClear();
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

  private stopPendingStreams(): void {
    for (const stream of this.pendingLocalStreams) this.stopStream(stream);
    this.pendingLocalStreams.clear();
  }

  private stopTrack(track: MediaStreamTrack): void {
    if (this.stoppedTracks.has(track)) return;
    this.stoppedTracks.add(track);
    track.stop();
  }

  private beginSenderClear(): Promise<void> {
    return this.replaceSenderTrack(null);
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
    remoteGraph: RemoteGraph | null,
    pendingEnables: Promise<void>[],
    pendingTrackEnds: Promise<void>[],
    senderClear: Promise<void>,
  ): Promise<void> {
    await senderClear;
    await Promise.all(pendingEnables);
    await Promise.all(pendingTrackEnds);
    if (remoteGraph) this.closeRemoteGraph(remoteGraph);
    await Promise.all(this.remoteClosePromises);
    this.publishLocalState(VOICE_OFF);
    this.publishStatus();
  }

  private handleRemoteTrackEnded(track: MediaStreamTrack, generation: number): void {
    const attachment = this.remoteAttachment;
    if (
      this.disposed ||
      !attachment ||
      attachment.track !== track ||
      attachment.generation !== generation
    ) {
      return;
    }

    ++this.remoteGeneration;
    this.clearRemoteAttachment();
    this.remoteSignaledEnabled = false;
    this.remoteSignaledMuted = false;
    this.syncRemoteState();
    this.publishStatus();
  }

  private isCurrentRemoteAttachment(attachment: RemoteAttachment): boolean {
    return (
      !this.disposed &&
      this.remoteAttachment === attachment &&
      this.remoteGeneration === attachment.generation
    );
  }

  private clearRemoteAttachment(): void {
    const graph = this.detachRemoteAttachment();
    if (graph) this.closeRemoteGraph(graph);
  }

  private detachRemoteAttachment(): RemoteGraph | null {
    const attachment = this.remoteAttachment;
    this.remoteAttachment = null;
    this.remoteGraph = null;
    if (!attachment) return null;
    attachment.track.removeEventListener('ended', attachment.ended);
    return attachment.graph;
  }

  private closeRemoteGraph(graph: RemoteGraph): void {
    if (this.closedRemoteGraphs.has(graph)) return;
    this.closedRemoteGraphs.add(graph);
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

  private syncRemoteState(): void {
    this.remoteEnabled = this.remoteGraph !== null && this.remoteSignaledEnabled;
    this.remoteMuted = this.remoteEnabled && this.remoteSignaledMuted;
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
