import type { ActorRole, ServerMessage } from '@watch-together/protocol';
import { WebSocket } from 'ws';

/** Refuse new outbound data once ws has queued more than 1 MiB for a peer. */
export const MAX_OUTBOUND_BUFFER_BYTES = 1024 * 1024;

export interface PresenceSnapshot {
  hostConnected: boolean;
  viewerConnected: boolean;
}

type RoomConnections = Map<ActorRole, WebSocket>;

function isActive(socket: WebSocket): boolean {
  return socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING;
}

export class ConnectionRegistry {
  private readonly rooms = new Map<string, RoomConnections>();

  get roomCount(): number {
    return this.rooms.size;
  }

  claim(roomId: string, role: ActorRole, socket: WebSocket): boolean {
    const connections = this.rooms.get(roomId) ?? new Map<ActorRole, WebSocket>();
    const owner = connections.get(role);
    if (owner && isActive(owner)) return false;

    connections.set(role, socket);
    this.rooms.set(roomId, connections);
    return true;
  }

  release(roomId: string, role: ActorRole, socket: WebSocket): boolean {
    const connections = this.rooms.get(roomId);
    if (!connections || connections.get(role) !== socket) return false;

    connections.delete(role);
    if (connections.size === 0) this.rooms.delete(roomId);
    return true;
  }

  get(roomId: string, role: ActorRole): WebSocket | undefined {
    return this.rooms.get(roomId)?.get(role);
  }

  snapshot(roomId: string): PresenceSnapshot {
    const connections = this.rooms.get(roomId);
    const host = connections?.get('host');
    const viewer = connections?.get('viewer');
    return {
      hostConnected: host ? isActive(host) : false,
      viewerConnected: viewer ? isActive(viewer) : false,
    };
  }

  send(socket: WebSocket, message: ServerMessage): boolean {
    if (socket.readyState !== WebSocket.OPEN) return false;
    if (socket.bufferedAmount > MAX_OUTBOUND_BUFFER_BYTES) {
      try {
        socket.close(1013, 'Try again later');
      } catch {
        // The peer may already have transitioned to a terminal state.
      }
      return false;
    }

    try {
      socket.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  broadcast(roomId: string, message: ServerMessage): number {
    const connections = this.rooms.get(roomId);
    if (!connections) return 0;

    let sent = 0;
    for (const socket of connections.values()) {
      if (this.send(socket, message)) sent += 1;
    }
    return sent;
  }

  closeRoom(
    roomId: string,
    message: ServerMessage,
    closeCode = 1000,
    closeReason = 'Room ended',
  ): number {
    const connections = this.rooms.get(roomId);
    if (!connections) return 0;

    // Remove ownership first. Socket close callbacks then become stale releases
    // and cannot emit transient presence for a room that is already terminal.
    this.rooms.delete(roomId);
    for (const socket of connections.values()) {
      this.send(socket, message);
      this.#closeSafely(socket, closeCode, closeReason);
    }
    return connections.size;
  }

  closeAll(
    message: ServerMessage | ((roomId: string) => ServerMessage),
    closeCode = 1012,
    closeReason = 'Service restart',
  ): number {
    const rooms = [...this.rooms.entries()];
    this.rooms.clear();

    let closed = 0;
    for (const [roomId, connections] of rooms) {
      const roomMessage = typeof message === 'function' ? message(roomId) : message;
      for (const socket of connections.values()) {
        this.send(socket, roomMessage);
        this.#closeSafely(socket, closeCode, closeReason);
        closed += 1;
      }
    }
    return closed;
  }

  #closeSafely(socket: WebSocket, code: number, reason: string): void {
    if (socket.readyState !== WebSocket.OPEN && socket.readyState !== WebSocket.CONNECTING) return;
    try {
      socket.close(code, reason);
    } catch {
      try {
        socket.terminate();
      } catch {
        // The transport is already terminal.
      }
    }
  }
}
