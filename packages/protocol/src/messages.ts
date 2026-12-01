import { z } from 'zod';
import {
  ActorRoleSchema,
  PlaybackCommandSchema,
  PlaybackStateSchema,
} from './room.js';

const envelopeShape = {
  protocolVersion: z.literal(1),
  eventId: z.uuid(),
  sentAt: z.iso.datetime(),
};

const IceCandidateSchema = z
  .object({
    candidate: z.string().min(1).max(16_384),
    sdpMid: z.string().nullable(),
    sdpMLineIndex: z.number().int().nonnegative().nullable(),
  })
  .strict();

const clientMessages = [
  z
    .object({
      ...envelopeShape,
      type: z.literal('session.authenticate'),
      payload: z.object({ token: z.string().min(32).max(256) }).strict(),
    })
    .strict(),
  z
    .object({
      ...envelopeShape,
      type: z.literal('presence.ready'),
      payload: z.object({ ready: z.boolean() }).strict(),
    })
    .strict(),
  z
    .object({
      ...envelopeShape,
      type: z.literal('signal.offer'),
      payload: z.object({ sdp: z.string().min(1).max(1_000_000) }).strict(),
    })
    .strict(),
  z
    .object({
      ...envelopeShape,
      type: z.literal('signal.answer'),
      payload: z.object({ sdp: z.string().min(1).max(1_000_000) }).strict(),
    })
    .strict(),
  z
    .object({
      ...envelopeShape,
      type: z.literal('signal.ice'),
      payload: IceCandidateSchema,
    })
    .strict(),
  z
    .object({
      ...envelopeShape,
      type: z.literal('playback.command'),
      payload: PlaybackCommandSchema,
    })
    .strict(),
  z
    .object({
      ...envelopeShape,
      type: z.literal('playback.state'),
      payload: PlaybackStateSchema,
    })
    .strict(),
  z
    .object({
      ...envelopeShape,
      type: z.literal('chat.send'),
      payload: z.object({ text: z.string().trim().min(1).max(1_000) }).strict(),
    })
    .strict(),
] as const;

export const ClientMessageSchema = z.discriminatedUnion('type', clientMessages);
export type ClientMessage = z.infer<typeof ClientMessageSchema>;

const serverMessages = [
  z
    .object({
      ...envelopeShape,
      type: z.literal('session.authenticated'),
      payload: z.object({ actorId: z.uuid(), role: ActorRoleSchema }).strict(),
    })
    .strict(),
  z
    .object({
      ...envelopeShape,
      type: z.literal('presence.snapshot'),
      payload: z.object({ hostConnected: z.boolean(), viewerConnected: z.boolean() }).strict(),
    })
    .strict(),
  z
    .object({
      ...envelopeShape,
      type: z.literal('signal.offer'),
      payload: z.object({ from: ActorRoleSchema, sdp: z.string() }).strict(),
    })
    .strict(),
  z
    .object({
      ...envelopeShape,
      type: z.literal('signal.answer'),
      payload: z.object({ from: ActorRoleSchema, sdp: z.string() }).strict(),
    })
    .strict(),
  z
    .object({
      ...envelopeShape,
      type: z.literal('signal.ice'),
      payload: z.object({ from: ActorRoleSchema, ...IceCandidateSchema.shape }).strict(),
    })
    .strict(),
  z
    .object({
      ...envelopeShape,
      type: z.literal('playback.command'),
      payload: z.object({ from: ActorRoleSchema, command: PlaybackCommandSchema }).strict(),
    })
    .strict(),
  z
    .object({
      ...envelopeShape,
      type: z.literal('playback.state'),
      payload: PlaybackStateSchema,
    })
    .strict(),
  z
    .object({
      ...envelopeShape,
      type: z.literal('chat.message'),
      payload: z
        .object({
          messageId: z.uuid(),
          from: ActorRoleSchema,
          text: z.string(),
          createdAt: z.iso.datetime(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      ...envelopeShape,
      type: z.literal('room.ended'),
      payload: z.object({ reason: z.enum(['host-ended', 'expired', 'server-restart']) }).strict(),
    })
    .strict(),
  z
    .object({
      ...envelopeShape,
      type: z.literal('error.protocol'),
      payload: z
        .object({
          code: z.string(),
          message: z.string(),
          currentState: PlaybackStateSchema.optional(),
        })
        .strict(),
    })
    .strict(),
] as const;

export const ServerMessageSchema = z.discriminatedUnion('type', serverMessages);
export type ServerMessage = z.infer<typeof ServerMessageSchema>;
