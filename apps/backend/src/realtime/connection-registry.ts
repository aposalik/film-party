import type { ActorRole, ServerMessage } from '@watch-together/protocol';
import { WebSocket } from 'ws';

/** Refuse new outbound data once ws has queued more than 1 MiB for a peer. */
export const MAX_OUTBOUND_BUFFER_BYTES = 1024 * 1024;

export interface PresenceSnapshot {
  hostConnected: boolean;
  viewerConnected: boolean;
}

interface RoomConnections {
  readonly roles: Map<ActorRole, WebSocket>;
  readonly pending: Set<WebSocket>;
}

function isActive(socket: WebSocket): boolean {
  return socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING;
}

export class ConnectionRegistry {
  private readonly rooms = new Map<string, RoomConnections>();
  private readonly socketRooms = new WeakMap<WebSocket, string>();

  get roomCount(): number {
    return this.rooms.size;
  }

  trackPending(roomId: string, socket: WebSocket): boolean {
    const trackedRoom = this.socketRooms.get(socket);
    if (trackedRoom !== undefined) return trackedRoom === roomId;

    const connections = this.rooms.get(roomId) ?? {
      roles: new Map<ActorRole, WebSocket>(),
      pending: new Set<WebSocket>(),
    };
    connections.pending.add(socket);
    this.rooms.set(roomId, connections);
    this.socketRooms.set(socket, roomId);
    return true;
  }

  claim(roomId: string, role: ActorRole, socket: WebSocket): boolean {
    const connections = this.rooms.get(roomId);
    if (!connections?.pending.has(socket) || this.socketRooms.get(socket) !== roomId) {
      return false;
    }

    const owner = connections.roles.get(role);
    if (owner && isActive(owner)) return false;
    if (owner) this.socketRooms.delete(owner);

    connections.pending.delete(socket);
    connections.roles.set(role, socket);
    return true;
  }

  releasePending(roomId: string, socket: WebSocket): boolean {
    const connections = this.rooms.get(roomId);
    if (!connections?.pending.has(socket) || this.socketRooms.get(socket) !== roomId) {
      return false;
    }

    connections.pending.delete(socket);
    this.socketRooms.delete(socket);
    this.#deleteRoomIfEmpty(roomId, connections);
    return true;
  }

  release(roomId: string, role: ActorRole, socket: WebSocket): boolean {
    const connections = this.rooms.get(roomId);
    if (!connections || connections.roles.get(role) !== socket) return false;

    connections.roles.delete(role);
    this.socketRooms.delete(socket);
    this.#deleteRoomIfEmpty(roomId, connections);
    return true;
  }

  get(roomId: string, role: ActorRole): WebSocket | undefined {
    return this.rooms.get(roomId)?.roles.get(role);
  }

  snapshot(roomId: string): PresenceSnapshot {
    const connections = this.rooms.get(roomId);
    const host = connections?.roles.get('host');
    const viewer = connections?.roles.get('viewer');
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
    for (const socket of connections.roles.values()) {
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
    // and cannot authenticate late or emit presence for a terminal room.
    this.rooms.delete(roomId);
    const sockets = new Set([...connections.pending, ...connections.roles.values()]);
    for (const socket of sockets) this.socketRooms.delete(socket);

    // Pending sockets are not authenticated and must not receive room metadata.
    for (const socket of connections.roles.values()) this.send(socket, message);
    for (const socket of sockets) this.#closeSafely(socket, closeCode, closeReason);
    return sockets.size;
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
      const sockets = new Set([...connections.pending, ...connections.roles.values()]);
      for (const socket of sockets) this.socketRooms.delete(socket);
      for (const socket of connections.roles.values()) this.send(socket, roomMessage);
      for (const socket of sockets) {
        this.#closeSafely(socket, closeCode, closeReason);
        closed += 1;
      }
    }
    return closed;
  }

  #deleteRoomIfEmpty(roomId: string, connections: RoomConnections): void {
    if (connections.pending.size === 0 && connections.roles.size === 0) {
      this.rooms.delete(roomId);
    }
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
