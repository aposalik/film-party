import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  ClientMessageSchema,
  PlaybackStateSchema,
  ServerMessageSchema,
  type PlaybackCommand,
} from '../src/index.js';

const base = {
  protocolVersion: 1 as const,
  eventId: '7b8ed8af-a283-4ab8-b99b-fd813982f230',
  sentAt: '2026-12-01T00:00:00.000Z',
};

const commandId = 'a93ef828-a27d-4d8c-bb7d-0bf57d801b44';
const messageId = '52fdfc07-2182-454f-963f-5f0f9a621d72';

const validPlaybackCommand = {
  ...base,
  type: 'playback.command' as const,
  payload: {
    commandId,
    baseRevision: 4,
    action: 'pause' as const,
  },
};

const validIceCandidate = {
  candidate: 'candidate:1',
  sdpMid: 'video',
  sdpMLineIndex: 0,
};

const validSeek = {
  commandId,
  baseRevision: 4,
  action: 'seek' as const,
  targetPositionMs: 1_000,
} satisfies PlaybackCommand;
expectTypeOf(validSeek).toMatchTypeOf<PlaybackCommand>();

// @ts-expect-error seek commands require targetPositionMs
const invalidSeek: PlaybackCommand = { commandId, baseRevision: 4, action: 'seek' };
// @ts-expect-error play commands do not allow targetPositionMs
const invalidPlay: PlaybackCommand = { commandId, baseRevision: 4, action: 'play', targetPositionMs: 1_000 };
// @ts-expect-error pause commands do not allow targetPositionMs
const invalidPause: PlaybackCommand = { commandId, baseRevision: 4, action: 'pause', targetPositionMs: 1_000 };
void [invalidSeek, invalidPlay, invalidPause];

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
        payload: { ...validPlaybackCommand.payload, targetPositionMs: 1_000 },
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

  it('rejects raw whitespace-padded chat over 1,000 characters before trimming', () => {
    expect(() =>
      ClientMessageSchema.parse({
        ...base,
        type: 'chat.send',
        payload: { text: `${' '.repeat(1_000)}a` },
      }),
    ).toThrow();
  });

  it('rejects whitespace-only chat', () => {
    expect(() =>
      ClientMessageSchema.parse({ ...base, type: 'chat.send', payload: { text: '   ' } }),
    ).toThrow();
  });

  it('accepts exactly 1,000 non-whitespace chat characters', () => {
    const parsed = ClientMessageSchema.parse({
      ...base,
      type: 'chat.send',
      payload: { text: 'a'.repeat(1_000) },
    });

    expect(parsed.type).toBe('chat.send');
    if (parsed.type !== 'chat.send') throw new Error('expected chat.send');
    expect(parsed.payload.text).toHaveLength(1_000);
  });

  it('enforces ICE candidate, sdpMid, and line-index boundaries', () => {
    const message = { ...base, type: 'signal.ice' as const, payload: validIceCandidate };

    expect(
      ClientMessageSchema.parse({
        ...message,
        payload: {
          candidate: 'a'.repeat(16_384),
          sdpMid: 'a'.repeat(256),
          sdpMLineIndex: null,
        },
      }),
    ).toBeDefined();
    expect(() =>
      ClientMessageSchema.parse({ ...message, payload: { ...message.payload, candidate: '' } }),
    ).toThrow();
    expect(() =>
      ClientMessageSchema.parse({
        ...message,
        payload: { ...message.payload, candidate: 'a'.repeat(16_385) },
      }),
    ).toThrow();
    expect(() =>
      ClientMessageSchema.parse({
        ...message,
        payload: { ...message.payload, sdpMid: 'a'.repeat(257) },
      }),
    ).toThrow();
    expect(() =>
      ClientMessageSchema.parse({
        ...message,
        payload: { ...message.payload, sdpMLineIndex: -1 },
      }),
    ).toThrow();
    expect(() =>
      ClientMessageSchema.parse({
        ...message,
        payload: { ...message.payload, sdpMLineIndex: 0.5 },
      }),
    ).toThrow();
  });

  it('parses a valid voice.state message', () => {
    const message = {
      ...base,
      type: 'voice.state' as const,
      payload: { enabled: true, muted: false },
    };

    expect(ClientMessageSchema.parse(message)).toEqual(message);
  });

  it('rejects extra voice.state fields', () => {
    expect(() =>
      ClientMessageSchema.parse({
        ...base,
        type: 'voice.state',
        payload: { enabled: true, muted: false, deviceLabel: 'Built-in Microphone' },
      }),
    ).toThrow();
  });

  it('rejects muted voice when the microphone is disabled', () => {
    expect(() =>
      ClientMessageSchema.parse({
        ...base,
        type: 'voice.state',
        payload: { enabled: false, muted: true },
      }),
    ).toThrow();
  });

  it('rejects unknown top-level fields', () => {
    expect(() => ClientMessageSchema.parse({ ...validPlaybackCommand, unexpected: true })).toThrow();
  });

  it('rejects unknown nested fields', () => {
    expect(() =>
      ClientMessageSchema.parse({
        ...validPlaybackCommand,
        payload: { ...validPlaybackCommand.payload, unexpected: true },
      }),
    ).toThrow();
  });
});

describe('ServerMessageSchema', () => {
  it('parses a role-stamped voice.state message', () => {
    const message = {
      ...base,
      type: 'voice.state' as const,
      payload: { from: 'host' as const, enabled: true, muted: true },
    };

    expect(ServerMessageSchema.parse(message)).toEqual(message);
  });

  it.each(['signal.offer', 'signal.answer'] as const)(
    'enforces nonempty and maximum SDP bounds for %s',
    (type) => {
      const message = { ...base, type, payload: { from: 'host', sdp: 'offer' } };
      expect(ServerMessageSchema.parse(message)).toEqual(message);
      expect(
        ServerMessageSchema.parse({
          ...message,
          payload: { ...message.payload, sdp: 'a'.repeat(1_000_000) },
        }),
      ).toBeDefined();
      expect(() =>
        ServerMessageSchema.parse({ ...message, payload: { ...message.payload, sdp: '' } }),
      ).toThrow();
      expect(() =>
        ServerMessageSchema.parse({
          ...message,
          payload: { ...message.payload, sdp: 'a'.repeat(1_000_001) },
        }),
      ).toThrow();
    },
  );

  it('enforces ICE candidate, sdpMid, and line-index boundaries', () => {
    const message = {
      ...base,
      type: 'signal.ice' as const,
      payload: { from: 'viewer' as const, ...validIceCandidate },
    };

    expect(
      ServerMessageSchema.parse({
        ...message,
        payload: {
          ...message.payload,
          candidate: 'a'.repeat(16_384),
          sdpMid: 'a'.repeat(256),
          sdpMLineIndex: null,
        },
      }),
    ).toBeDefined();
    expect(() =>
      ServerMessageSchema.parse({ ...message, payload: { ...message.payload, candidate: '' } }),
    ).toThrow();
    expect(() =>
      ServerMessageSchema.parse({
        ...message,
        payload: { ...message.payload, candidate: 'a'.repeat(16_385) },
      }),
    ).toThrow();
    expect(() =>
      ServerMessageSchema.parse({
        ...message,
        payload: { ...message.payload, sdpMid: 'a'.repeat(257) },
      }),
    ).toThrow();
    expect(() =>
      ServerMessageSchema.parse({
        ...message,
        payload: { ...message.payload, sdpMLineIndex: -1 },
      }),
    ).toThrow();
    expect(() =>
      ServerMessageSchema.parse({
        ...message,
        payload: { ...message.payload, sdpMLineIndex: 0.5 },
      }),
    ).toThrow();
  });

  it('accepts protocol error fields at their exact maximum lengths', () => {
    expect(
      ServerMessageSchema.parse({
        ...base,
        type: 'error.protocol',
        payload: { code: 'c'.repeat(64), message: 'm'.repeat(4_096) },
      }),
    ).toBeDefined();
  });

  it.each([
    ['code', '', 'c'.repeat(65)],
    ['message', '', 'm'.repeat(4_097)],
  ] as const)('rejects empty and oversized protocol error %s', (field, empty, oversized) => {
    const payload = { code: 'INVALID_MESSAGE', message: 'Invalid message' };

    expect(() =>
      ServerMessageSchema.parse({
        ...base,
        type: 'error.protocol',
        payload: { ...payload, [field]: empty },
      }),
    ).toThrow();
    expect(() =>
      ServerMessageSchema.parse({
        ...base,
        type: 'error.protocol',
        payload: { ...payload, [field]: oversized },
      }),
    ).toThrow();
  });

  it('rejects unknown protocol error fields', () => {
    expect(() =>
      ServerMessageSchema.parse({
        ...base,
        type: 'error.protocol',
        payload: { code: 'INVALID_MESSAGE', message: 'Invalid message', unexpected: true },
      }),
    ).toThrow();
  });

  it('uses the same chat trimming and raw-length bounds', () => {
    const message = {
      ...base,
      type: 'chat.message' as const,
      payload: { messageId, from: 'host' as const, text: ' a ', createdAt: base.sentAt },
    };

    const parsed = ServerMessageSchema.parse(message);
    expect(parsed.type).toBe('chat.message');
    if (parsed.type !== 'chat.message') throw new Error('expected chat.message');
    expect(parsed.payload.text).toBe('a');
    expect(() =>
      ServerMessageSchema.parse({
        ...message,
        payload: { ...message.payload, text: `${' '.repeat(1_000)}a` },
      }),
    ).toThrow();
    expect(() =>
      ServerMessageSchema.parse({
        ...message,
        payload: { ...message.payload, text: 'a'.repeat(1_001) },
      }),
    ).toThrow();
    const boundary = ServerMessageSchema.parse({
      ...message,
      payload: { ...message.payload, text: 'a'.repeat(1_000) },
    });
    expect(boundary.type).toBe('chat.message');
    if (boundary.type !== 'chat.message') throw new Error('expected chat.message');
    expect(boundary.payload.text).toHaveLength(1_000);
  });
});
