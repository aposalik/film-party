import { randomUUID } from 'node:crypto';
import {
  ClientMessageSchema,
  ServerMessageSchema,
  type ClientMessage,
  type ServerMessage,
} from '@watch-together/protocol';
import type { FastifyInstance } from 'fastify';
import { WebSocket } from 'ws';
import { describe, expect, it } from 'vitest';
import { createTestApp, TEST_NOW } from './helpers/test-app.js';

type ServerMessageType = ServerMessage['type'];
type MessageOfType<Type extends ServerMessageType> = Extract<ServerMessage, { type: Type }>;

class MessageQueue {
  readonly #queued = new Map<ServerMessageType, ServerMessage[]>();
  readonly #waiters = new Map<
    ServerMessageType,
    Array<{ resolve: (message: ServerMessage) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>
  >();
  readonly #observed: ServerMessageType[] = [];
  readonly #onMessage: (data: WebSocket.RawData) => void;
  readonly #onClose: () => void;
  readonly #onError: (error: Error) => void;

  constructor(private readonly socket: WebSocket) {
    this.#onMessage = (data) => {
      let message: ServerMessage;
      try {
        message = ServerMessageSchema.parse(JSON.parse(data.toString()));
      } catch (error) {
        this.#rejectAll(error instanceof Error ? error : new Error('Invalid server message'));
        return;
      }

      this.#observed.push(message.type);
      const waiter = this.#waiters.get(message.type)?.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(message);
        return;
      }
      const queued = this.#queued.get(message.type) ?? [];
      queued.push(message);
      this.#queued.set(message.type, queued);
    };
    this.#onClose = () => this.#rejectAll(new Error('Socket closed while awaiting message'));
    this.#onError = (error) => this.#rejectAll(error);
    socket.on('message', this.#onMessage);
    socket.on('close', this.#onClose);
    socket.on('error', this.#onError);
  }

  next<Type extends ServerMessageType>(type: Type, timeoutMs = 750): Promise<MessageOfType<Type>> {
    const queued = this.#queued.get(type)?.shift();
    if (queued) return Promise.resolve(queued as MessageOfType<Type>);

    return new Promise<MessageOfType<Type>>((resolve, reject) => {
      const timer = setTimeout(() => {
        const waiters = this.#waiters.get(type);
        const index = waiters?.findIndex((waiter) => waiter.timer === timer) ?? -1;
        if (index >= 0) waiters?.splice(index, 1);
        reject(
          new Error(
            `Timed out awaiting ${type}; observed: ${this.#observed.join(', ') || 'none'}`,
          ),
        );
      }, timeoutMs);
      const waiters = this.#waiters.get(type) ?? [];
      waiters.push({
        resolve: (message) => resolve(message as MessageOfType<Type>),
        reject,
        timer,
      });
      this.#waiters.set(type, waiters);
    });
  }

  dispose(): void {
    this.socket.off('message', this.#onMessage);
    this.socket.off('close', this.#onClose);
    this.socket.off('error', this.#onError);
    this.#rejectAll(new Error('Message queue disposed'));
  }

  #rejectAll(error: Error): void {
    for (const waiters of this.#waiters.values()) {
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiter.reject(error);
      }
    }
    this.#waiters.clear();
  }
}

function send<Type extends ClientMessage['type']>(
  socket: WebSocket,
  type: Type,
  payload: Extract<ClientMessage, { type: Type }>['payload'],
): void {
  socket.send(
    JSON.stringify(
      ClientMessageSchema.parse({
        protocolVersion: 1,
        eventId: randomUUID(),
        sentAt: TEST_NOW.toISOString(),
        type,
        payload,
      }),
    ),
  );
}

async function connect(app: FastifyInstance, roomId: string): Promise<WebSocket> {
  if (!app.server.listening) await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP test address');
  const socket = new WebSocket(
    `ws://127.0.0.1:${address.port}/v1/rooms/${roomId}/socket`,
  );
  await new Promise<void>((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  return socket;
}

async function authenticate(
  socket: WebSocket,
  queue: MessageQueue,
  token: string,
): Promise<void> {
  send(socket, 'session.authenticate', { token });
  await queue.next('session.authenticated');
  await queue.next('presence.snapshot');
}

async function closeSocket(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return;
  await new Promise<void>((resolve) => {
    socket.once('close', () => resolve());
    socket.close();
  });
}

describe('control plane E2E', () => {
  it('relays signaling, chat, viewer commands, and authoritative host state between two clients', async () => {
    const app = await createTestApp();
    const sockets: WebSocket[] = [];
    const queues: MessageQueue[] = [];

    try {
      const createResponse = await app.inject({ method: 'POST', url: '/v1/rooms' });
      expect(createResponse.statusCode).toBe(201);
      const room = createResponse.json<{
        roomId: string;
        hostToken: string;
        inviteUrl: string;
      }>();
      const inviteToken = new URL(room.inviteUrl).hash.slice('#token='.length);
      const joinResponse = await app.inject({
        method: 'POST',
        url: '/v1/rooms/join',
        payload: { roomId: room.roomId, inviteToken },
      });
      expect(joinResponse.statusCode).toBe(200);
      const viewer = joinResponse.json<{ viewerToken: string }>();

      const hostSocket = await connect(app, room.roomId);
      sockets.push(hostSocket);
      const hostQueue = new MessageQueue(hostSocket);
      queues.push(hostQueue);
      await authenticate(hostSocket, hostQueue, room.hostToken);

      const viewerSocket = await connect(app, room.roomId);
      sockets.push(viewerSocket);
      const viewerQueue = new MessageQueue(viewerSocket);
      queues.push(viewerQueue);
      const hostConnectedPresence = hostQueue.next('presence.snapshot');
      await authenticate(viewerSocket, viewerQueue, viewer.viewerToken);
      expect((await hostConnectedPresence).payload).toEqual({
        hostConnected: true,
        viewerConnected: true,
      });

      send(viewerSocket, 'signal.offer', { sdp: 'viewer-offer-sdp' });
      expect(await hostQueue.next('signal.offer')).toMatchObject({
        payload: { from: 'viewer', sdp: 'viewer-offer-sdp' },
      });

      send(hostSocket, 'signal.answer', { sdp: 'host-answer-sdp' });
      expect(await viewerQueue.next('signal.answer')).toMatchObject({
        payload: { from: 'host', sdp: 'host-answer-sdp' },
      });

      send(viewerSocket, 'signal.ice', {
        candidate: 'viewer-ice',
        sdpMid: 'video',
        sdpMLineIndex: 0,
      });
      expect(await hostQueue.next('signal.ice')).toMatchObject({
        payload: {
          from: 'viewer',
          candidate: 'viewer-ice',
          sdpMid: 'video',
          sdpMLineIndex: 0,
        },
      });

      send(hostSocket, 'signal.ice', {
        candidate: 'host-ice',
        sdpMid: null,
        sdpMLineIndex: null,
      });
      expect(await viewerQueue.next('signal.ice')).toMatchObject({
        payload: {
          from: 'host',
          candidate: 'host-ice',
          sdpMid: null,
          sdpMLineIndex: null,
        },
      });

      const hostChatOnHost = hostQueue.next('chat.message');
      const hostChatOnViewer = viewerQueue.next('chat.message');
      send(hostSocket, 'chat.send', { text: '  hello from host  ' });
      expect((await hostChatOnHost).payload).toMatchObject({
        from: 'host',
        text: 'hello from host',
      });
      expect((await hostChatOnViewer).payload).toMatchObject({
        from: 'host',
        text: 'hello from host',
      });

      const viewerChatOnHost = hostQueue.next('chat.message');
      const viewerChatOnViewer = viewerQueue.next('chat.message');
      send(viewerSocket, 'chat.send', { text: 'hello from viewer' });
      expect((await viewerChatOnHost).payload).toMatchObject({
        from: 'viewer',
        text: 'hello from viewer',
      });
      expect((await viewerChatOnViewer).payload).toMatchObject({
        from: 'viewer',
        text: 'hello from viewer',
      });

      const commandId = randomUUID();
      send(viewerSocket, 'playback.command', {
        commandId,
        baseRevision: 0,
        action: 'play',
      });
      expect(await hostQueue.next('playback.command')).toMatchObject({
        payload: {
          from: 'viewer',
          command: { commandId, baseRevision: 0, action: 'play' },
        },
      });

      const state = {
        revision: 1,
        status: 'playing' as const,
        sourceKind: 'chrome-tab' as const,
        positionMs: 250,
        durationMs: 60_000,
        updatedAt: TEST_NOW.toISOString(),
      };
      const stateOnHost = hostQueue.next('playback.state');
      const stateOnViewer = viewerQueue.next('playback.state');
      send(hostSocket, 'playback.state', state);
      expect((await stateOnHost).payload).toEqual(state);
      expect((await stateOnViewer).payload).toEqual(state);
    } finally {
      for (const queue of queues) queue.dispose();
      await Promise.all(sockets.map(closeSocket));
      await app.close();
    }
  });
});
