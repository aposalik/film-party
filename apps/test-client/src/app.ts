import type {
  ActorRole,
  PlaybackCommand,
  PlaybackState,
  ServerMessage,
} from '@watch-together/protocol';
import {
  appendEvent,
  redactEventDetails,
  summarizeEvent,
  type EventDirection,
  type EventLogItem,
} from './event-log.js';
import {
  applyCommand,
  INITIAL_PLAYBACK_STATE,
  PlaybackAutoApplyQueue,
  withPlaybackDefaults,
} from './playback.js';
import {
  ControlPlaneClient,
  roleLabel,
  type ClientMessageType,
  type ClientPayload,
} from './protocol-client.js';
import {
  buildViewerHarnessUrl,
  readViewerBootstrap,
  scrubCredentialFragment,
} from './session-link.js';

interface CreateRoomResponse {
  roomId: string;
  hostToken: string;
  inviteUrl: string;
  inviteExpiresAt: string;
}

interface JoinRoomResponse {
  roomId: string;
  viewerToken: string;
  actorId: string;
}

interface ChatItem {
  messageId: string;
  from: ActorRole;
  text: string;
  createdAt: string;
}

type ConnectionState = 'connecting' | 'open' | 'closed' | 'error';
type PlaybackStatus = PlaybackState['status'];
type SourceKind = NonNullable<PlaybackState['sourceKind']>;

const pageUrl = new URL(window.location.href);
const role: ActorRole = pageUrl.searchParams.get('role') === 'viewer' ? 'viewer' : 'host';
document.documentElement.dataset.role = role;

const elements = {
  serverDot: byId<HTMLElement>('server-dot'),
  serverStatus: byId<HTMLElement>('server-status'),
  socketDot: byId<HTMLElement>('socket-dot'),
  socketStatus: byId<HTMLElement>('socket-status'),
  roleChip: byId<HTMLElement>('role-chip'),
  clock: byId<HTMLElement>('clock'),
  hostBoot: byId<HTMLElement>('host-boot'),
  viewerBoot: byId<HTMLElement>('viewer-boot'),
  viewerBootCopy: byId<HTMLElement>('viewer-boot-copy'),
  roomControls: byId<HTMLElement>('room-controls'),
  roomId: byId<HTMLButtonElement>('room-id'),
  createRoom: byId<HTMLButtonElement>('create-room'),
  openViewer: byId<HTMLButtonElement>('open-viewer'),
  copyViewerLink: byId<HTMLButtonElement>('copy-viewer-link'),
  reconnect: byId<HTMLButtonElement>('reconnect'),
  endRoom: byId<HTMLButtonElement>('end-room'),
  announce: byId<HTMLElement>('announce'),
  presenceLabel: byId<HTMLElement>('presence-label'),
  hostNode: byId<HTMLElement>('host-node'),
  viewerNode: byId<HTMLElement>('viewer-node'),
  hostPresence: byId<HTMLElement>('host-presence'),
  viewerPresence: byId<HTMLElement>('viewer-presence'),
  signalCount: byId<HTMLElement>('signal-count'),
  lastSignal: byId<HTMLElement>('last-signal'),
  playbackRevision: byId<HTMLElement>('playback-revision'),
  playbackGlyph: byId<HTMLElement>('playback-glyph'),
  playbackStatus: byId<HTMLElement>('playback-status'),
  playbackSource: byId<HTMLElement>('playback-source'),
  positionReadout: byId<HTMLElement>('position-readout'),
  durationReadout: byId<HTMLElement>('duration-readout'),
  seekTarget: byId<HTMLInputElement>('seek-target'),
  stateForm: byId<HTMLFormElement>('state-form'),
  stateStatus: byId<HTMLSelectElement>('state-status'),
  stateSource: byId<HTMLSelectElement>('state-source'),
  statePosition: byId<HTMLInputElement>('state-position'),
  stateDuration: byId<HTMLInputElement>('state-duration'),
  autoApply: byId<HTMLInputElement>('auto-apply'),
  chatCount: byId<HTMLElement>('chat-count'),
  chatStream: byId<HTMLOListElement>('chat-stream'),
  chatForm: byId<HTMLFormElement>('chat-form'),
  chatInput: byId<HTMLInputElement>('chat-input'),
  eventFilter: byId<HTMLSelectElement>('event-filter'),
  eventConsole: byId<HTMLElement>('event-console'),
  copyTrace: byId<HTMLButtonElement>('copy-trace'),
  clearEvents: byId<HTMLButtonElement>('clear-events'),
};

let roomId: string | null = null;
let credential: string | null = null;
let viewerHarnessUrl: string | null = null;
let connectionState: ConnectionState = 'closed';
let authenticated = false;
let roomEnded = false;
let presence = { hostConnected: false, viewerConnected: false };
let playback: PlaybackState = { ...INITIAL_PLAYBACK_STATE };
const autoApplyQueue = new PlaybackAutoApplyQueue(playback);
let events: EventLogItem[] = [];
let chats: ChatItem[] = [];
let signalReceived = 0;

const client = new ControlPlaneClient(new URL(window.location.origin), {
  onConnection: (state) => {
    connectionState = state;
    if (state !== 'open') {
      authenticated = false;
      autoApplyQueue.clear(playback);
    }
    renderConnection();
    renderControls();
    if (state === 'open') {
      announce('Socket open. Authenticating the role credential…');
    } else if (state === 'closed' && !roomEnded) {
      announce('Socket closed. Use reconnect to restore the session.', 'error');
    }
    addEvent('system', `socket.${state}`, { state });
  },
  onMessage: (message) => handleServerMessage(message),
  onOutbound: (message) => {
    addEvent('out', message.type, redactEventDetails(message.type, message.payload));
  },
  onClose: (code, reason) => {
    addEvent('system', 'socket.close', { code, reason: reason || 'No reason' });
  },
});

initialize();

async function initialize(): Promise<void> {
  elements.roleChip.textContent = roleLabel(role);
  elements.hostBoot.hidden = role !== 'host';
  elements.viewerBoot.hidden = role !== 'viewer';
  renderPlayback();
  renderPresence();
  renderConnection();
  renderControls();
  tickClock();
  window.setInterval(tickClock, 1_000);
  await checkHealth();

  if (role === 'viewer') {
    const bootstrap = readViewerBootstrap(pageUrl);
    history.replaceState(null, '', scrubCredentialFragment(pageUrl));
    if (!bootstrap) {
      elements.viewerBootCopy.textContent = 'Invite URL is missing a valid room or fragment credential.';
      announce('Viewer bootstrap failed. Open this tab from the host console.', 'error');
      addEvent('system', 'viewer.bootstrap.invalid', {});
      return;
    }
    roomId = bootstrap.roomId;
    renderRoom();
    announce('Invite accepted from the URL fragment. Joining room…');
    addEvent('system', 'viewer.bootstrap.accepted', { roomId: compactRoomId(roomId) });
    try {
      const joined = await api<JoinRoomResponse>('/v1/rooms/join', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ roomId, inviteToken: bootstrap.inviteToken }),
      });
      credential = joined.viewerToken;
      elements.viewerBoot.hidden = true;
      elements.roomControls.hidden = false;
      announce('Viewer role joined. Opening authenticated socket…', 'ok');
      addEvent('system', 'room.joined', { roomId: compactRoomId(joined.roomId) });
      connect();
    } catch (error) {
      elements.viewerBootCopy.textContent = describeError(error);
      announce(`Join failed: ${describeError(error)}`, 'error');
      addEvent('system', 'room.join.failed', { message: describeError(error) });
    }
  }
}

async function checkHealth(): Promise<void> {
  elements.serverStatus.textContent = 'CHECKING';
  elements.serverDot.dataset.state = 'busy';
  try {
    const health = await api<{ status: string; protocolVersion: number }>('/health');
    if (health.status !== 'ok' || health.protocolVersion !== 1) throw new Error('Unexpected health payload');
    elements.serverStatus.textContent = 'ONLINE / V1';
    elements.serverDot.dataset.state = 'ok';
    addEvent('system', 'server.health', health);
  } catch (error) {
    elements.serverStatus.textContent = 'UNREACHABLE';
    elements.serverDot.dataset.state = 'error';
    announce(`Backend unavailable: ${describeError(error)}`, 'error');
    addEvent('system', 'server.health.failed', { message: describeError(error) });
  }
}

elements.createRoom.addEventListener('click', async () => {
  elements.createRoom.disabled = true;
  announce('Creating room and issuing in-memory credentials…');
  try {
    const created = await api<CreateRoomResponse>('/v1/rooms', { method: 'POST' });
    roomId = created.roomId;
    credential = created.hostToken;
    viewerHarnessUrl = buildViewerHarnessUrl(new URL(window.location.href), created.inviteUrl);
    roomEnded = false;
    elements.hostBoot.hidden = true;
    elements.roomControls.hidden = false;
    renderRoom();
    addEvent('system', 'room.created', {
      roomId: compactRoomId(created.roomId),
      inviteExpiresAt: created.inviteExpiresAt,
    });
    announce('Room created. Launch the viewer tab or copy its one-time invite.', 'ok');
    connect();
  } catch (error) {
    announce(`Create failed: ${describeError(error)}`, 'error');
    addEvent('system', 'room.create.failed', { message: describeError(error) });
  } finally {
    elements.createRoom.disabled = false;
  }
});

elements.openViewer.addEventListener('click', () => {
  if (!viewerHarnessUrl) return;
  window.open(viewerHarnessUrl, '_blank', 'noopener,noreferrer');
  announce('Viewer tab requested. If it did not open, allow popups or copy the invite.', 'ok');
  addEvent('system', 'viewer.tab.open', { requested: true });
});

elements.copyViewerLink.addEventListener('click', async () => {
  if (!viewerHarnessUrl) return;
  try {
    await navigator.clipboard.writeText(viewerHarnessUrl);
    announce('Invite copied. The clipboard now temporarily contains a credential.', 'ok');
    addEvent('system', 'viewer.invite.copied', { containsCredential: true });
  } catch {
    announce('Clipboard access was denied by the browser.', 'error');
  }
});

elements.roomId.addEventListener('click', async () => {
  if (!roomId) return;
  try {
    await navigator.clipboard.writeText(roomId);
    announce('Room ID copied. No credential was included.', 'ok');
  } catch {
    announce('Clipboard access was denied by the browser.', 'error');
  }
});

elements.reconnect.addEventListener('click', () => connect());

elements.endRoom.addEventListener('click', async () => {
  if (role !== 'host' || !roomId || !credential || roomEnded) return;
  elements.endRoom.disabled = true;
  announce('Ending room and closing both role sockets…');
  addEvent('system', 'room.end.requested', { roomId: compactRoomId(roomId) });
  try {
    await api<void>(`/v1/rooms/${encodeURIComponent(roomId)}`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${credential}` },
    });
    roomEnded = true;
    announce('Room ended by host.', 'ok');
    renderControls();
  } catch (error) {
    announce(`End room failed: ${describeError(error)}`, 'error');
    elements.endRoom.disabled = false;
  }
});

for (const button of document.querySelectorAll<HTMLButtonElement>('[data-signal]')) {
  button.addEventListener('click', () => {
    const signal = button.dataset.signal;
    if (signal === 'offer' || signal === 'answer') {
      const sdp = createProbeSdp(signal);
      send(`signal.${signal}`, { sdp });
      elements.lastSignal.textContent = `TX ${signal.toUpperCase()} · ${sdp.length} bytes`;
    } else if (signal === 'ice') {
      const candidate = `candidate:1 1 UDP 2122260223 192.0.2.1 54321 typ host generation 0 x-probe-${crypto.randomUUID()}`;
      send('signal.ice', { candidate, sdpMid: '0', sdpMLineIndex: 0 });
      elements.lastSignal.textContent = `TX ICE · ${candidate.length} bytes`;
    }
  });
}

for (const button of document.querySelectorAll<HTMLButtonElement>('[data-command]')) {
  button.addEventListener('click', () => {
    if (role !== 'viewer') return;
    const action = button.dataset.command;
    if (action === 'play' || action === 'pause') {
      const command: PlaybackCommand = {
        commandId: crypto.randomUUID(),
        baseRevision: playback.revision,
        action,
      };
      send('playback.command', command);
    } else if (action === 'seek') {
      const command: PlaybackCommand = {
        commandId: crypto.randomUUID(),
        baseRevision: playback.revision,
        action: 'seek',
        targetPositionMs: nonNegativeInteger(elements.seekTarget.value),
      };
      send('playback.command', command);
    }
  });
}

elements.stateForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (role !== 'host') return;
  const state: PlaybackState = {
    revision: playback.revision + 1,
    status: playbackStatus(elements.stateStatus.value),
    sourceKind: sourceKind(elements.stateSource.value),
    positionMs: nonNegativeInteger(elements.statePosition.value),
    durationMs: positiveIntegerOrNull(elements.stateDuration.value),
    updatedAt: new Date().toISOString(),
  };
  send('playback.state', state);
});

elements.chatForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const text = elements.chatInput.value.trim();
  if (!text) return;
  if (send('chat.send', { text })) elements.chatInput.value = '';
});

elements.eventFilter.addEventListener('change', renderEvents);
elements.clearEvents.addEventListener('click', () => {
  events = [];
  renderEvents();
});
elements.copyTrace.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(JSON.stringify(events, null, 2));
    announce('Redacted event trace copied.', 'ok');
  } catch {
    announce('Clipboard access was denied by the browser.', 'error');
  }
});

function connect(): void {
  if (!roomId || !credential || roomEnded) {
    announce('No active room credential is available for reconnect.', 'error');
    return;
  }
  client.connect(roomId, credential);
}

function send<Type extends ClientMessageType>(type: Type, payload: ClientPayload<Type>): boolean {
  const sent = client.send(type, payload);
  if (!sent) announce('Socket is not authenticated and ready.', 'error');
  return sent;
}

function scheduleAutoApply(
  state: PlaybackState,
  source: PlaybackCommand['action'] | 'queued' | 'reconciled',
): void {
  window.setTimeout(() => send('playback.state', state), 80);
  addEvent('system', 'playback.command.auto-apply', {
    source,
    nextRevision: state.revision,
  });
}

function handleServerMessage(message: ServerMessage): void {
  addEvent('in', message.type, message.payload);
  switch (message.type) {
    case 'session.authenticated':
      authenticated = true;
      announce(`${roleLabel(message.payload.role)} authenticated.`, 'ok');
      renderConnection();
      renderControls();
      return;
    case 'presence.snapshot':
      presence = { ...message.payload };
      renderPresence();
      return;
    case 'signal.offer':
    case 'signal.answer':
      signalReceived += 1;
      elements.signalCount.textContent = `${signalReceived} RX`;
      elements.lastSignal.textContent = `RX ${message.type.replace('signal.', '').toUpperCase()} FROM ${message.payload.from.toUpperCase()} · ${message.payload.sdp.length} bytes`;
      return;
    case 'signal.ice':
      signalReceived += 1;
      elements.signalCount.textContent = `${signalReceived} RX`;
      elements.lastSignal.textContent = `RX ICE FROM ${message.payload.from.toUpperCase()} · ${message.payload.candidate.length} bytes`;
      return;
    case 'chat.message':
      chats = [...chats, { ...message.payload }].slice(-100);
      renderChat();
      return;
    case 'playback.command':
      if (role === 'host' && elements.autoApply.checked) {
        const next = autoApplyQueue.enqueue(message.payload.command, new Date());
        if (next) scheduleAutoApply(next, message.payload.command.action);
      }
      return;
    case 'playback.state': {
      playback = { ...message.payload };
      const next = autoApplyQueue.acknowledge(playback, new Date());
      if (next) scheduleAutoApply(next, 'queued');
      renderPlayback();
      return;
    }
    case 'error.protocol':
      if (message.payload.currentState) {
        playback = { ...message.payload.currentState };
        const retry = autoApplyQueue.reconcile(playback, new Date());
        if (retry) scheduleAutoApply(retry, 'reconciled');
        renderPlayback();
      }
      announce(`${message.payload.code}: ${message.payload.message}`, 'error');
      return;
    case 'room.ended':
      roomEnded = true;
      authenticated = false;
      announce(`Room ended: ${message.payload.reason}.`, 'error');
      renderControls();
      return;
  }
}

function renderConnection(): void {
  const labels: Record<ConnectionState, string> = {
    connecting: 'CONNECTING',
    open: authenticated ? 'AUTHENTICATED' : 'AUTHENTICATING',
    closed: 'OFFLINE',
    error: 'ERROR',
  };
  elements.socketStatus.textContent = labels[connectionState];
  elements.socketDot.dataset.state =
    connectionState === 'open' ? (authenticated ? 'ok' : 'busy') : connectionState === 'connecting' ? 'busy' : connectionState === 'error' ? 'error' : '';
}

function renderRoom(): void {
  elements.roomId.textContent = roomId ?? '—';
  elements.roomControls.hidden = !roomId;
  elements.presenceLabel.textContent = roomId ? compactRoomId(roomId) : 'NO ROOM';
}

function renderPresence(): void {
  elements.hostNode.dataset.online = String(presence.hostConnected);
  elements.viewerNode.dataset.online = String(presence.viewerConnected);
  elements.hostPresence.textContent = presence.hostConnected ? 'CONNECTED' : 'DISCONNECTED';
  elements.viewerPresence.textContent = presence.viewerConnected ? 'CONNECTED' : 'DISCONNECTED';
}

function renderPlayback(): void {
  elements.playbackRevision.textContent = `REV ${playback.revision}`;
  elements.playbackStatus.textContent = playback.status.toUpperCase();
  elements.playbackSource.textContent = playback.sourceKind?.toUpperCase() ?? 'NO SOURCE';
  elements.positionReadout.textContent = formatTime(playback.positionMs);
  elements.durationReadout.textContent = `/ ${playback.durationMs === null ? '--:--' : formatTime(playback.durationMs)}`;
  elements.playbackGlyph.textContent =
    playback.status === 'playing' ? '▶' : playback.status === 'paused' ? 'Ⅱ' : playback.status === 'seeking' ? '↝' : playback.status === 'ended' ? '×' : '■';
  elements.stateStatus.value = playback.status;
  elements.stateSource.value = playback.sourceKind ?? '';
  elements.statePosition.value = String(playback.positionMs);
  elements.stateDuration.value = playback.durationMs === null ? '' : String(playback.durationMs);
}

function renderChat(): void {
  elements.chatCount.textContent = `${chats.length} MSG`;
  elements.chatStream.replaceChildren();
  if (chats.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'chat-empty';
    empty.textContent = 'Messages from both roles appear here.';
    elements.chatStream.append(empty);
    return;
  }
  for (const message of chats) {
    const item = document.createElement('li');
    item.dataset.from = message.from;
    const meta = document.createElement('div');
    meta.className = 'chat-meta';
    const from = document.createElement('span');
    from.textContent = message.from.toUpperCase();
    const at = document.createElement('time');
    at.dateTime = message.createdAt;
    at.textContent = new Date(message.createdAt).toLocaleTimeString([], { hour12: false });
    const text = document.createElement('div');
    text.className = 'chat-text';
    text.textContent = message.text;
    meta.append(from, at);
    item.append(meta, text);
    elements.chatStream.append(item);
  }
  elements.chatStream.scrollTop = elements.chatStream.scrollHeight;
}

function renderEvents(): void {
  const filter = elements.eventFilter.value;
  const visible = filter === 'all' ? events : events.filter((event) => event.direction === filter);
  elements.eventConsole.replaceChildren();
  if (visible.length === 0) {
    const empty = document.createElement('p');
    empty.className = 'console-empty';
    empty.textContent = 'No matching wire events.';
    elements.eventConsole.append(empty);
    return;
  }

  for (const event of visible.toReversed()) {
    const row = document.createElement('div');
    row.className = 'event-row';
    row.dataset.direction = event.direction;
    const time = document.createElement('time');
    time.className = 'event-time';
    time.textContent = event.at;
    const direction = document.createElement('span');
    direction.className = 'event-direction';
    direction.textContent = event.direction === 'in' ? 'RX' : event.direction === 'out' ? 'TX' : 'SYS';
    const type = document.createElement('span');
    type.className = 'event-type';
    type.textContent = event.type;
    const summary = document.createElement('span');
    summary.className = 'event-summary';
    summary.textContent = event.summary;
    row.append(time, direction, type, summary);

    if (event.details !== undefined) {
      const details = document.createElement('details');
      details.className = 'event-details';
      const label = document.createElement('summary');
      label.textContent = 'payload';
      const pre = document.createElement('pre');
      pre.textContent = JSON.stringify(event.details, null, 2);
      details.append(label, pre);
      row.append(details);
    }
    elements.eventConsole.append(row);
  }
}

function renderControls(): void {
  const ready = authenticated && !roomEnded;
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-signal], [data-command]')) {
    button.disabled = !ready;
  }
  for (const field of elements.stateForm.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>('input, select, button')) {
    field.disabled = !ready;
  }
  elements.chatInput.disabled = !ready;
  const chatButton = elements.chatForm.querySelector<HTMLButtonElement>('button');
  if (chatButton) chatButton.disabled = !ready;
  elements.reconnect.disabled = !roomId || !credential || roomEnded || connectionState === 'connecting';
  elements.endRoom.disabled = role !== 'host' || !roomId || !credential || roomEnded;
  elements.openViewer.disabled = !viewerHarnessUrl || roomEnded;
  elements.copyViewerLink.disabled = !viewerHarnessUrl || roomEnded;
}

function addEvent(direction: EventDirection, type: string, details?: unknown): void {
  const safeDetails = redactEventDetails(type, details);
  events = appendEvent(events, {
    id: crypto.randomUUID(),
    at: new Date().toLocaleTimeString([], { hour12: false }),
    direction,
    type,
    summary: summarizeEvent(type, safeDetails),
    ...(safeDetails === undefined ? {} : { details: safeDetails }),
  });
  renderEvents();
}

function announce(message: string, tone: 'neutral' | 'ok' | 'error' = 'neutral'): void {
  elements.announce.textContent = message;
  elements.announce.dataset.tone = tone;
}

async function api<Response>(path: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(path, init);
  if (!response.ok) {
    let code = `HTTP_${response.status}`;
    try {
      const body: unknown = await response.json();
      if (body && typeof body === 'object' && 'code' in body && typeof body.code === 'string') code = body.code;
    } catch {
      // Keep the status-only fallback.
    }
    throw new Error(code);
  }
  if (response.status === 204) return undefined as Response;
  return (await response.json()) as Response;
}

function createProbeSdp(kind: 'offer' | 'answer'): string {
  const id = crypto.randomUUID().replaceAll('-', '');
  return [
    'v=0',
    `o=- ${Date.now()} 2 IN IP4 127.0.0.1`,
    's=Watch Together Signal Lab',
    't=0 0',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    `a=x-test-probe:${kind}:${id}`,
  ].join('\r\n');
}

function playbackStatus(value: string): PlaybackStatus {
  if (value === 'idle' || value === 'playing' || value === 'paused' || value === 'seeking' || value === 'ended') return value;
  return 'idle';
}

function sourceKind(value: string): SourceKind | null {
  if (value === 'chrome-tab' || value === 'local-file') return value;
  return null;
}

function nonNegativeInteger(value: string): number {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
}

function positiveIntegerOrNull(value: string): number | null {
  if (value.trim() === '') return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function compactRoomId(value: string): string {
  return `${value.slice(0, 8)}…${value.slice(-4)}`;
}

function formatTime(milliseconds: number): string {
  const totalSeconds = Math.floor(milliseconds / 1_000);
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  return hours > 0
    ? `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
    : `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : 'UNKNOWN_ERROR';
}

function tickClock(): void {
  elements.clock.textContent = new Date().toLocaleTimeString([], { hour12: false });
}

function byId<ElementType extends HTMLElement>(id: string): ElementType {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element #${id}`);
  return element as ElementType;
}
