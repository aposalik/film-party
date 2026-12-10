import type { PlaybackState, ServerMessage, VoiceState } from '@watch-together/protocol';
import { matchesSessionNonce } from '../session-binding.js';
import {
  createEnvelope,
  parseServerMessage,
  PlaybackStateSequencer,
  type ClientMessageType,
  type ClientPayload,
} from '../protocol.js';
import type {
  CaptureEndedMessage,
  ConnectionStatusMessage,
  FromContentMessage,
  FromOffscreenMessage,
  OffscreenMessage,
  PlaybackCommandMessage,
  PlaybackObservation,
  StartCaptureMessage,
  TurnCredentials,
  VoiceStatusMessage,
} from '../types.js';
import {
  OrderedCurrentWork,
  applyRemoteAnswerAndIce,
  clearRetryTimer,
  applyRemoteAnswerWithRecovery,
  cleanupPartialSessionResources,
  handleUnexpectedSocketClose,
  monitorCapturedAudio,
  recoverPeerUnavailable,
  resetVoiceAfterPeerReplacement,
  schedulePeerRetry,
  settleWithin,
  shutdownSessionResources,
  VOICE_CLEANUP_TIMEOUT_MS,
  type PartialSessionResources,
} from './lifecycle-coordination.js';
import { VoiceSession } from './voice-session.js';

const VOICE_OFF: VoiceState = { enabled: false, muted: false };
const MAX_NEGOTIATION_RETRIES = 3;

interface Session {
  sessionNonce: string;
  pc: RTCPeerConnection;
  voiceSession: VoiceSession;
  hostVoiceTransceiver: RTCRtpTransceiver;
  viewerVoiceTransceiver: RTCRtpTransceiver;
  ws: WebSocket;
  stream: MediaStream;
  audioContext: AudioContext | null;
  sequencer: PlaybackStateSequencer;
  remoteIce: RTCIceCandidateInit[];
  authenticated: boolean;
  viewerConnected: boolean;
  negotiating: boolean;
  negotiationRetries: number;
  stopped: boolean;
  retryTimer: number | null;
  peerReplacement: Promise<void> | null;
  localVoiceState: VoiceState;
  serverMessages: OrderedCurrentWork<PeerIdentity>;
}

interface PeerResources {
  pc: RTCPeerConnection;
  voiceSession: VoiceSession;
  hostVoiceTransceiver: RTCRtpTransceiver;
  viewerVoiceTransceiver: RTCRtpTransceiver;
}

interface PeerIdentity {
  pc: RTCPeerConnection;
  voiceSession: VoiceSession;
}

let activeSession: Session | null = null;

function capturePeer(session: Session): PeerIdentity {
  return { pc: session.pc, voiceSession: session.voiceSession };
}

function isCurrentPeer(session: Session, peer: PeerIdentity): boolean {
  return (
    activeSession === session &&
    !session.stopped &&
    session.pc === peer.pc &&
    session.voiceSession === peer.voiceSession
  );
}

function notifyStatus(
  sessionNonce: string,
  status: ConnectionStatusMessage['status'],
  error?: string,
): void {
  chrome.runtime.sendMessage({
    type: 'CONNECTION_STATUS',
    sessionNonce,
    status,
    ...(error === undefined ? {} : { error }),
  } satisfies FromOffscreenMessage).catch(() => undefined);
}

function notifyPlaybackState(sessionNonce: string, state: PlaybackState): void {
  chrome.runtime.sendMessage({
    type: 'PLAYBACK_STATE',
    sessionNonce,
    state,
  } satisfies FromOffscreenMessage).catch(() => undefined);
}

function notifyCaptureEnded(
  sessionNonce: string,
  reason: CaptureEndedMessage['reason'],
): void {
  chrome.runtime.sendMessage({
    type: 'CAPTURE_ENDED',
    sessionNonce,
    reason,
  } satisfies FromOffscreenMessage).catch(() => undefined);
}

function notifyVoiceStatus(sessionNonce: string, status: VoiceStatusMessage): void {
  chrome.runtime.sendMessage({ ...status, sessionNonce } satisfies FromOffscreenMessage).catch(
    () => undefined,
  );
}

function buildIceServers(turnCredentials: TurnCredentials | null): RTCIceServer[] {
  const servers: RTCIceServer[] = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
  ];
  for (const server of turnCredentials?.iceServers ?? []) {
    servers.push({
      urls: server.urls,
      username: server.username,
      credential: server.credential,
    });
  }
  return servers;
}

async function captureTab(streamId: string): Promise<MediaStream> {
  const mandatory = {
    chromeMediaSource: 'tab',
    chromeMediaSourceId: streamId,
  };
  return navigator.mediaDevices.getUserMedia({
    video: {
      // Chrome extension-only constraints.
      // @ts-expect-error chromeMediaSource is intentionally non-standard.
      mandatory: { ...mandatory, maxWidth: 1920, maxHeight: 1080, maxFrameRate: 30 },
    },
    audio: {
      // @ts-expect-error chromeMediaSource is intentionally non-standard.
      mandatory,
    },
  });
}

function preferCodecs(transceiver: RTCRtpTransceiver, kind: 'audio' | 'video'): void {
  const capabilities = RTCRtpSender.getCapabilities(kind);
  if (!capabilities || typeof transceiver.setCodecPreferences !== 'function') return;
  const preferredMime = kind === 'video' ? 'video/H264' : 'audio/opus';
  const ordered = [
    ...capabilities.codecs.filter((codec) => codec.mimeType.toLowerCase() === preferredMime.toLowerCase()),
    ...capabilities.codecs.filter((codec) => codec.mimeType.toLowerCase() !== preferredMime.toLowerCase()),
  ];
  transceiver.setCodecPreferences(ordered);
}

function createPeer(session: Session, iceServers: RTCIceServer[]): PeerResources {
  const pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' });
  let voiceSession: VoiceSession | undefined;
  try {
    const movieTracks = [...session.stream.getVideoTracks(), ...session.stream.getAudioTracks()];
    for (const track of movieTracks) {
      const transceiver = pc.addTransceiver(track, {
        direction: 'sendonly',
        streams: [session.stream],
      });
      preferCodecs(transceiver, track.kind === 'video' ? 'video' : 'audio');
    }

    const hostVoiceTransceiver = pc.addTransceiver('audio', { direction: 'sendonly' });
    preferCodecs(hostVoiceTransceiver, 'audio');
    const viewerVoiceTransceiver = pc.addTransceiver('audio', { direction: 'recvonly' });
    preferCodecs(viewerVoiceTransceiver, 'audio');

    voiceSession = new VoiceSession({
      hostSender: hostVoiceTransceiver.sender,
      getUserMedia: navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices),
      createAudioContext: () => new AudioContext(),
      onLocalState: (state) => {
        if (activeSession !== session || session.voiceSession !== voiceSession) return;
        session.localVoiceState = state;
        sendLocalVoiceState(session);
      },
      onStatus: (status) => {
        if (activeSession === session && session.voiceSession === voiceSession) {
          notifyVoiceStatus(session.sessionNonce, status);
        }
      },
    });
    const currentVoiceSession = voiceSession;

    pc.addEventListener('icecandidate', (event) => {
      if (
        !event.candidate ||
        activeSession !== session ||
        session.pc !== pc ||
        !session.viewerConnected
      ) {
        return;
      }
      sendClient(session, 'signal.ice', {
        candidate: event.candidate.candidate,
        sdpMid: event.candidate.sdpMid,
        sdpMLineIndex: event.candidate.sdpMLineIndex,
      });
    });

    pc.addEventListener('connectionstatechange', () => {
      if (activeSession !== session || session.pc !== pc) return;
      if (pc.connectionState === 'connected') {
        session.negotiationRetries = 0;
        notifyStatus(session.sessionNonce, 'peer-connected');
      } else if (pc.connectionState === 'failed') {
        notifyStatus(session.sessionNonce, 'error', 'WebRTC connection failed');
        notifyCaptureEnded(session.sessionNonce, 'connection-failed');
      } else if (pc.connectionState === 'disconnected') {
        notifyStatus(session.sessionNonce, 'disconnected');
      }
    });

    pc.addEventListener('track', (event) => {
      if (
        activeSession !== session ||
        session.pc !== pc ||
        event.transceiver !== viewerVoiceTransceiver ||
        event.receiver !== viewerVoiceTransceiver.receiver
      ) {
        return;
      }
      const eventStream = event.streams[0];
      const stream =
        eventStream?.getTracks().length === 1 && eventStream.getTracks()[0] === event.track
          ? eventStream
          : new MediaStream([event.track]);
      void currentVoiceSession.attachRemoteTrack(event.track, stream).catch(() => undefined);
    });

    return {
      pc,
      voiceSession: currentVoiceSession,
      hostVoiceTransceiver,
      viewerVoiceTransceiver,
    };
  } catch (error) {
    if (voiceSession) void voiceSession.dispose();
    pc.close();
    throw error;
  }
}

function replacePeer(
  session: Session,
  iceServers: RTCIceServer[],
  preserveNegotiationRetries = false,
): Promise<void> {
  if (session.peerReplacement) return session.peerReplacement;

  clearRetryTimer(session, (handle) => window.clearTimeout(handle));
  const oldPeer = session.pc;
  const oldVoiceSession = session.voiceSession;
  const negotiationRetries = session.negotiationRetries;
  const replacement = (async () => {
    const voiceCleanup = oldVoiceSession.dispose();
    oldPeer.close();
    await settleWithin(voiceCleanup, VOICE_CLEANUP_TIMEOUT_MS);
    if (activeSession !== session || session.stopped) return;

    session.remoteIce = [];
    session.negotiating = false;
    session.negotiationRetries = preserveNegotiationRetries ? negotiationRetries : 0;
    Object.assign(session, createPeer(session, iceServers));
    resetVoiceAfterPeerReplacement(session, (status) =>
      notifyVoiceStatus(session.sessionNonce, status),
    );
    if (session.authenticated && session.viewerConnected) sendLocalVoiceState(session);
  })();
  session.peerReplacement = replacement;
  const clearReplacement = () => {
    if (session.peerReplacement === replacement) session.peerReplacement = null;
  };
  void replacement.then(clearReplacement, clearReplacement);
  return replacement;
}

function sendClient<Type extends ClientMessageType>(
  session: Session,
  type: Type,
  payload: ClientPayload<Type>,
): boolean {
  if (session.ws.readyState !== WebSocket.OPEN) return false;
  session.ws.send(JSON.stringify(createEnvelope(type, payload)));
  return true;
}

function sendLocalVoiceState(session: Session): void {
  if (
    activeSession !== session ||
    session.stopped ||
    !session.authenticated ||
    !session.viewerConnected ||
    session.ws.readyState !== WebSocket.OPEN
  ) {
    return;
  }
  sendClient(session, 'voice.state', session.localVoiceState);
}

async function configureVideoSender(pc: RTCPeerConnection): Promise<void> {
  const sender = pc.getSenders().find((candidate) => candidate.track?.kind === 'video');
  if (!sender) return;
  const parameters = sender.getParameters();
  parameters.encodings = parameters.encodings?.length ? parameters.encodings : [{}];
  const encoding = parameters.encodings[0];
  if (!encoding) return;
  encoding.maxBitrate = 3_500_000;
  encoding.maxFramerate = 30;
  await sender.setParameters(parameters).catch(() => undefined);
}

async function negotiate(session: Session): Promise<void> {
  if (
    activeSession !== session ||
    session.stopped ||
    !session.authenticated ||
    !session.viewerConnected ||
    session.negotiating ||
    session.ws.readyState !== WebSocket.OPEN
  ) {
    return;
  }
  if (session.pc.signalingState !== 'stable') return;

  const peer = capturePeer(session);
  session.negotiating = true;
  notifyStatus(session.sessionNonce, 'negotiating');
  try {
    await configureVideoSender(peer.pc);
    if (!isCurrentPeer(session, peer)) return;
    const offer = await peer.pc.createOffer();
    if (!isCurrentPeer(session, peer)) return;
    await peer.pc.setLocalDescription(offer);
    if (!isCurrentPeer(session, peer)) return;
    sendClient(session, 'signal.offer', { sdp: offer.sdp ?? '' });
  } catch {
    if (isCurrentPeer(session, peer)) {
      session.negotiating = false;
      notifyStatus(session.sessionNonce, 'error', 'Unable to create WebRTC offer');
    }
  }
}

function scheduleNegotiationRetry(session: Session): void {
  clearRetryTimer(session, (handle) => window.clearTimeout(handle));
  if (session.negotiationRetries >= MAX_NEGOTIATION_RETRIES) {
    session.negotiating = false;
    notifyStatus(session.sessionNonce, 'error', 'WebRTC negotiation failed after retries');
    return;
  }
  session.negotiationRetries += 1;
  const peer = capturePeer(session);
  let retryHandle: number;
  retryHandle = schedulePeerRetry(
    peer,
    (candidate) => isCurrentPeer(session, candidate),
    (callback, delayMs) => window.setTimeout(callback, delayMs),
    750,
    () => {
      if (session.retryTimer !== retryHandle) return;
      session.retryTimer = null;
      session.negotiating = false;
      void negotiate(session);
    },
  ) as number;
  session.retryTimer = retryHandle;
}

async function applyRemoteAnswer(
  session: Session,
  peer: PeerIdentity,
  payload: Extract<ServerMessage, { type: 'signal.answer' }>['payload'],
  isCurrent: () => boolean,
): Promise<void> {
  if (!isCurrent()) return;
  const queuedIce = session.remoteIce.splice(0);
  await applyRemoteAnswerAndIce(
    peer.pc,
    { type: 'answer', sdp: payload.sdp },
    queuedIce,
    isCurrent,
    () => {
      clearRetryTimer(session, (handle) => window.clearTimeout(handle));
      session.negotiating = false;
      session.negotiationRetries = 0;
    },
  );
}

async function applyRemoteIce(
  session: Session,
  peer: PeerIdentity,
  payload: Extract<ServerMessage, { type: 'signal.ice' }>['payload'],
  isCurrent: () => boolean,
): Promise<void> {
  const candidate: RTCIceCandidateInit = {
    candidate: payload.candidate,
    sdpMid: payload.sdpMid,
    sdpMLineIndex: payload.sdpMLineIndex,
  };
  if (!isCurrent()) return;
  if (!peer.pc.remoteDescription) {
    session.remoteIce.push(candidate);
  } else {
    await peer.pc.addIceCandidate(candidate);
    if (!isCurrent()) return;
  }
}

function sendPlaybackState(session: Session, state: PlaybackState | null): void {
  if (!state) return;
  if (!sendClient(session, 'playback.state', state)) {
    session.sequencer.reconcile({ ...state, revision: Math.max(0, state.revision - 1) });
  }
}

async function handleServerMessage(
  session: Session,
  message: ServerMessage,
  iceServers: RTCIceServer[],
  peer: PeerIdentity,
  isCurrent: () => boolean,
): Promise<void> {
  if (activeSession !== session || session.stopped) return;
  switch (message.type) {
    case 'session.authenticated':
      session.authenticated = true;
      notifyStatus(session.sessionNonce, 'authenticated');
      if (session.viewerConnected) sendLocalVoiceState(session);
      return;
    case 'presence.snapshot': {
      const wasConnected = session.viewerConnected;
      session.viewerConnected = message.payload.viewerConnected;
      if (!session.viewerConnected) {
        notifyStatus(session.sessionNonce, 'waiting-for-viewer');
        if (wasConnected) await replacePeer(session, iceServers);
      } else {
        if (session.peerReplacement) await session.peerReplacement;
        if (activeSession !== session || session.stopped) return;
        sendLocalVoiceState(session);
        await negotiate(session);
      }
      return;
    }
    case 'signal.answer':
      await applyRemoteAnswerWithRecovery(
        () => applyRemoteAnswer(session, peer, message.payload, isCurrent),
        isCurrent,
        {
          clearNegotiating: () => {
            clearRetryTimer(session, (handle) => window.clearTimeout(handle));
            session.negotiating = false;
          },
          notifyFailure: () =>
            notifyStatus(session.sessionNonce, 'error', 'Unable to apply WebRTC answer'),
          replacePeer: async () => {
            await replacePeer(session, iceServers, true);
            return (
              activeSession === session &&
              !session.stopped &&
              session.pc !== peer.pc &&
              session.authenticated &&
              session.viewerConnected
            );
          },
          scheduleRetry: () => scheduleNegotiationRetry(session),
        },
      );
      return;
    case 'signal.ice':
      await applyRemoteIce(session, peer, message.payload, isCurrent);
      return;
    case 'playback.command':
      await chrome.runtime.sendMessage({
        type: 'PLAYBACK_COMMAND',
        sessionNonce: session.sessionNonce,
        command: message.payload.command,
      } satisfies FromOffscreenMessage);
      return;
    case 'playback.state':
      notifyPlaybackState(session.sessionNonce, message.payload);
      sendPlaybackState(session, session.sequencer.acknowledge(message.payload));
      return;
    case 'voice.state':
      if (message.payload.from === 'viewer' && isCurrent()) {
        peer.voiceSession.applyRemoteState(message.payload);
      }
      return;
    case 'error.protocol':
      if (message.payload.currentState) {
        notifyPlaybackState(session.sessionNonce, message.payload.currentState);
        sendPlaybackState(session, session.sequencer.reconcile(message.payload.currentState));
      }
      if (isCurrent() && message.payload.code === 'PEER_UNAVAILABLE') {
        await recoverPeerUnavailable(
          isCurrent,
          peer.pc.signalingState,
          () => {
            clearRetryTimer(session, (handle) => window.clearTimeout(handle));
            session.negotiating = false;
          },
          async () => {
            await replacePeer(session, iceServers, true);
            return (
              activeSession === session &&
              !session.stopped &&
              session.pc !== peer.pc &&
              session.authenticated &&
              session.viewerConnected
            );
          },
          () => scheduleNegotiationRetry(session),
        );
      }
      return;
    case 'room.ended':
      await stopSession(false);
      return;
    case 'signal.offer':
    case 'chat.message':
      return;
  }
}

async function startSession(message: StartCaptureMessage): Promise<void> {
  await stopSession(false);
  const partial: PartialSessionResources = {};
  let session: Session | null = null;
  try {
    const stream = await captureTab(message.streamId);
    partial.stream = stream;
    const audioContext = await monitorCapturedAudio(
      stream,
      () => new AudioContext(),
      () => notifyStatus(message.sessionNonce, 'error', 'Captured audio monitor failed'),
    );
    partial.audioContext = audioContext;
    const iceServers = buildIceServers(message.turnCredentials);

    const placeholder = {} as Session;
    const currentSession: Session = Object.assign(placeholder, {
      sessionNonce: message.sessionNonce,
      pc: null,
      ws: null,
      stream,
      audioContext,
      sequencer: new PlaybackStateSequencer(),
      remoteIce: [],
      authenticated: false,
      viewerConnected: false,
      negotiating: false,
      negotiationRetries: 0,
      stopped: false,
      retryTimer: null,
      peerReplacement: null,
      localVoiceState: { ...VOICE_OFF },
      serverMessages: null as unknown as OrderedCurrentWork<PeerIdentity>,
    });
    session = currentSession;
    Object.assign(currentSession, createPeer(currentSession, iceServers));
    partial.peer = currentSession.pc;
    partial.voiceSession = currentSession.voiceSession;
    currentSession.serverMessages = new OrderedCurrentWork((peer) =>
      isCurrentPeer(currentSession, peer),
    );

    const wsUrl = new URL(
      `/v1/rooms/${encodeURIComponent(message.roomId)}/socket`,
      message.backendUrl,
    );
    wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:';
    currentSession.ws = new WebSocket(wsUrl);
    partial.socket = currentSession.ws;
    activeSession = currentSession;
    notifyStatus(currentSession.sessionNonce, 'connecting');

    for (const track of stream.getTracks()) {
      track.addEventListener('ended', () => {
        if (activeSession !== currentSession) return;
        notifyCaptureEnded(currentSession.sessionNonce, 'track-ended');
        void stopSession(false);
      });
    }

    currentSession.ws.addEventListener('open', () => {
      if (activeSession !== currentSession) return;
      sendClient(currentSession, 'session.authenticate', { token: message.hostToken });
    });
    currentSession.ws.addEventListener('message', (event: MessageEvent<string>) => {
      if (activeSession !== currentSession) return;
      try {
        const parsed = parseServerMessage(event.data);
        const peer = capturePeer(currentSession);
        void currentSession.serverMessages
          .enqueue(
            peer,
            (isCurrent) =>
              handleServerMessage(currentSession, parsed, iceServers, peer, isCurrent),
            false,
          )
          .catch(() => {
            if (isCurrentPeer(currentSession, peer)) {
              notifyStatus(currentSession.sessionNonce, 'error', 'Invalid signaling transition');
            }
          });
      } catch {
        notifyStatus(currentSession.sessionNonce, 'error', 'Invalid server message');
      }
    });
    currentSession.ws.addEventListener('close', () => {
      void handleUnexpectedSocketClose(
        () => activeSession === currentSession,
        currentSession.stopped,
        () => notifyStatus(currentSession.sessionNonce, 'disconnected'),
        () => notifyCaptureEnded(currentSession.sessionNonce, 'connection-failed'),
        () => stopSession(false),
      );
    });
    currentSession.ws.addEventListener('error', () => {
      if (activeSession === currentSession) {
        notifyStatus(currentSession.sessionNonce, 'error', 'WebSocket connection failed');
      }
    });
  } catch (error) {
    if (session && activeSession === session) {
      await stopSession(false);
    } else {
      await cleanupPartialSessionResources(partial);
    }
    throw error;
  }
}

async function stopSession(notify = true): Promise<void> {
  const session = activeSession;
  if (!session) return;
  activeSession = null;
  session.stopped = true;
  clearRetryTimer(session, (handle) => window.clearTimeout(handle));
  const cleanup = shutdownSessionResources({
    disposeVoice: () => session.voiceSession.dispose(),
    stopMovieTracks: () => {
      for (const track of session.stream.getTracks()) track.stop();
    },
    closeSocket: () => {
      if (session.ws.readyState === WebSocket.OPEN || session.ws.readyState === WebSocket.CONNECTING) {
        session.ws.close(1000, 'Session ended');
      }
    },
    closePeer: () => session.pc.close(),
    closeAudio: () => session.audioContext?.close() ?? Promise.resolve(),
  });
  if (notify) notifyStatus(session.sessionNonce, 'disconnected');
  await cleanup;
}

async function handleHostVoiceAction(
  session: Session,
  action: Extract<OffscreenMessage, { type: 'SET_HOST_VOICE' }>['action'],
): Promise<void> {
  switch (action) {
    case 'enable':
      await session.voiceSession.enableHostMicrophone();
      return;
    case 'mute':
      await session.voiceSession.setHostMuted(true);
      return;
    case 'unmute':
      await session.voiceSession.setHostMuted(false);
      return;
    case 'disable':
      await session.voiceSession.disableHostMicrophone();
      return;
  }
}

function acknowledgeAction(
  action: Promise<void>,
  sendResponse: (response: { ok: boolean }) => void,
): void {
  action.then(
    () => sendResponse({ ok: true }),
    () => sendResponse({ ok: false }),
  );
}

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !message || typeof message !== 'object') return;
  const typed = message as OffscreenMessage | FromContentMessage;
  const requiresServiceWorker =
    typed.type === 'START_CAPTURE' ||
    typed.type === 'STOP_CAPTURE' ||
    typed.type === 'SET_HOST_VOICE' ||
    typed.type === 'SET_VIEWER_VOICE_VOLUME';
  if (requiresServiceWorker && (sender.tab !== undefined || sender.documentId !== undefined)) return;
  if (typed.type === 'START_CAPTURE') {
    void startSession(typed).catch(() => {
      notifyStatus(typed.sessionNonce, 'error', 'Tab capture failed');
      notifyCaptureEnded(typed.sessionNonce, 'source-unavailable');
      void stopSession(false);
    });
  } else if (typed.type === 'STOP_CAPTURE') {
    acknowledgeAction(
      activeSession?.sessionNonce === typed.sessionNonce ? stopSession() : Promise.resolve(),
      sendResponse,
    );
    return true;
  } else if (typed.type === 'SET_HOST_VOICE') {
    const session = activeSession;
    acknowledgeAction(
      session && matchesSessionNonce(session.sessionNonce, typed.sessionNonce)
        ? handleHostVoiceAction(session, typed.action)
        : Promise.reject(new Error('Session is no longer active')),
      sendResponse,
    );
    return true;
  } else if (typed.type === 'SET_VIEWER_VOICE_VOLUME') {
    acknowledgeAction(
      Promise.resolve().then(() => {
        if (!activeSession || !matchesSessionNonce(activeSession.sessionNonce, typed.sessionNonce)) {
          throw new Error('Session is no longer active');
        }
        activeSession.voiceSession.setRemoteVolume(typed.volume);
      }),
      sendResponse,
    );
    return true;
  } else if (typed.type === 'PLAYBACK_STATE_FROM_CONTENT') {
    if (!activeSession) return;
    const state = activeSession.sequencer.enqueue(typed.state as PlaybackObservation);
    sendPlaybackState(activeSession, state);
  } else if (typed.type === 'PLAYER_AVAILABILITY' && !typed.available && activeSession) {
    notifyStatus(
      activeSession.sessionNonce,
      'error',
      'No controllable HTML5 video was found in the captured tab',
    );
  }
});
