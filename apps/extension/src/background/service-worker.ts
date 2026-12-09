import { buildAndroidInviteUrl, normalizeBackendUrl } from '../protocol.js';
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
  if (!(await getSession())) return false;
  if (!(await chrome.offscreen.hasDocument())) return false;
  const response = (await chrome.runtime.sendMessage(message)) as { ok?: unknown } | undefined;
  return response?.ok === true;
}

async function getSession(): Promise<SessionState | null> {
  const result = await chrome.storage.session.get('session');
  return (result['session'] as SessionState | undefined) ?? null;
}

async function setSession(session: SessionState): Promise<void> {
  await chrome.storage.session.set({ session });
  await notifyPopup();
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
  const backendUrl = normalizeBackendUrl(rawBackendUrl);
  const originPattern = `${new URL(backendUrl).origin}/*`;
  if (!(await chrome.permissions.contains({ origins: [originPattern] }))) {
    throw new Error('Backend origin permission was not granted');
  }

  const existing = await getSession();
  if (existing) await stopCapture(true);

  const createResponse = await fetch(`${backendUrl}/v1/rooms`, { method: 'POST' });
  if (!createResponse.ok) throw new Error(`Room creation failed (${createResponse.status})`);
  const room = (await createResponse.json()) as CreateRoomResponse;

  const provisional: SessionState = {
    roomId: room.roomId,
    hostToken: room.hostToken,
    inviteUrl: room.inviteUrl,
    androidInviteUrl: buildAndroidInviteUrl(room.inviteUrl, backendUrl),
    backendUrl,
    captureTabId: tabId,
  };

  try {
    const [streamId, turnCredentials] = await Promise.all([
      getTabStreamId(tabId),
      fetchTurnCredentials(backendUrl, room.roomId, room.hostToken),
    ]);
    await injectPlayerAdapter(tabId);
    await ensureOffscreenDocument();
    await chrome.runtime.sendMessage({
      type: 'START_CAPTURE',
      streamId,
      roomId: room.roomId,
      hostToken: room.hostToken,
      backendUrl,
      turnCredentials,
    } satisfies OffscreenMessage);
    await setSession({
      ...provisional,
      lastStatus: { type: 'CONNECTION_STATUS', status: 'capturing' },
      lastVoice: { ...DEFAULT_VOICE_STATUS },
    });
    return provisional;
  } catch (error) {
    await endRoom(provisional);
    await chrome.storage.session.remove('session');
    await closeOffscreenDocument().catch(() => undefined);
    throw error;
  }
}

async function stopCapture(endActiveRoom: boolean): Promise<void> {
  const session = await getSession();
  await chrome.offscreen
    .hasDocument()
    .then(async (hasDocument) => {
      if (hasDocument) {
        await chrome.runtime.sendMessage({ type: 'STOP_CAPTURE' } satisfies OffscreenMessage);
      }
    })
    .catch(() => undefined);
  await closeOffscreenDocument().catch(() => undefined);
  if (session && endActiveRoom) await endRoom(session);
  await chrome.storage.session.remove('session');
  await notifyPopup();
}

async function handleOffscreenMessage(message: FromOffscreenMessage): Promise<void> {
  const session = await getSession();
  if (!session) return;

  if (message.type === 'CONNECTION_STATUS') {
    await setSession({ ...session, lastStatus: message });
    return;
  }
  if (message.type === 'PLAYBACK_STATE') {
    await setSession({ ...session, lastPlayback: message.state });
    return;
  }
  if (message.type === 'VOICE_STATUS') {
    await setSession({ ...session, lastVoice: message });
    return;
  }
  if (message.type === 'PLAYBACK_COMMAND') {
    await chrome.tabs.sendMessage(session.captureTabId, message satisfies PlaybackCommandMessage).catch(
      () => undefined,
    );
    return;
  }
  if (message.type === 'CAPTURE_ENDED') {
    await stopCapture(true);
  }
}

chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !message || typeof message !== 'object') return;
  const typed = message as { type?: string };

  if (sender.tab && (typed.type === 'PLAYBACK_STATE_FROM_CONTENT' || typed.type === 'PLAYER_AVAILABILITY')) {
    sendToOffscreen(message as FromContentMessage).catch(() => undefined);
    return;
  }

  if (sender.url === OFFSCREEN_URL) {
    handleOffscreenMessage(message as FromOffscreenMessage).catch(() => undefined);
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
    startCapture(request.tabId as number, request.backendUrl)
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
    stopCapture(true)
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (typed.type === 'SET_HOST_VOICE') {
    const action = (message as { action?: unknown }).action;
    if (action !== 'enable' && action !== 'mute' && action !== 'unmute' && action !== 'disable') {
      sendResponse({ ok: false });
      return;
    }
    sendVoiceControlToExistingOffscreen({ type: 'SET_HOST_VOICE', action })
      .then((ok) => sendResponse({ ok }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (typed.type === 'SET_VIEWER_VOICE_VOLUME') {
    const volume = (message as { volume?: unknown }).volume;
    if (typeof volume !== 'number' || !Number.isFinite(volume) || volume < 0 || volume > 1) {
      sendResponse({ ok: false });
      return;
    }
    sendVoiceControlToExistingOffscreen({ type: 'SET_VIEWER_VOICE_VOLUME', volume })
      .then((ok) => sendResponse({ ok }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  getSession()
    .then((session) => {
      if (session?.captureTabId === tabId) return stopCapture(true);
      return undefined;
    })
    .catch(() => undefined);
});
