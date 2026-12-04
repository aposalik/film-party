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
}
