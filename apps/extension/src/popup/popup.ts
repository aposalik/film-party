import { normalizeBackendUrl } from '../protocol.js';
import type { SessionState, StartSharingResponse } from '../types.js';

const statusEl = document.getElementById('status') as HTMLElement;
const backendInput = document.getElementById('backend-url') as HTMLInputElement;
const btnStart = document.getElementById('btn-start') as HTMLButtonElement;
const btnStop = document.getElementById('btn-stop') as HTMLButtonElement;
const btnCopy = document.getElementById('btn-copy') as HTMLButtonElement;
const inviteUrlEl = document.getElementById('invite-url') as HTMLDivElement;
const roomEl = document.getElementById('room-id') as HTMLElement;
const voiceSection = document.getElementById('voice-section') as HTMLElement;
const voiceStatusEl = document.getElementById('voice-status') as HTMLParagraphElement;
const micLiveEl = document.getElementById('mic-live') as HTMLSpanElement;
const btnVoiceEnable = document.getElementById('btn-voice-enable') as HTMLButtonElement;
const btnVoiceMute = document.getElementById('btn-voice-mute') as HTMLButtonElement;
const btnVoiceDisable = document.getElementById('btn-voice-disable') as HTMLButtonElement;
const remoteVoiceStatusEl = document.getElementById('remote-voice-status') as HTMLParagraphElement;
const remoteVolumeInput = document.getElementById('remote-voice-volume') as HTMLInputElement;
const remoteVolumeValue = document.getElementById('remote-volume-value') as HTMLSpanElement;

let inviteUrl: string | null = null;
let currentSession: SessionState | null = null;
let voiceActionPending = false;
let voiceActionFailed = false;

type HostVoiceAction = 'enable' | 'mute' | 'unmute' | 'disable';

const DEFAULT_VOICE_STATUS: NonNullable<SessionState['lastVoice']> = {
  type: 'VOICE_STATUS',
  localPhase: 'off',
  remoteEnabled: false,
  remoteMuted: false,
  remoteVolume: 1,
};

function setStatus(text: string, tone: 'neutral' | 'ok' | 'error' = 'neutral'): void {
  statusEl.textContent = text;
  statusEl.dataset['tone'] = tone;
}

function renderVoice(session: SessionState): void {
  const voice = session.lastVoice ?? DEFAULT_VOICE_STATUS;
  const phase = voice.localPhase;
  const busy = voiceActionPending || phase === 'requesting';
  const canEnable = phase === 'off' || phase === 'denied' || phase === 'unavailable';
  const canManage = phase === 'live' || phase === 'muted';
  const phaseLabels = {
    off: 'Microphone is off.',
    requesting: 'Requesting microphone permission…',
    live: 'Microphone live — the Android viewer can hear you.',
    muted: 'Microphone is muted.',
    denied: 'Microphone permission denied. Movie sharing continues.',
    unavailable: 'Microphone unavailable. Movie sharing continues.',
  } satisfies Record<typeof phase, string>;

  voiceStatusEl.textContent = voiceActionFailed
    ? 'Voice action could not be completed.'
    : phaseLabels[phase];
  voiceStatusEl.dataset['phase'] = phase;
  micLiveEl.hidden = phase !== 'live';

  btnVoiceEnable.hidden = !canEnable;
  btnVoiceMute.hidden = !canManage;
  btnVoiceDisable.hidden = !canManage;
  btnVoiceMute.textContent = phase === 'muted' ? 'UNMUTE MICROPHONE' : 'MUTE MICROPHONE';
  btnVoiceEnable.disabled = busy;
  btnVoiceMute.disabled = busy;
  btnVoiceDisable.disabled = busy;

  remoteVoiceStatusEl.textContent = !voice.remoteEnabled
    ? 'Android voice is off.'
    : voice.remoteMuted
      ? 'Android voice is muted.'
      : 'Android voice is live.';
  remoteVoiceStatusEl.dataset['muted'] = String(voice.remoteEnabled && voice.remoteMuted);
  remoteVolumeInput.value = String(voice.remoteVolume);
  remoteVolumeValue.textContent = `${Math.round(voice.remoteVolume * 100)}%`;
  remoteVolumeInput.disabled = busy || !voice.remoteEnabled;
}

function setSharingState(session: SessionState | null): void {
  currentSession = session;
  const sharing = session !== null;
  inviteUrl = session?.androidInviteUrl ?? null;
  btnStart.hidden = sharing;
  btnStop.hidden = !sharing;
  btnCopy.hidden = !sharing;
  inviteUrlEl.hidden = !sharing;
  roomEl.hidden = !sharing;
  voiceSection.hidden = !sharing;
  backendInput.disabled = sharing;
  if (session) {
    inviteUrlEl.textContent = session.androidInviteUrl;
    roomEl.textContent = `ROOM ${session.roomId.slice(0, 8)}…${session.roomId.slice(-4)}`;
    const status = session.lastStatus;
    setStatus(statusLabel(status), statusTone(status));
    renderVoice(session);
  } else {
    inviteUrlEl.textContent = '';
    roomEl.textContent = '';
    voiceActionFailed = false;
    setStatus('Ready to share the active tab.');
  }
}

function statusLabel(status: SessionState['lastStatus']): string {
  if (!status) return 'Capture starting…';
  const labels = {
    capturing: 'Tab capture started.',
    connecting: 'Connecting to control plane…',
    authenticated: 'Host authenticated.',
    'waiting-for-viewer': 'Waiting for Android viewer…',
    negotiating: 'Negotiating direct WebRTC / TURN fallback…',
    'peer-connected': 'Movie stream connected.',
    disconnected: 'Disconnected.',
    error: `Error: ${status.error ?? 'unknown'}`,
  } satisfies Record<NonNullable<SessionState['lastStatus']>['status'], string>;
  return labels[status.status];
}

function statusTone(status: SessionState['lastStatus']): 'neutral' | 'ok' | 'error' {
  if (!status) return 'neutral';
  if (status.status === 'peer-connected' || status.status === 'waiting-for-viewer') return 'ok';
  if (status.status === 'error' || status.status === 'disconnected') return 'error';
  return 'neutral';
}

async function loadSession(): Promise<void> {
  const session = await chrome.runtime.sendMessage({ type: 'GET_SESSION' }) as SessionState | null;
  setSharingState(session);
}

async function sendVoiceMessage(message: {
  type: 'SET_HOST_VOICE';
  action: HostVoiceAction;
} | {
  type: 'SET_VIEWER_VOICE_VOLUME';
  volume: number;
}): Promise<void> {
  const session = currentSession;
  if (!session || voiceActionPending) return;
  const sessionNonce = session.sessionNonce;
  voiceActionPending = true;
  voiceActionFailed = false;
  renderVoice(session);
  try {
    const response = await chrome.runtime.sendMessage({ ...message, sessionNonce }) as { ok?: unknown } | undefined;
    if (currentSession?.sessionNonce === sessionNonce) voiceActionFailed = response?.ok !== true;
  } catch {
    if (currentSession?.sessionNonce === sessionNonce) voiceActionFailed = true;
  }
  await loadSession().catch(() => undefined);
  voiceActionPending = false;
  if (currentSession?.sessionNonce === sessionNonce) {
    renderVoice(currentSession);
  } else {
    voiceActionFailed = false;
    if (currentSession) renderVoice(currentSession);
  }
}

void loadSession();

btnStart.addEventListener('click', async () => {
  btnStart.disabled = true;
  try {
    const backendUrl = normalizeBackendUrl(backendInput.value);
    const originPattern = `${new URL(backendUrl).origin}/*`;
    const granted = await chrome.permissions.request({ origins: [originPattern] });
    if (!granted) throw new Error('Backend permission was denied');

    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !tab.url || tab.url.startsWith('chrome://') || tab.url.startsWith('chrome-extension://')) {
      throw new Error('Open a normal web tab with a video first');
    }

    setStatus('Creating a private room and starting capture…');
    const response = await chrome.runtime.sendMessage({
      type: 'START_SHARING',
      tabId: tab.id,
      backendUrl,
    }) as StartSharingResponse;
    if (!response.ok) throw new Error(response.error ?? 'Unable to start sharing');
    await loadSession();
  } catch (error) {
    setStatus(error instanceof Error ? error.message : 'Unable to start sharing', 'error');
  } finally {
    btnStart.disabled = false;
  }
});

btnStop.addEventListener('click', async () => {
  btnStop.disabled = true;
  await chrome.runtime.sendMessage({ type: 'STOP_SHARING' }).catch(() => undefined);
  await loadSession();
  btnStop.disabled = false;
});

btnCopy.addEventListener('click', async () => {
  if (!inviteUrl) return;
  try {
    await navigator.clipboard.writeText(inviteUrl);
    setStatus('Android invite copied. It contains a one-time credential.', 'ok');
  } catch {
    setStatus('Clipboard permission was denied.', 'error');
  }
});

btnVoiceEnable.addEventListener('click', () => {
  void sendVoiceMessage({ type: 'SET_HOST_VOICE', action: 'enable' });
});

btnVoiceMute.addEventListener('click', () => {
  const action = currentSession?.lastVoice?.localPhase === 'muted' ? 'unmute' : 'mute';
  void sendVoiceMessage({ type: 'SET_HOST_VOICE', action });
});

btnVoiceDisable.addEventListener('click', () => {
  void sendVoiceMessage({ type: 'SET_HOST_VOICE', action: 'disable' });
});

remoteVolumeInput.addEventListener('change', () => {
  const volume = Number(remoteVolumeInput.value);
  if (!Number.isFinite(volume)) return;
  void sendVoiceMessage({
    type: 'SET_VIEWER_VOICE_VOLUME',
    volume: Math.min(1, Math.max(0, volume)),
  });
});

chrome.runtime.onMessage.addListener((message: unknown) => {
  if (message && typeof message === 'object' && (message as { type?: string }).type === 'SESSION_UPDATED') {
    void loadSession();
  }
});
