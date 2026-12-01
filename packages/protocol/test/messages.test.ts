import { describe, expect, it } from 'vitest';
import { ClientMessageSchema, PlaybackStateSchema } from '../src/index.js';

const base = {
  protocolVersion: 1 as const,
  eventId: '7b8ed8af-a283-4ab8-b99b-fd813982f230',
  sentAt: '2026-12-01T00:00:00.000Z',
};

const commandId = 'a93ef828-a27d-4d8c-bb7d-0bf57d801b44';

const validPlaybackCommand = {
  ...base,
  type: 'playback.command' as const,
  payload: {
    commandId,
    baseRevision: 4,
    action: 'pause' as const,
  },
};

describe('ClientMessageSchema', () => {
  it('parses a valid playback.command pause message', () => {
    expect(ClientMessageSchema.parse(validPlaybackCommand)).toEqual(validPlaybackCommand);
  });

  it('rejects seek without targetPositionMs', () => {
    expect(() =>
      ClientMessageSchema.parse({
        ...validPlaybackCommand,
        payload: { ...validPlaybackCommand.payload, action: 'seek' },
      }),
    ).toThrow();
  });

  it('rejects a non-seek command with targetPositionMs', () => {
    expect(() =>
      ClientMessageSchema.parse({
        ...validPlaybackCommand,
        payload: { ...validPlaybackCommand.payload, targetPositionMs: 1000 },
      }),
    ).toThrow();
  });

  it('rejects a negative playback position', () => {
    expect(() =>
      PlaybackStateSchema.parse({
        revision: 1,
        status: 'paused',
        sourceKind: null,
        positionMs: -1,
        durationMs: 10_000,
        updatedAt: '2026-12-01T00:00:00.000Z',
      }),
    ).toThrow();
  });

  it('rejects a malformed protocol version', () => {
    expect(() =>
      ClientMessageSchema.parse({ ...validPlaybackCommand, protocolVersion: 2 }),
    ).toThrow();
  });

  it('rejects chat text over 1,000 characters', () => {
    expect(() =>
      ClientMessageSchema.parse({
        ...base,
        type: 'chat.send',
        payload: { text: 'a'.repeat(1_001) },
      }),
    ).toThrow();
  });
});
