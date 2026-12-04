export type EventDirection = 'system' | 'in' | 'out';

export interface EventLogItem {
  id: string;
  at: string;
  direction: EventDirection;
  type: string;
  summary: string;
  details?: unknown;
}

const MAX_EVENT_ITEMS = 200;

export function appendEvent(
  events: readonly EventLogItem[],
  item: EventLogItem,
): EventLogItem[] {
  return [...events, item].slice(-MAX_EVENT_ITEMS);
}

export function redactEventDetails(type: string, details: unknown): unknown {
  if (type !== 'session.authenticate') return details;
  return { token: '[redacted]' };
}

export function summarizeEvent(type: string, details: unknown): string {
  if (!details || typeof details !== 'object') return type;
  const payload = details as Record<string, unknown>;
  if (type === 'chat.send' || type === 'chat.message') {
    const text = typeof payload.text === 'string' ? payload.text : '';
    return text.length > 54 ? `${text.slice(0, 51)}…` : text;
  }
  if (type.startsWith('signal.')) return `${type.replace('signal.', '')} probe`;
  if (type === 'playback.command') {
    const command = payload.command;
    if (command && typeof command === 'object' && 'action' in command) {
      return String((command as Record<string, unknown>).action ?? 'command');
    }
    return String(payload.action ?? 'command');
  }
  if (type === 'playback.state') return `rev ${String(payload.revision ?? '?')} · ${String(payload.status ?? '?')}`;
  if (type === 'error.protocol') return `${String(payload.code ?? 'ERROR')} · ${String(payload.message ?? '')}`;
  return type;
}
