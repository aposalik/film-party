import { describe, expect, it } from 'vitest';
import type { PlaybackCommand, PlaybackState } from '@watch-together/protocol';
import { appendEvent, redactEventDetails } from '../src/event-log.js';
import {
  applyCommand,
  PlaybackAutoApplyQueue,
  withPlaybackDefaults,
} from '../src/playback.js';
import { createClientMessage, parseServerMessage } from '../src/protocol-client.js';

const STATE: PlaybackState = {
  revision: 4,
  status: 'paused',
  sourceKind: 'chrome-tab',
  positionMs: 12_000,
  durationMs: 60_000,
  updatedAt: '2026-12-04T12:00:00.000Z',
};

describe('test-client state helpers', () => {
  it('applies host-authoritative viewer commands as the exact next revision', () => {
    const command: PlaybackCommand = {
      commandId: '123e4567-e89b-42d3-a456-426614174001',
      baseRevision: 4,
      action: 'seek',
      targetPositionMs: 31_000,
    };

    expect(applyCommand(STATE, command, new Date('2026-12-04T12:01:00.000Z'))).toMatchObject({
      revision: 5,
      status: 'seeking',
      positionMs: 31_000,
      updatedAt: '2026-12-04T12:01:00.000Z',
    });
    expect(withPlaybackDefaults({ ...STATE, sourceKind: null, durationMs: null })).toMatchObject({
      sourceKind: 'chrome-tab',
      durationMs: 7_200_000,
    });
  });

  it('serializes rapid commands and reconciles a rejected state against the server revision', () => {
    const now = new Date('2026-12-04T12:01:00.000Z');
    const queue = new PlaybackAutoApplyQueue(STATE);
    const play: PlaybackCommand = {
      commandId: '123e4567-e89b-42d3-a456-426614174010',
      baseRevision: 4,
      action: 'play',
    };
    const pause: PlaybackCommand = {
      commandId: '123e4567-e89b-42d3-a456-426614174011',
      baseRevision: 4,
      action: 'pause',
    };

    const first = queue.enqueue(play, now);
    const delayed = queue.enqueue(pause, now);
    expect(first).toMatchObject({ revision: 5, status: 'playing' });
    expect(delayed).toBeNull();

    const second = queue.acknowledge(first!, now);
    expect(second).toMatchObject({ revision: 6, status: 'paused' });

    const currentState = { ...STATE, revision: 8 };
    const retried = queue.reconcile(currentState, now);
    expect(retried).toMatchObject({ revision: 9, status: 'paused' });
  });

  it('redacts authentication payloads and caps the event log', () => {
    expect(redactEventDetails('session.authenticate', { token: 'never-show-this' })).toEqual({
      token: '[redacted]',
    });
    let events = [] as Parameters<typeof appendEvent>[0];
    for (let index = 0; index < 205; index += 1) {
      events = appendEvent(events, {
        id: String(index),
        at: '12:00:00',
        direction: 'system',
        type: 'test',
        summary: String(index),
      });
    }
    expect(events).toHaveLength(200);
    expect(events[0]?.id).toBe('5');
  });

  it('creates typed client envelopes and rejects invalid server envelopes', () => {
    const message = createClientMessage('chat.send', { text: 'hello' });
    expect(message).toMatchObject({ protocolVersion: 1, type: 'chat.send', payload: { text: 'hello' } });
    expect(() => parseServerMessage('{"protocolVersion":2}')).toThrow(/invalid/);
    expect(
      parseServerMessage(
        JSON.stringify({
          protocolVersion: 1,
          eventId: '123e4567-e89b-42d3-a456-426614174002',
          sentAt: '2026-12-04T12:00:00.000Z',
          type: 'presence.snapshot',
          payload: { hostConnected: true, viewerConnected: false },
        }),
      ),
    ).toMatchObject({ type: 'presence.snapshot' });
  });
});
