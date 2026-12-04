import type { PlaybackState, ServerMessage } from '@watch-together/protocol';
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
  OffscreenMessage,
  PlaybackCommandMessage,
  PlaybackObservation,
  PlaybackStateMessage,
  StartCaptureMessage,
  TurnCredentials,
} from '../types.js';

interface Session {
  pc: RTCPeerConnection;
  ws: WebSocket;
  stream: MediaStream;
  audioContext: AudioContext | null;
  sequencer: PlaybackStateSequencer;
  remoteIce: RTCIceCandidateInit[];
  authenticated: boolean;
  viewerConnected: boolean;
  negotiating: boolean;
  stopped: boolean;
  retryTimer: number | null;
}

let activeSession: Session | null = null;

function notifyStatus(
  status: ConnectionStatusMessage['status'],
  error?: string,
): void {
  const message: ConnectionStatusMessage = {
    type: 'CONNECTION_STATUS',
    status,
    ...(error === undefined ? {} : { error }),
  };
  chrome.runtime.sendMessage(message).catch(() => undefined);
}

function notifyPlaybackState(state: PlaybackState): void {
  const message: PlaybackStateMessage = { type: 'PLAYBACK_STATE', state };
  chrome.runtime.sendMessage(message).catch(() => undefined);
}

function notifyCaptureEnded(reason: CaptureEndedMessage['reason']): void {
  chrome.runtime.sendMessage({ type: 'CAPTURE_ENDED', reason } satisfies CaptureEndedMessage).catch(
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

function monitorCapturedAudio(stream: MediaStream): AudioContext | null {
  if (stream.getAudioTracks().length === 0) return null;
  const context = new AudioContext();
  context.createMediaStreamSource(stream).connect(context.destination);
  void context.resume();
  return context;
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

function createPeer(session: Session, iceServers: RTCIceServer[]): RTCPeerConnection {
  const pc = new RTCPeerConnection({ iceServers, bundlePolicy: 'max-bundle' });
  for (const track of session.stream.getTracks()) {
    const transceiver = pc.addTransceiver(track, {
      direction: 'sendonly',
      streams: [session.stream],
    });
    preferCodecs(transceiver, track.kind === 'video' ? 'video' : 'audio');
  }

  pc.addEventListener('icecandidate', (event) => {
    if (!event.candidate || activeSession !== session || !session.viewerConnected) return;
    sendClient(session, 'signal.ice', {
      candidate: event.candidate.candidate,
      sdpMid: event.candidate.sdpMid,
      sdpMLineIndex: event.candidate.sdpMLineIndex,
    });
  });

  pc.addEventListener('connectionstatechange', () => {
    if (activeSession !== session) return;
    if (pc.connectionState === 'connected') {
      notifyStatus('peer-connected');
    } else if (pc.connectionState === 'failed') {
      notifyStatus('error', 'WebRTC connection failed');
      notifyCaptureEnded('connection-failed');
    } else if (pc.connectionState === 'disconnected') {
      notifyStatus('disconnected');
    }
  });

  return pc;
}

function replacePeer(session: Session, iceServers: RTCIceServer[]): void {
  session.pc.close();
  session.remoteIce = [];
  session.negotiating = false;
  session.pc = createPeer(session, iceServers);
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

  session.negotiating = true;
  notifyStatus('negotiating');
  try {
    await configureVideoSender(session.pc);
    const offer = await session.pc.createOffer();
    await session.pc.setLocalDescription(offer);
    sendClient(session, 'signal.offer', { sdp: offer.sdp ?? '' });
  } catch {
    session.negotiating = false;
    notifyStatus('error', 'Unable to create WebRTC offer');
  }
}

function scheduleNegotiationRetry(session: Session): void {
  if (session.retryTimer !== null) window.clearTimeout(session.retryTimer);
  session.retryTimer = window.setTimeout(() => {
    session.retryTimer = null;
    if (activeSession === session) {
      session.negotiating = false;
      void negotiate(session);
    }
  }, 750);
}

async function applyRemoteAnswer(
  session: Session,
  payload: Extract<ServerMessage, { type: 'signal.answer' }>['payload'],
): Promise<void> {
  await session.pc.setRemoteDescription({ type: 'answer', sdp: payload.sdp });
  session.negotiating = false;
  for (const candidate of session.remoteIce.splice(0)) {
    await session.pc.addIceCandidate(candidate);
  }
}

async function applyRemoteIce(
  session: Session,
  payload: Extract<ServerMessage, { type: 'signal.ice' }>['payload'],
): Promise<void> {
  const candidate: RTCIceCandidateInit = {
    candidate: payload.candidate,
    sdpMid: payload.sdpMid,
    sdpMLineIndex: payload.sdpMLineIndex,
  };
  if (!session.pc.remoteDescription) {
    session.remoteIce.push(candidate);
  } else {
    await session.pc.addIceCandidate(candidate);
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
): Promise<void> {
  switch (message.type) {
    case 'session.authenticated':
      session.authenticated = true;
      notifyStatus('authenticated');
      return;
    case 'presence.snapshot': {
      const wasConnected = session.viewerConnected;
      session.viewerConnected = message.payload.viewerConnected;
      if (!session.viewerConnected) {
        notifyStatus('waiting-for-viewer');
        if (wasConnected) replacePeer(session, iceServers);
      } else {
        await negotiate(session);
      }
      return;
    }
    case 'signal.answer':
      await applyRemoteAnswer(session, message.payload);
      return;
    case 'signal.ice':
      await applyRemoteIce(session, message.payload);
      return;
    case 'playback.command':
      await chrome.runtime.sendMessage({
        type: 'PLAYBACK_COMMAND',
        command: message.payload.command,
      } satisfies PlaybackCommandMessage);
      return;
    case 'playback.state':
      notifyPlaybackState(message.payload);
      sendPlaybackState(session, session.sequencer.acknowledge(message.payload));
      return;
    case 'error.protocol':
      if (message.payload.currentState) {
        notifyPlaybackState(message.payload.currentState);
        sendPlaybackState(session, session.sequencer.reconcile(message.payload.currentState));
      }
      if (message.payload.code === 'PEER_UNAVAILABLE') scheduleNegotiationRetry(session);
      return;
    case 'room.ended':
      stopSession(false);
      return;
    case 'signal.offer':
    case 'chat.message':
      return;
  }
}

async function startSession(message: StartCaptureMessage): Promise<void> {
  stopSession(false);
  const stream = await captureTab(message.streamId);
  const audioContext = monitorCapturedAudio(stream);
  const iceServers = buildIceServers(message.turnCredentials);

  const placeholder = {} as Session;
  const session: Session = Object.assign(placeholder, {
    pc: null,
    ws: null,
    stream,
    audioContext,
    sequencer: new PlaybackStateSequencer(),
    remoteIce: [],
    authenticated: false,
    viewerConnected: false,
    negotiating: false,
    stopped: false,
    retryTimer: null,
  });
  session.pc = createPeer(session, iceServers);

  const wsUrl = new URL(
    `/v1/rooms/${encodeURIComponent(message.roomId)}/socket`,
    message.backendUrl,
  );
  wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  session.ws = new WebSocket(wsUrl);
  activeSession = session;
  notifyStatus('connecting');

  for (const track of stream.getTracks()) {
    track.addEventListener('ended', () => {
      if (activeSession !== session) return;
      notifyCaptureEnded('track-ended');
      stopSession(false);
    });
  }

  session.ws.addEventListener('open', () => {
    if (activeSession !== session) return;
    sendClient(session, 'session.authenticate', { token: message.hostToken });
  });
  session.ws.addEventListener('message', (event: MessageEvent<string>) => {
    if (activeSession !== session) return;
    try {
      const parsed = parseServerMessage(event.data);
      void handleServerMessage(session, parsed, iceServers).catch(() => {
        notifyStatus('error', 'Invalid signaling transition');
      });
    } catch {
      notifyStatus('error', 'Invalid server message');
    }
  });
  session.ws.addEventListener('close', () => {
    if (activeSession !== session) return;
    notifyStatus('disconnected');
    stopSession(false);
  });
  session.ws.addEventListener('error', () => {
    if (activeSession === session) notifyStatus('error', 'WebSocket connection failed');
  });
}

function stopSession(notify = true): void {
  const session = activeSession;
  if (!session) return;
  activeSession = null;
  session.stopped = true;
  if (session.retryTimer !== null) window.clearTimeout(session.retryTimer);
  for (const track of session.stream.getTracks()) track.stop();
  if (session.ws.readyState === WebSocket.OPEN || session.ws.readyState === WebSocket.CONNECTING) {
    session.ws.close(1000, 'Session ended');
  }
  session.pc.close();
  if (session.audioContext) void session.audioContext.close();
  if (notify) notifyStatus('disconnected');
}

chrome.runtime.onMessage.addListener((message: unknown, sender) => {
  if (sender.id !== chrome.runtime.id || !message || typeof message !== 'object') return;
  const typed = message as OffscreenMessage | FromContentMessage;
  if (typed.type === 'START_CAPTURE') {
    void startSession(typed).catch(() => {
      notifyStatus('error', 'Tab capture failed');
      notifyCaptureEnded('source-unavailable');
      stopSession(false);
    });
  } else if (typed.type === 'STOP_CAPTURE') {
    stopSession();
  } else if (typed.type === 'PLAYBACK_STATE_FROM_CONTENT') {
    if (!activeSession) return;
    const state = activeSession.sequencer.enqueue(typed.state as PlaybackObservation);
    sendPlaybackState(activeSession, state);
  } else if (typed.type === 'PLAYER_AVAILABILITY' && !typed.available) {
    notifyStatus('error', 'No controllable HTML5 video was found in the captured tab');
  }
});
