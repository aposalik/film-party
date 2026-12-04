import type {
  ActorRole,
  ClientMessage,
  ServerMessage,
} from '@watch-together/protocol';

export type ClientMessageType = ClientMessage['type'];
export type ClientPayload<Type extends ClientMessageType> = Extract<
  ClientMessage,
  { type: Type }
>['payload'];

export interface ControlPlaneClientHandlers {
  onConnection(state: 'connecting' | 'open' | 'closed' | 'error'): void;
  onMessage(message: ServerMessage): void;
  onOutbound(message: ClientMessage): void;
  onClose(code: number, reason: string): void;
}

const SERVER_TYPES = new Set<ServerMessage['type']>([
  'session.authenticated',
  'presence.snapshot',
  'signal.offer',
  'signal.answer',
  'signal.ice',
  'playback.command',
  'playback.state',
  'chat.message',
  'room.ended',
  'error.protocol',
]);

export class ControlPlaneClient {
  #socket: WebSocket | null = null;

  constructor(
    private readonly baseUrl: URL,
    private readonly handlers: ControlPlaneClientHandlers,
  ) {}

  get isOpen(): boolean {
    return this.#socket?.readyState === WebSocket.OPEN;
  }

  connect(roomId: string, token: string): void {
    this.disconnect();
    const url = new URL(`/v1/rooms/${encodeURIComponent(roomId)}/socket`, this.baseUrl);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    this.handlers.onConnection('connecting');
    const socket = new WebSocket(url);
    this.#socket = socket;
    socket.addEventListener('open', () => {
      if (this.#socket !== socket) return;
      this.handlers.onConnection('open');
      this.send('session.authenticate', { token });
    });
    socket.addEventListener('message', (event) => {
      if (this.#socket !== socket || typeof event.data !== 'string') return;
      try {
        this.handlers.onMessage(parseServerMessage(event.data));
      } catch {
        this.handlers.onConnection('error');
        socket.close(4400, 'Invalid server message');
      }
    });
    socket.addEventListener('error', () => {
      if (this.#socket === socket) this.handlers.onConnection('error');
    });
    socket.addEventListener('close', (event) => {
      if (this.#socket !== socket) return;
      this.#socket = null;
      this.handlers.onConnection('closed');
      this.handlers.onClose(event.code, event.reason);
    });
  }

  send<Type extends ClientMessageType>(type: Type, payload: ClientPayload<Type>): boolean {
    if (!this.#socket || this.#socket.readyState !== WebSocket.OPEN) return false;
    const message = createClientMessage(type, payload);
    this.#socket.send(JSON.stringify(message));
    this.handlers.onOutbound(message);
    return true;
  }

  disconnect(): void {
    const socket = this.#socket;
    this.#socket = null;
    if (socket && socket.readyState < WebSocket.CLOSING) socket.close(1000, 'Client reset');
  }
}

export function createClientMessage<Type extends ClientMessageType>(
  type: Type,
  payload: ClientPayload<Type>,
): Extract<ClientMessage, { type: Type }> {
  return {
    protocolVersion: 1,
    eventId: crypto.randomUUID(),
    sentAt: new Date().toISOString(),
    type,
    payload,
  } as Extract<ClientMessage, { type: Type }>;
}

export function parseServerMessage(raw: string): ServerMessage {
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== 'object') throw new Error('Server message must be an object');
  const envelope = value as Record<string, unknown>;
  if (
    envelope.protocolVersion !== 1 ||
    typeof envelope.eventId !== 'string' ||
    typeof envelope.sentAt !== 'string' ||
    typeof envelope.type !== 'string' ||
    !SERVER_TYPES.has(envelope.type as ServerMessage['type']) ||
    !envelope.payload ||
    typeof envelope.payload !== 'object'
  ) {
    throw new Error('Server message envelope is invalid');
  }
  return value as ServerMessage;
}

export function roleLabel(role: ActorRole): string {
  return role === 'host' ? 'HOST / CONTROL' : 'VIEWER / REMOTE';
}
