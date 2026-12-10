import { describe, expect, it } from 'vitest';
import {
  buildAndroidInviteUrl,
  normalizeBackendUrl,
  parseServerMessage,
  PlaybackStateSequencer,
} from '../src/protocol.js';

const TOKEN = 't'.repeat(43);
const ROOM_ID = '123e4567-e89b-42d3-a456-426614174000';

describe('extension protocol helpers', () => {
  it('builds an Android deep link with the room token only in the fragment', () => {
    const result = new URL(
      buildAndroidInviteUrl(
        `https://watch.example/join/${ROOM_ID}#token=${TOKEN}`,
        'https://control.example/base/',
      ),
    );

    expect(result.protocol).toBe('watchtogether:');
    expect(result.host).toBe('join');
    expect(result.searchParams.get('backend')).toBe('https://control.example/base');
    expect(result.searchParams.get('room')).toBe(ROOM_ID);
    expect(result.searchParams.has('token')).toBe(false);
    expect(new URLSearchParams(result.hash.slice(1)).get('token')).toBe(TOKEN);
  });

  it('rejects unsafe backend URLs', () => {
    expect(normalizeBackendUrl('http://localhost:3000/')).toBe('http://localhost:3000');
    expect(() => normalizeBackendUrl('ws://localhost:3000')).toThrow(/HTTP/);
    expect(() => normalizeBackendUrl('https://user:pass@example.com')).toThrow(/credentials/);
    expect(() => normalizeBackendUrl('https://example.com?token=nope')).toThrow(/query/);
  });

  it('parses a schema-valid server role-stamped voice state message', () => {
    const message = {
      protocolVersion: 1,
      eventId: '123e4567-e89b-42d3-a456-426614174001',
      sentAt: '2026-12-09T05:00:00.000Z',
      type: 'voice.state',
      payload: { from: 'viewer', enabled: true, muted: false },
    };

    expect(parseServerMessage(JSON.stringify(message))).toEqual(message);
  });

  it.each([
    ['non-UUID event ID', { eventId: 'spoofed-event' }],
    ['non-canonical timestamp', { sentAt: 'yesterday' }],
    ['extra envelope key', { injected: true }],
  ])('rejects %s', (_name, override) => {
    const message = {
      protocolVersion: 1,
      eventId: '123e4567-e89b-42d3-a456-426614174001',
      sentAt: '2026-12-09T05:00:00.000Z',
      type: 'voice.state',
      payload: { from: 'viewer', enabled: true, muted: false },
      ...override,
    };

    expect(() => parseServerMessage(JSON.stringify(message))).toThrow('Invalid server message');
  });

  it.each([
    ['spoofed role', { from: 'admin', enabled: true, muted: false }],
    ['wrong boolean type', { from: 'viewer', enabled: 'true', muted: false }],
    ['extra payload key', { from: 'viewer', enabled: true, muted: false, gain: 1 }],
    ['disabled-muted invariant', { from: 'viewer', enabled: false, muted: true }],
  ])('rejects voice payload with %s', (_name, payload) => {
    const message = {
      protocolVersion: 1,
      eventId: '123e4567-e89b-42d3-a456-426614174001',
      sentAt: '2026-12-09T05:00:00.000Z',
      type: 'voice.state',
      payload,
    };

    expect(() => parseServerMessage(JSON.stringify(message))).toThrow('Invalid server message');
  });

  it('serializes rapid playback observations into exact sequential revisions', () => {
    const sequencer = new PlaybackStateSequencer();
    const first = sequencer.enqueue(
      { status: 'playing', positionMs: 0, durationMs: 10_000, sourceKind: 'chrome-tab' },
      new Date('2026-12-04T00:00:00.000Z'),
    );
    const queued = sequencer.enqueue(
      { status: 'paused', positionMs: 2_000, durationMs: 10_000, sourceKind: 'chrome-tab' },
      new Date('2026-12-04T00:00:01.000Z'),
    );

    expect(first?.revision).toBe(1);
    expect(queued).toBeNull();

    const second = sequencer.acknowledge(first!, new Date('2026-12-04T00:00:02.000Z'));
    expect(second).toMatchObject({ revision: 2, status: 'paused', positionMs: 2_000 });
  });
});
