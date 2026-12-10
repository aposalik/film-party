import { describe, expect, it, vi } from 'vitest';
import { VoiceSession, type VoiceSessionDependencies } from '../src/offscreen/voice-session.js';
import type { VoiceStatusMessage } from '../src/types.js';

class FakeTrack {
  readonly kind: 'audio' | 'video';
  enabled = true;
  readyState: MediaStreamTrackState = 'live';
  readonly stop = vi.fn();
  private readonly listeners = new Map<string, Set<() => void>>();

  constructor(kind: 'audio' | 'video' = 'audio') {
    this.kind = kind;
  }

  addEventListener(type: string, listener: () => void): void {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  end(): void {
    this.readyState = 'ended';
    for (const listener of this.listeners.get('ended') ?? []) listener();
  }
}

class FakeStream {
  constructor(private readonly tracks: FakeTrack[]) {}

  getTracks(): FakeTrack[] {
    return this.tracks;
  }

  getAudioTracks(): FakeTrack[] {
    return this.tracks.filter((track) => track.kind === 'audio');
  }
}

function audioContextFake(options?: {
  close?: () => Promise<void>;
  resume?: () => Promise<void>;
  state?: AudioContextState;
}) {
  const source = { connect: vi.fn(), disconnect: vi.fn() };
  const gain = {
    gain: { value: 1 },
    connect: vi.fn(),
    disconnect: vi.fn(),
  };
  const context = {
    destination: {},
    state: options?.state ?? 'running',
    createMediaStreamSource: vi.fn(() => source),
    createGain: vi.fn(() => gain),
    resume: vi.fn(options?.resume ?? (async () => undefined)),
    close: vi.fn(options?.close ?? (async () => undefined)),
  };
  return { context, source, gain };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function setup(options?: {
  getUserMedia?: VoiceSessionDependencies['getUserMedia'];
  replaceTrack?: (track: MediaStreamTrack | null) => Promise<void>;
  closeContext?: () => Promise<void>;
  createAudioContext?: () => ReturnType<typeof audioContextFake>;
}) {
  const microphone = new FakeTrack('audio');
  const stream = new FakeStream([microphone]);
  const replaceTrack = vi.fn(options?.replaceTrack ?? (async () => undefined));
  const getUserMedia = vi.fn(
    options?.getUserMedia ?? (async () => stream as unknown as MediaStream),
  );
  const contexts: ReturnType<typeof audioContextFake>[] = [];
  const states: Array<{ enabled: boolean; muted: boolean }> = [];
  const statuses: VoiceStatusMessage[] = [];
  const voice = new VoiceSession({
    hostSender: { replaceTrack } as unknown as RTCRtpSender,
    getUserMedia,
    createAudioContext: () => {
      const fake =
        options?.createAudioContext?.() ??
        audioContextFake(options?.closeContext ? { close: options.closeContext } : undefined);
      contexts.push(fake);
      return fake.context as unknown as AudioContext;
    },
    onLocalState: (state) => states.push(state),
    onStatus: (status) => statuses.push(status),
  });
  return { voice, microphone, stream, replaceTrack, getUserMedia, contexts, states, statuses };
}

async function flush(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

describe('VoiceSession', () => {
  it('does not request microphone during construction', () => {
    const { voice, getUserMedia } = setup();

    expect(getUserMedia).not.toHaveBeenCalled();
    expect(voice.localPhase).toBe('off');
  });

  it('handles a microphone ending while sender attachment is pending', async () => {
    const attachment = deferred<void>();
    const microphone = new FakeTrack('audio');
    const microphoneTrack = microphone as unknown as MediaStreamTrack;
    const stream = new FakeStream([microphone]);
    const replaceTrack = vi.fn(async (track: MediaStreamTrack | null) => {
      if (track === microphoneTrack) await attachment.promise;
    });
    const getUserMedia = vi.fn(async () => stream as unknown as MediaStream);
    const { voice, states, statuses } = setup({ getUserMedia, replaceTrack });

    const enabling = voice.enableHostMicrophone();
    await flush();
    expect(replaceTrack).toHaveBeenCalledWith(microphone);

    microphone.end();
    attachment.resolve();
    await enabling;
    await flush();

    expect(replaceTrack).toHaveBeenLastCalledWith(null);
    expect(microphone.stop).toHaveBeenCalledOnce();
    expect(voice.localPhase).toBe('unavailable');
    expect(states).not.toContainEqual({ enabled: true, muted: false });
    expect(states.at(-1)).toEqual({ enabled: false, muted: false });
    expect(statuses.at(-1)).toMatchObject({
      localPhase: 'unavailable',
      error: 'Microphone became unavailable',
    });
  });

  it('suppresses stale unavailable publication after ended attachment is disabled', async () => {
    const attachment = deferred<void>();
    const senderClear = deferred<void>();
    const microphone = new FakeTrack('audio');
    const microphoneTrack = microphone as unknown as MediaStreamTrack;
    const stream = new FakeStream([microphone]);
    const replaceTrack = vi.fn(async (track: MediaStreamTrack | null) => {
      if (track === microphoneTrack) await attachment.promise;
      if (track === null) await senderClear.promise;
    });
    const getUserMedia = vi.fn(async () => stream as unknown as MediaStream);
    const { voice, states, statuses } = setup({ getUserMedia, replaceTrack });

    const enabling = voice.enableHostMicrophone();
    await flush();
    microphone.end();
    attachment.resolve();
    await flush();
    const disabling = voice.disableHostMicrophone();
    senderClear.resolve();
    await Promise.all([enabling, disabling]);

    expect(voice.localPhase).toBe('off');
    expect(states.at(-1)).toEqual({ enabled: false, muted: false });
    expect(statuses.at(-1)?.localPhase).toBe('off');
    expect(statuses.filter(({ localPhase }) => localPhase === 'unavailable')).toHaveLength(0);
  });

  it('enables with audio processing constraints and keeps only the first audio track', async () => {
    const firstAudio = new FakeTrack('audio');
    const secondAudio = new FakeTrack('audio');
    const video = new FakeTrack('video');
    const stream = new FakeStream([firstAudio, secondAudio, video]);
    const getUserMedia = vi.fn(async () => stream as unknown as MediaStream);
    const { voice, replaceTrack, states, statuses } = setup({ getUserMedia });

    await voice.enableHostMicrophone();

    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(getUserMedia).toHaveBeenCalledWith({
      video: false,
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    expect(secondAudio.stop).toHaveBeenCalledOnce();
    expect(video.stop).toHaveBeenCalledOnce();
    expect(firstAudio.stop).not.toHaveBeenCalled();
    expect(replaceTrack).toHaveBeenCalledWith(firstAudio);
    expect(states).toEqual([{ enabled: true, muted: false }]);
    expect(statuses.at(-1)).toMatchObject({ localPhase: 'live' });
    expect(statuses.at(-1)).not.toHaveProperty('error');
  });

  it('coalesces concurrent and repeated enable requests', async () => {
    const request = deferred<MediaStream>();
    const getUserMedia = vi.fn(() => request.promise);
    const { voice, stream, replaceTrack } = setup({ getUserMedia });

    const first = voice.enableHostMicrophone();
    const second = voice.enableHostMicrophone();
    expect(getUserMedia).toHaveBeenCalledOnce();

    request.resolve(stream as unknown as MediaStream);
    await Promise.all([first, second]);
    await voice.enableHostMicrophone();

    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(replaceTrack).toHaveBeenCalledOnce();
  });

  it('mutes and unmutes without stopping the microphone', async () => {
    const { voice, microphone, states, statuses } = setup();
    await voice.enableHostMicrophone();

    await voice.setHostMuted(true);
    expect(microphone.enabled).toBe(false);
    expect(microphone.stop).not.toHaveBeenCalled();
    expect(states.at(-1)).toEqual({ enabled: true, muted: true });
    expect(statuses.at(-1)?.localPhase).toBe('muted');

    await voice.setHostMuted(false);
    expect(microphone.enabled).toBe(true);
    expect(states.at(-1)).toEqual({ enabled: true, muted: false });
    expect(statuses.at(-1)?.localPhase).toBe('live');
  });

  it('stops every local track before waiting for sender detachment', async () => {
    const order: string[] = [];
    const audio = new FakeTrack('audio');
    const extra = new FakeTrack('video');
    audio.stop.mockImplementation(() => order.push('stop-audio'));
    extra.stop.mockImplementation(() => order.push('stop-extra'));
    const stream = new FakeStream([audio, extra]);
    const getUserMedia = vi.fn(async () => stream as unknown as MediaStream);
    const { voice, replaceTrack, states, statuses } = setup({
      getUserMedia,
      replaceTrack: async (track) => {
        if (track === null) order.push('replace-null');
      },
    });
    await voice.enableHostMicrophone();

    await voice.disableHostMicrophone();

    expect(replaceTrack).toHaveBeenLastCalledWith(null);
    expect(order).toEqual(['stop-extra', 'stop-audio', 'replace-null']);
    expect(states.at(-1)).toEqual({ enabled: false, muted: false });
    expect(statuses.at(-1)).toMatchObject({ localPhase: 'off' });
    expect(statuses.at(-1)).not.toHaveProperty('error');
  });

  it('maps permission denial to a generic denied status without exposing the error', async () => {
    const getUserMedia = vi.fn(async () => {
      throw new DOMException('secret device label and credential', 'NotAllowedError');
    });
    const { voice, states, statuses } = setup({ getUserMedia });

    await voice.enableHostMicrophone();

    expect(voice.localPhase).toBe('denied');
    expect(states.at(-1)).toEqual({ enabled: false, muted: false });
    expect(statuses.at(-1)).toEqual({
      type: 'VOICE_STATUS',
      localPhase: 'denied',
      remoteEnabled: false,
      remoteMuted: false,
      remoteVolume: 1,
      error: 'Microphone permission denied',
    });
    expect(JSON.stringify(statuses)).not.toContain('secret');
  });

  it('clears the sender and publishes unavailable when the local track ends', async () => {
    const { voice, microphone, replaceTrack, states, statuses } = setup();
    await voice.enableHostMicrophone();

    microphone.end();
    await flush();

    expect(replaceTrack).toHaveBeenLastCalledWith(null);
    expect(states.at(-1)).toEqual({ enabled: false, muted: false });
    expect(statuses.at(-1)).toMatchObject({
      localPhase: 'unavailable',
      error: 'Microphone became unavailable',
    });
  });

  it('suppresses stale unavailable publication when live ended cleanup is disposed', async () => {
    const senderClear = deferred<void>();
    const { voice, microphone, statuses } = setup({
      replaceTrack: async (track) => {
        if (track === null) await senderClear.promise;
      },
    });
    await voice.enableHostMicrophone();
    let disposeResolved = false;
    microphone.stop.mockImplementation(() => {
      expect(disposeResolved).toBe(false);
    });

    microphone.end();
    await flush();
    const disposing = voice.dispose();
    senderClear.resolve();
    await disposing;
    disposeResolved = true;

    expect(microphone.stop).toHaveBeenCalledOnce();
    expect(statuses.at(-1)?.localPhase).toBe('off');
    expect(statuses.filter(({ localPhase }) => localPhase === 'unavailable')).toHaveLength(0);
  });

  it('owns one remote source-gain-destination graph and safely replaces it', async () => {
    const { voice, contexts } = setup();
    const remoteTrack = new FakeTrack('audio');
    const firstStream = new FakeStream([remoteTrack]);
    const secondStream = new FakeStream([remoteTrack]);

    await voice.attachRemoteTrack(
      remoteTrack as unknown as MediaStreamTrack,
      firstStream as unknown as MediaStream,
    );
    const first = contexts[0]!;
    expect(first.context.createMediaStreamSource).toHaveBeenCalledWith(firstStream);
    expect(first.source.connect).toHaveBeenCalledWith(first.gain);
    expect(first.gain.connect).toHaveBeenCalledWith(first.context.destination);

    await voice.attachRemoteTrack(
      remoteTrack as unknown as MediaStreamTrack,
      secondStream as unknown as MediaStream,
    );
    await flush();

    expect(first.source.disconnect).toHaveBeenCalledOnce();
    expect(first.gain.disconnect).toHaveBeenCalledOnce();
    expect(first.context.close).toHaveBeenCalledOnce();
    expect(contexts).toHaveLength(2);
  });

  it('applies remote state while muted forces gain zero without losing chosen volume', async () => {
    const { voice, contexts, statuses } = setup();
    const track = new FakeTrack('audio');
    await voice.attachRemoteTrack(
      track as unknown as MediaStreamTrack,
      new FakeStream([track]) as unknown as MediaStream,
    );
    voice.setRemoteVolume(0.35);

    voice.applyRemoteState({ enabled: true, muted: true });
    expect(contexts[0]!.gain.gain.value).toBe(0);
    expect(statuses.at(-1)).toMatchObject({ remoteEnabled: true, remoteMuted: true, remoteVolume: 0.35 });

    voice.applyRemoteState({ enabled: true, muted: false });
    expect(contexts[0]!.gain.gain.value).toBe(0.35);
    expect(statuses.at(-1)?.remoteVolume).toBe(0.35);

    voice.applyRemoteState({ enabled: false, muted: false });
    expect(contexts[0]!.gain.gain.value).toBe(0);
  });

  it('clears remote controls and graph when the current remote track ends', async () => {
    const { voice, contexts, statuses } = setup();
    const remote = new FakeTrack('audio');
    await voice.attachRemoteTrack(
      remote as unknown as MediaStreamTrack,
      new FakeStream([remote]) as unknown as MediaStream,
    );
    voice.applyRemoteState({ enabled: true, muted: true });

    remote.end();
    await flush();

    expect(contexts[0]!.source.disconnect).toHaveBeenCalledOnce();
    expect(contexts[0]!.gain.disconnect).toHaveBeenCalledOnce();
    expect(contexts[0]!.context.close).toHaveBeenCalledOnce();
    expect(statuses.at(-1)).toMatchObject({ remoteEnabled: false, remoteMuted: false });
  });

  it('ignores an old remote track ending after replacement', async () => {
    const { voice, contexts, statuses } = setup();
    const oldTrack = new FakeTrack('audio');
    const currentTrack = new FakeTrack('audio');
    await voice.attachRemoteTrack(
      oldTrack as unknown as MediaStreamTrack,
      new FakeStream([oldTrack]) as unknown as MediaStream,
    );
    voice.applyRemoteState({ enabled: true, muted: false });
    await voice.attachRemoteTrack(
      currentTrack as unknown as MediaStreamTrack,
      new FakeStream([currentTrack]) as unknown as MediaStream,
    );
    const statusCount = statuses.length;

    oldTrack.end();
    await flush();

    expect(contexts[1]!.context.close).not.toHaveBeenCalled();
    expect(statuses).toHaveLength(statusCount);
    expect(statuses.at(-1)).toMatchObject({ remoteEnabled: true, remoteMuted: false });
  });

  it('removes the remote ended listener during dispose', async () => {
    const { voice, statuses } = setup();
    const remote = new FakeTrack('audio');
    await voice.attachRemoteTrack(
      remote as unknown as MediaStreamTrack,
      new FakeStream([remote]) as unknown as MediaStream,
    );
    voice.applyRemoteState({ enabled: true, muted: false });
    await voice.dispose();
    const statusCount = statuses.length;

    remote.end();
    await flush();

    expect(statuses).toHaveLength(statusCount);
    expect(statuses.at(-1)).toMatchObject({ remoteEnabled: false, remoteMuted: false });
  });

  it('resumes a suspended remote context before publishing live controls', async () => {
    const resume = deferred<void>();
    const { voice, contexts, statuses } = setup({
      createAudioContext: () =>
        audioContextFake({ state: 'suspended', resume: () => resume.promise }),
    });
    const remote = new FakeTrack('audio');
    voice.applyRemoteState({ enabled: true, muted: false });

    const attaching = voice.attachRemoteTrack(
      remote as unknown as MediaStreamTrack,
      new FakeStream([remote]) as unknown as MediaStream,
    );
    await flush();
    expect(contexts[0]!.gain.gain.value).toBe(0);
    expect(contexts[0]!.source.connect).toHaveBeenCalledWith(contexts[0]!.gain);
    expect(contexts[0]!.context.resume).toHaveBeenCalledOnce();
    expect(statuses.at(-1)).toMatchObject({ remoteEnabled: false, remoteMuted: false });

    resume.resolve();
    await attaching;

    expect(contexts[0]!.gain.gain.value).toBe(1);
    expect(statuses.at(-1)).toMatchObject({ remoteEnabled: true, remoteMuted: false });
  });

  it('sets remote gain to zero before connecting a running audio graph', async () => {
    const observedGainAtConnect: number[] = [];
    const fake = audioContextFake();
    fake.source.connect.mockImplementation(() => {
      observedGainAtConnect.push(fake.gain.gain.value);
    });
    const { voice } = setup({ createAudioContext: () => fake });
    const remote = new FakeTrack('audio');
    voice.applyRemoteState({ enabled: true, muted: false });

    await voice.attachRemoteTrack(
      remote as unknown as MediaStreamTrack,
      new FakeStream([remote]) as unknown as MediaStream,
    );

    expect(observedGainAtConnect).toEqual([0]);
    expect(fake.gain.gain.value).toBe(1);
  });

  it('clears a failed suspended context without publishing false live controls', async () => {
    const { voice, contexts, statuses } = setup({
      createAudioContext: () =>
        audioContextFake({
          state: 'suspended',
          resume: async () => {
            throw new Error('private audio device failure');
          },
        }),
    });
    const remote = new FakeTrack('audio');
    voice.applyRemoteState({ enabled: true, muted: true });

    await expect(
      voice.attachRemoteTrack(
        remote as unknown as MediaStreamTrack,
        new FakeStream([remote]) as unknown as MediaStream,
      ),
    ).rejects.toThrow('private audio device failure');
    await flush();

    expect(contexts[0]!.source.disconnect).toHaveBeenCalledOnce();
    expect(contexts[0]!.gain.disconnect).toHaveBeenCalledOnce();
    expect(contexts[0]!.context.close).toHaveBeenCalledOnce();
    expect(statuses.at(-1)).toMatchObject({ remoteEnabled: false, remoteMuted: false });
    expect(JSON.stringify(statuses)).not.toContain('private');
  });

  it('does not let a stale resume completion replace the current remote graph', async () => {
    const firstResume = deferred<void>();
    let contextIndex = 0;
    const { voice, contexts, statuses } = setup({
      createAudioContext: () => {
        contextIndex += 1;
        return contextIndex === 1
          ? audioContextFake({ state: 'suspended', resume: () => firstResume.promise })
          : audioContextFake({ state: 'running' });
      },
    });
    const oldTrack = new FakeTrack('audio');
    const currentTrack = new FakeTrack('audio');
    voice.applyRemoteState({ enabled: true, muted: false });

    const staleAttach = voice.attachRemoteTrack(
      oldTrack as unknown as MediaStreamTrack,
      new FakeStream([oldTrack]) as unknown as MediaStream,
    );
    await flush();
    await voice.attachRemoteTrack(
      currentTrack as unknown as MediaStreamTrack,
      new FakeStream([currentTrack]) as unknown as MediaStream,
    );
    firstResume.resolve();
    await staleAttach;

    expect(contexts[0]!.context.close).toHaveBeenCalledOnce();
    expect(contexts[1]!.context.close).not.toHaveBeenCalled();
    expect(statuses.at(-1)).toMatchObject({ remoteEnabled: true, remoteMuted: false });
  });

  it('closes a suspended context when disposed during resume', async () => {
    const resume = deferred<void>();
    const { voice, contexts, statuses } = setup({
      createAudioContext: () =>
        audioContextFake({ state: 'suspended', resume: () => resume.promise }),
    });
    const remote = new FakeTrack('audio');
    voice.applyRemoteState({ enabled: true, muted: false });
    const attaching = voice.attachRemoteTrack(
      remote as unknown as MediaStreamTrack,
      new FakeStream([remote]) as unknown as MediaStream,
    );
    await flush();

    await voice.dispose();
    expect(contexts[0]!.context.close).toHaveBeenCalledOnce();
    expect(statuses.at(-1)).toMatchObject({ remoteEnabled: false, remoteMuted: false });

    resume.resolve();
    await attaching;
    expect(contexts[0]!.context.close).toHaveBeenCalledOnce();
  });

  it('does not resume an already running remote context', async () => {
    const { voice, contexts } = setup();
    const remote = new FakeTrack('audio');

    await voice.attachRemoteTrack(
      remote as unknown as MediaStreamTrack,
      new FakeStream([remote]) as unknown as MediaStream,
    );

    expect(contexts[0]!.context.resume).not.toHaveBeenCalled();
  });

  it.each([
    [-1, 0],
    [0.4, 0.4],
    [2, 1],
    [Number.NaN, 1],
    [Number.POSITIVE_INFINITY, 1],
    [Number.NEGATIVE_INFINITY, 1],
  ])('normalizes remote volume %s to %s', (input, expected) => {
    const { voice, statuses } = setup();

    voice.setRemoteVolume(input);

    expect(statuses.at(-1)?.remoteVolume).toBe(expected);
  });

  it('dispose is idempotent and cleans local and remote resources', async () => {
    const { voice, microphone, replaceTrack, contexts, states, statuses } = setup();
    await voice.enableHostMicrophone();
    const remote = new FakeTrack('audio');
    await voice.attachRemoteTrack(
      remote as unknown as MediaStreamTrack,
      new FakeStream([remote]) as unknown as MediaStream,
    );

    await voice.dispose();
    await voice.dispose();

    expect(replaceTrack.mock.calls.filter(([track]) => track === null)).toHaveLength(1);
    expect(microphone.stop).toHaveBeenCalledOnce();
    expect(contexts[0]!.source.disconnect).toHaveBeenCalledOnce();
    expect(contexts[0]!.gain.disconnect).toHaveBeenCalledOnce();
    expect(contexts[0]!.context.close).toHaveBeenCalledOnce();
    expect(states.at(-1)).toEqual({ enabled: false, muted: false });
    expect(statuses.at(-1)?.localPhase).toBe('off');
  });

  it('stops a late microphone stream after disable and never publishes live', async () => {
    const request = deferred<MediaStream>();
    const getUserMedia = vi.fn(() => request.promise);
    const { voice, microphone, stream, states, statuses } = setup({ getUserMedia });

    const enabling = voice.enableHostMicrophone();
    await voice.disableHostMicrophone();
    request.resolve(stream as unknown as MediaStream);
    await enabling;

    expect(microphone.stop).toHaveBeenCalledOnce();
    expect(states).not.toContainEqual({ enabled: true, muted: false });
    expect(statuses.at(-1)?.localPhase).toBe('off');
  });

  it('stops an active microphone immediately when sender clear never resolves', async () => {
    const senderClear = deferred<void>();
    const { voice, microphone } = setup({
      replaceTrack: async (track) => {
        if (track === null) await senderClear.promise;
      },
    });
    await voice.enableHostMicrophone();

    const disabling = voice.disableHostMicrophone();
    await flush();

    expect(microphone.stop).toHaveBeenCalledOnce();
    senderClear.resolve();
    await disabling;
  });

  it('stops a late microphone immediately despite a pending cancelled sender clear', async () => {
    const request = deferred<MediaStream>();
    const senderClear = deferred<void>();
    const getUserMedia = vi.fn(() => request.promise);
    const { voice, microphone, stream } = setup({
      getUserMedia,
      replaceTrack: async (track) => {
        if (track === null) await senderClear.promise;
      },
    });

    const enabling = voice.enableHostMicrophone();
    void voice.disableHostMicrophone();
    request.resolve(stream as unknown as MediaStream);
    await flush();

    expect(microphone.stop).toHaveBeenCalledOnce();
    senderClear.resolve();
    await enabling;
  });

  it('stops an active microphone immediately when dispose sender clear never resolves', async () => {
    const senderClear = deferred<void>();
    const { voice, microphone } = setup({
      replaceTrack: async (track) => {
        if (track === null) await senderClear.promise;
      },
    });
    await voice.enableHostMicrophone();

    const disposing = voice.dispose();
    await flush();

    expect(microphone.stop).toHaveBeenCalledOnce();
    senderClear.resolve();
    await disposing;
  });

  it('keeps a re-enabled sender attached after stale attachment cleanup', async () => {
    const attachment = deferred<void>();
    const senderClear = deferred<void>();
    const firstTrack = new FakeTrack('audio');
    const secondTrack = new FakeTrack('audio');
    const firstStream = new FakeStream([firstTrack]);
    const secondStream = new FakeStream([secondTrack]);
    const firstMediaTrack = firstTrack as unknown as MediaStreamTrack;
    const secondMediaTrack = secondTrack as unknown as MediaStreamTrack;
    const getUserMedia = vi
      .fn()
      .mockResolvedValueOnce(firstStream as unknown as MediaStream)
      .mockResolvedValueOnce(secondStream as unknown as MediaStream);
    const replaceTrack = vi.fn(async (track: MediaStreamTrack | null) => {
      if (track === firstMediaTrack) await attachment.promise;
      if (track === null) await senderClear.promise;
    });
    const { voice, replaceTrack: sender, states } = setup({ getUserMedia, replaceTrack });

    const firstEnable = voice.enableHostMicrophone();
    await flush();
    const disabling = voice.disableHostMicrophone();
    const secondEnable = voice.enableHostMicrophone();
    await flush();

    attachment.resolve();
    await flush();
    expect(firstTrack.stop).toHaveBeenCalledOnce();
    senderClear.resolve();
    await Promise.all([firstEnable, disabling, secondEnable]);

    expect(firstTrack.stop).toHaveBeenCalledOnce();
    expect(sender).toHaveBeenLastCalledWith(secondMediaTrack);
    expect(voice.localPhase).toBe('live');
    expect(states.at(-1)).toEqual({ enabled: true, muted: false });
  });

  it('cancels a pending enable so a subsequent enable owns the new request', async () => {
    const firstRequest = deferred<MediaStream>();
    const secondRequest = deferred<MediaStream>();
    const firstTrack = new FakeTrack('audio');
    const secondTrack = new FakeTrack('audio');
    const firstStream = new FakeStream([firstTrack]);
    const secondStream = new FakeStream([secondTrack]);
    const getUserMedia = vi
      .fn()
      .mockReturnValueOnce(firstRequest.promise)
      .mockReturnValueOnce(secondRequest.promise);
    const { voice, replaceTrack, states } = setup({ getUserMedia });

    const firstEnable = voice.enableHostMicrophone();
    await voice.disableHostMicrophone();
    const secondEnable = voice.enableHostMicrophone();

    expect(getUserMedia).toHaveBeenCalledTimes(2);

    firstRequest.resolve(firstStream as unknown as MediaStream);
    await firstEnable;
    expect(firstTrack.stop).toHaveBeenCalledOnce();
    expect(replaceTrack).not.toHaveBeenCalledWith(firstTrack);
    expect(states).not.toContainEqual({ enabled: true, muted: false });

    secondRequest.resolve(secondStream as unknown as MediaStream);
    await secondEnable;

    expect(replaceTrack).toHaveBeenLastCalledWith(secondTrack);
    expect(states.at(-1)).toEqual({ enabled: true, muted: false });
  });

  it('stops a stream from cancelled attachment without waiting for sender clear', async () => {
    const attachment = deferred<void>();
    const senderClear = deferred<void>();
    const microphone = new FakeTrack('audio');
    const microphoneTrack = microphone as unknown as MediaStreamTrack;
    const stream = new FakeStream([microphone]);
    const replaceTrack = vi.fn(async (track: MediaStreamTrack | null) => {
      if (track === microphoneTrack) await attachment.promise;
      if (track === null) await senderClear.promise;
    });
    const getUserMedia = vi.fn(async () => stream as unknown as MediaStream);
    const { voice, states, statuses } = setup({ getUserMedia, replaceTrack });

    const enabling = voice.enableHostMicrophone();
    await flush();
    const disabling = voice.disableHostMicrophone();
    attachment.resolve();
    await flush();

    expect(replaceTrack).toHaveBeenLastCalledWith(null);
    expect(microphone.stop).toHaveBeenCalledOnce();

    senderClear.resolve();
    await Promise.all([enabling, disabling]);

    expect(microphone.stop).toHaveBeenCalledOnce();
    expect(states.at(-1)).toEqual({ enabled: false, muted: false });
    expect(statuses.at(-1)?.localPhase).toBe('off');
  });

  it('stops a late microphone stream before pending dispose resolves', async () => {
    const request = deferred<MediaStream>();
    const getUserMedia = vi.fn(() => request.promise);
    const { voice, microphone, stream, states } = setup({ getUserMedia });
    let disposeResolved = false;
    microphone.stop.mockImplementation(() => {
      expect(disposeResolved).toBe(false);
    });

    const enabling = voice.enableHostMicrophone();
    const disposing = voice.dispose();
    request.resolve(stream as unknown as MediaStream);
    await enabling;
    await disposing;
    disposeResolved = true;

    expect(microphone.stop).toHaveBeenCalledOnce();
    expect(states).not.toContainEqual({ enabled: true, muted: false });
  });

  it('coordinates concurrent dispose calls until sender, graph, and callbacks finish', async () => {
    const senderClear = deferred<void>();
    const contextClose = deferred<void>();
    const replaceTrack = vi.fn(async (track: MediaStreamTrack | null) => {
      if (track === null) await senderClear.promise;
    });
    const { voice, contexts, states, statuses } = setup({
      replaceTrack,
      closeContext: () => contextClose.promise,
    });
    await voice.enableHostMicrophone();
    const remote = new FakeTrack('audio');
    await voice.attachRemoteTrack(
      remote as unknown as MediaStreamTrack,
      new FakeStream([remote]) as unknown as MediaStream,
    );

    let firstSettled = false;
    let secondSettled = false;
    const firstDispose = voice.dispose().then(() => {
      firstSettled = true;
    });
    const secondDispose = voice.dispose().then(() => {
      secondSettled = true;
    });

    await flush();
    expect(firstSettled).toBe(false);
    expect(secondSettled).toBe(false);
    expect(replaceTrack).toHaveBeenLastCalledWith(null);
    expect(contexts[0]!.context.close).not.toHaveBeenCalled();

    senderClear.resolve();
    await flush();
    expect(firstSettled).toBe(false);
    expect(secondSettled).toBe(false);
    expect(contexts[0]!.context.close).toHaveBeenCalledOnce();

    contextClose.resolve();
    await Promise.all([firstDispose, secondDispose]);
    expect(firstSettled).toBe(true);
    expect(secondSettled).toBe(true);

    const stateCount = states.length;
    const statusCount = statuses.length;
    voice.setRemoteVolume(0.2);
    voice.applyRemoteState({ enabled: true, muted: false });
    await voice.attachRemoteTrack(
      remote as unknown as MediaStreamTrack,
      new FakeStream([remote]) as unknown as MediaStream,
    );
    await voice.enableHostMicrophone();
    await voice.disableHostMicrophone();
    await voice.dispose();
    expect(states).toHaveLength(stateCount);
    expect(statuses).toHaveLength(statusCount);
  });

  it('recovers safely when enabling replaceTrack fails', async () => {
    const { voice, microphone, replaceTrack, states, statuses } = setup({
      replaceTrack: async (track) => {
        if (track !== null) throw new Error('secret sender failure');
      },
    });

    await voice.enableHostMicrophone();

    expect(replaceTrack).toHaveBeenLastCalledWith(null);
    expect(microphone.stop).toHaveBeenCalledOnce();
    expect(states.at(-1)).toEqual({ enabled: false, muted: false });
    expect(statuses.at(-1)).toMatchObject({
      localPhase: 'unavailable',
      error: 'Microphone became unavailable',
    });
    expect(JSON.stringify(statuses)).not.toContain('secret');
  });

  it('still stops tracks and publishes off when disabling replaceTrack fails', async () => {
    let failNullReplacement = false;
    const { voice, microphone, states, statuses } = setup({
      replaceTrack: async (track) => {
        if (track === null && failNullReplacement) throw new Error('sender failure');
      },
    });
    await voice.enableHostMicrophone();
    failNullReplacement = true;

    await expect(voice.disableHostMicrophone()).resolves.toBeUndefined();

    expect(microphone.stop).toHaveBeenCalledOnce();
    expect(states.at(-1)).toEqual({ enabled: false, muted: false });
    expect(statuses.at(-1)?.localPhase).toBe('off');
  });

  it('does not log media identifiers or raw failures', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const getUserMedia = vi.fn(async () => {
      throw new DOMException('device-id=private credential=private', 'NotAllowedError');
    });
    const { voice } = setup({ getUserMedia });

    await voice.enableHostMicrophone();

    expect(log).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
