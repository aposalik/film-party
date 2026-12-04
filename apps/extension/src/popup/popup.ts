import { normalizeBackendUrl } from '../protocol.js';
import type { SessionState, StartSharingResponse } from '../types.js';

const statusEl = document.getElementById('status') as HTMLElement;
const backendInput = document.getElementById('backend-url') as HTMLInputElement;
const btnStart = document.getElementById('btn-start') as HTMLButtonElement;
const btnStop = document.getElementById('btn-stop') as HTMLButtonElement;
const btnCopy = document.getElementById('btn-copy') as HTMLButtonElement;
const inviteUrlEl = document.getElementById('invite-url') as HTMLDivElement;
const roomEl = document.getElementById('room-id') as HTMLElement;

let inviteUrl: string | null = null;

function setStatus(text: string, tone: 'neutral' | 'ok' | 'error' = 'neutral'): void {
  statusEl.textContent = text;
  statusEl.dataset['tone'] = tone;
}

function setSharingState(session: SessionState | null): void {
  const sharing = session !== null;
  inviteUrl = session?.androidInviteUrl ?? null;
  btnStart.hidden = sharing;
  btnStop.hidden = !sharing;
  btnCopy.hidden = !sharing;
  inviteUrlEl.hidden = !sharing;
  roomEl.hidden = !sharing;
  backendInput.disabled = sharing;
  if (session) {
    inviteUrlEl.textContent = session.androidInviteUrl;
    roomEl.textContent = `ROOM ${session.roomId.slice(0, 8)}…${session.roomId.slice(-4)}`;
    const status = session.lastStatus;
    setStatus(statusLabel(status), statusTone(status));
  } else {
    inviteUrlEl.textContent = '';
    roomEl.textContent = '';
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

chrome.runtime.onMessage.addListener((message: unknown) => {
  if (message && typeof message === 'object' && (message as { type?: string }).type === 'SESSION_UPDATED') {
    void loadSession();
  }
});
