import { buildAndroidInviteUrl, normalizeBackendUrl } from '../protocol.js';
import { matchesSessionNonce } from '../session-binding.js';
import type {
  CaptureEndedMessage,
  ConnectionStatusMessage,
  CreateRoomResponse,
  FromContentMessage,
  FromOffscreenMessage,
  OffscreenMessage,
  PlaybackCommandMessage,
  PlaybackStateMessage,
  SessionState,
  StartSharingResponse,
  TurnCredentials,
  VoiceStatusMessage,
} from '../types.js';
import {
  SerializedOperations,
  SessionStateCoordinator,
  type SessionGeneration,
} from './session-state-coordinator.js';

const OFFSCREEN_URL = chrome.runtime.getURL('offscreen/offscreen.html');
const OFFSCREEN_JUSTIFICATION =
  'Owns the tab MediaStream, local audio monitor, and RTCPeerConnection.';
const DEFAULT_VOICE_STATUS = {
  type: 'VOICE_STATUS',
  localPhase: 'off',
  remoteEnabled: false,
  remoteMuted: false,
  remoteVolume: 1,
} satisfies VoiceStatusMessage;

type VoiceControlMessage = Extract<
  OffscreenMessage,
  { type: 'SET_HOST_VOICE' | 'SET_VIEWER_VOICE_VOLUME' }
>;

const sessionState = new SessionStateCoordinator(
  {
    read: async () => {
      const result = await chrome.storage.session.get('session');
      return (result['session'] as SessionState | undefined) ?? null;
    },
    write: async (session) => chrome.storage.session.set({ session }),
    remove: async () => chrome.storage.session.remove('session'),
  },
  () => notifyPopup(),
);
const lifecycleCommands = new SerializedOperations();
let offscreenMessageQueue: Promise<void> = Promise.resolve();

async function ensureSessionStateReady(): Promise<void> {
  await sessionState.ensureHydrated();
}

async function ensureOffscreenDocument(): Promise<void> {
  if (await chrome.offscreen.hasDocument()) return;
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: [
      chrome.offscreen.Reason.USER_MEDIA,
      chrome.offscreen.Reason.WEB_RTC,
      chrome.offscreen.Reason.AUDIO_PLAYBACK,
    ],
    justification: OFFSCREEN_JUSTIFICATION,
  });
}

async function closeOffscreenDocument(): Promise<void> {
  if (await chrome.offscreen.hasDocument()) await chrome.offscreen.closeDocument();
}

async function sendToOffscreen(message: OffscreenMessage | FromContentMessage): Promise<void> {
  await ensureOffscreenDocument();
  await chrome.runtime.sendMessage(message);
}

async function sendVoiceControlToExistingOffscreen(
  message: VoiceControlMessage,
): Promise<boolean> {
  return lifecycleCommands.run(async () => {
    await ensureSessionStateReady();
    const generation = sessionState.capture();
    if (!generation) return false;
    const session = await sessionState.readMatching(generation, message.sessionNonce);
    if (!session || !matchesSessionNonce(session.sessionNonce, message.sessionNonce)) return false;
    if (!(await chrome.offscreen.hasDocument())) return false;
    const response = (await chrome.runtime.sendMessage(message)) as { ok?: unknown } | undefined;
    return response?.ok === true;
  });
}

async function getSession(): Promise<SessionState | null> {
  await ensureSessionStateReady();
  return sessionState.readLatest();
}

async function notifyPopup(): Promise<void> {
  await chrome.runtime.sendMessage({ type: 'SESSION_UPDATED' }).catch(() => undefined);
}

async function fetchTurnCredentials(
  backendUrl: string,
  roomId: string,
  token: string,
): Promise<TurnCredentials | null> {
  try {
    const response = await fetch(
      `${backendUrl}/v1/rooms/${encodeURIComponent(roomId)}/turn-credentials`,
      { method: 'POST', headers: { authorization: `Bearer ${token}` } },
    );
    if (!response.ok) return null;
    return (await response.json()) as TurnCredentials;
  } catch {
    return null;
  }
}

async function endRoom(session: SessionState): Promise<void> {
  await fetch(`${session.backendUrl}/v1/rooms/${encodeURIComponent(session.roomId)}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${session.hostToken}` },
  }).catch(() => undefined);
}

async function injectPlayerAdapter(tabId: number): Promise<void> {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['content/content-script.js'],
  });
}

async function getTabStreamId(tabId: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (streamId) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
      } else if (!streamId) {
        reject(new Error('Chrome did not return a tab capture stream ID'));
      } else {
        resolve(streamId);
      }
    });
  });
}

async function startCapture(tabId: number, rawBackendUrl: string): Promise<SessionState> {
  await ensureSessionStateReady();
  const backendUrl = normalizeBackendUrl(rawBackendUrl);
  const originPattern = `${new URL(backendUrl).origin}/*`;
  if (!(await chrome.permissions.contains({ origins: [originPattern] }))) {
    throw new Error('Backend origin permission was not granted');
  }

  const existingGeneration = sessionState.capture();
  if (existingGeneration) await stopCapture(true, existingGeneration);

  const createResponse = await fetch(`${backendUrl}/v1/rooms`, { method: 'POST' });
  if (!createResponse.ok) throw new Error(`Room creation failed (${createResponse.status})`);
  const room = (await createResponse.json()) as CreateRoomResponse;

  const provisional: SessionState = {
    roomId: room.roomId,
    sessionNonce: crypto.randomUUID(),
    hostToken: room.hostToken,
    inviteUrl: room.inviteUrl,
    androidInviteUrl: buildAndroidInviteUrl(room.inviteUrl, backendUrl),
    backendUrl,
    captureTabId: tabId,
  };

  let generation: SessionGeneration | null = null;
  try {
    const [streamId, turnCredentials] = await Promise.all([
      getTabStreamId(tabId),
      fetchTurnCredentials(backendUrl, room.roomId, room.hostToken),
    ]);
    await injectPlayerAdapter(tabId);
    await ensureOffscreenDocument();
    const initialSession: SessionState = {
      ...provisional,
      lastStatus: { type: 'CONNECTION_STATUS', status: 'capturing' },
      lastVoice: { ...DEFAULT_VOICE_STATUS },
    };
    generation = sessionState.begin(room.roomId);
    if (!(await sessionState.writeInitial(generation, initialSession))) {
      throw new Error('Unable to initialize sharing session');
    }
    await chrome.runtime.sendMessage({
      type: 'START_CAPTURE',
      sessionNonce: provisional.sessionNonce,
      streamId,
      roomId: room.roomId,
      hostToken: room.hostToken,
      backendUrl,
      turnCredentials,
    } satisfies OffscreenMessage);
    return provisional;
  } catch (error) {
    await endRoom(provisional);
    const invalidation = generation ? sessionState.invalidate(generation) : null;
    if (invalidation) {
      await sessionState.removeInvalidated(invalidation).catch(() => undefined);
      await closeOffscreenDocument().catch(() => undefined);
    }
    throw error;
  }
}

async function stopCapture(
  endActiveRoom: boolean,
  expectedGeneration?: SessionGeneration,
  expectedNonce?: string,
): Promise<void> {
  await ensureSessionStateReady();
  const expected = expectedGeneration ?? sessionState.capture();
  const session = expected ? await sessionState.read(expected) : null;
  if (expectedNonce !== undefined && session?.sessionNonce !== expectedNonce) return;
  const invalidation = sessionState.invalidate(expectedGeneration);
  if (!invalidation) return;
  await chrome.offscreen
    .hasDocument()
    .then(async (hasDocument) => {
      if (hasDocument && session) {
        await chrome.runtime.sendMessage({
          type: 'STOP_CAPTURE',
          sessionNonce: session.sessionNonce,
        } satisfies OffscreenMessage);
      }
    })
    .catch(() => undefined);
  await closeOffscreenDocument().catch(() => undefined);
  if (session && endActiveRoom) await endRoom(session);
  await sessionState.removeInvalidated(invalidation);
}

async function handleOffscreenMessage(
  message: FromOffscreenMessage,
  generation: SessionGeneration,
): Promise<void> {
  const sessionNonce = message.sessionNonce;
  if (message.type === 'CONNECTION_STATUS') {
    const status: ConnectionStatusMessage = {
      type: 'CONNECTION_STATUS',
      status: message.status,
      ...(message.error === undefined ? {} : { error: message.error }),
    };
    await sessionState.mergeMatching(generation, sessionNonce, (session) => ({
      ...session,
      lastStatus: status,
    }));
    return;
  }
  if (message.type === 'PLAYBACK_STATE') {
    await sessionState.mergeMatching(generation, sessionNonce, (session) => ({
      ...session,
      lastPlayback: message.state,
    }));
    return;
  }
  if (message.type === 'VOICE_STATUS') {
    const status: VoiceStatusMessage = {
      type: 'VOICE_STATUS',
      localPhase: message.localPhase,
      remoteEnabled: message.remoteEnabled,
      remoteMuted: message.remoteMuted,
      remoteVolume: message.remoteVolume,
      ...(message.error === undefined ? {} : { error: message.error }),
    };
    await sessionState.mergeMatching(generation, sessionNonce, (session) => ({
      ...session,
      lastVoice: status,
    }));
    return;
  }
  if (message.type === 'PLAYBACK_COMMAND') {
    const session = await sessionState.readMatching(generation, sessionNonce);
    if (!session) return;
    const command: PlaybackCommandMessage = { type: 'PLAYBACK_COMMAND', command: message.command };
    await chrome.tabs.sendMessage(session.captureTabId, command).catch(() => undefined);
    return;
  }
  if (message.type === 'CAPTURE_ENDED') {
    await lifecycleCommands.run(() => stopCapture(true, generation, sessionNonce));
  }
}

function enqueueOffscreenMessage(message: FromOffscreenMessage): void {
  if (typeof message.sessionNonce !== 'string') return;
  const receivedGeneration = sessionState.currentGeneration;
  const handling = offscreenMessageQueue.then(async () => {
    await ensureSessionStateReady();
    const generation = sessionState.capture(receivedGeneration);
    if (generation) await handleOffscreenMessage(message, generation);
  });
  offscreenMessageQueue = handling.catch(() => undefined);
}

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !message || typeof message !== 'object') return;
  const typed = message as { type?: string };

  if (sender.tab && (typed.type === 'PLAYBACK_STATE_FROM_CONTENT' || typed.type === 'PLAYER_AVAILABILITY')) {
    sendToOffscreen(message as FromContentMessage).catch(() => undefined);
    return;
  }

  if (sender.url === OFFSCREEN_URL) {
    enqueueOffscreenMessage(message as FromOffscreenMessage);
    return;
  }

  if (typed.type === 'GET_SESSION') {
    getSession().then(sendResponse).catch(() => sendResponse(null));
    return true;
  }

  if (typed.type === 'START_SHARING') {
    const request = message as { type: string; tabId?: unknown; backendUrl?: unknown };
    if (!Number.isInteger(request.tabId) || typeof request.backendUrl !== 'string') {
      sendResponse({ ok: false, error: 'Invalid start request' } satisfies StartSharingResponse);
      return;
    }
    lifecycleCommands
      .run(() => startCapture(request.tabId as number, request.backendUrl as string))
      .then((session) =>
        sendResponse({ ok: true, inviteUrl: session.androidInviteUrl } satisfies StartSharingResponse),
      )
      .catch((error: unknown) =>
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : 'Unable to start capture',
        } satisfies StartSharingResponse),
      );
    return true;
  }

  if (typed.type === 'STOP_SHARING') {
    lifecycleCommands
      .run(() => stopCapture(true))
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (typed.type === 'SET_HOST_VOICE') {
    const request = message as { action?: unknown; sessionNonce?: unknown };
    const action = request.action;
    const sessionNonce = request.sessionNonce;
    if (action !== 'enable' && action !== 'mute' && action !== 'unmute' && action !== 'disable') {
      sendResponse({ ok: false });
      return;
    }
    if (typeof sessionNonce !== 'string') {
      sendResponse({ ok: false });
      return;
    }
    sendVoiceControlToExistingOffscreen({ type: 'SET_HOST_VOICE', action, sessionNonce })
      .then((ok) => sendResponse({ ok }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (typed.type === 'SET_VIEWER_VOICE_VOLUME') {
    const request = message as { volume?: unknown; sessionNonce?: unknown };
    const volume = request.volume;
    const sessionNonce = request.sessionNonce;
    if (typeof volume !== 'number' || !Number.isFinite(volume) || volume < 0 || volume > 1) {
      sendResponse({ ok: false });
      return;
    }
    if (typeof sessionNonce !== 'string') {
      sendResponse({ ok: false });
      return;
    }
    sendVoiceControlToExistingOffscreen({ type: 'SET_VIEWER_VOICE_VOLUME', volume, sessionNonce })
      .then((ok) => sendResponse({ ok }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void lifecycleCommands
    .run(async () => {
      await ensureSessionStateReady();
      const generation = sessionState.capture();
      if (!generation) return;
      const session = await sessionState.read(generation);
      if (session?.captureTabId === tabId) {
        await stopCapture(true, generation, session.sessionNonce);
      }
    })
    .catch(() => undefined);
});
