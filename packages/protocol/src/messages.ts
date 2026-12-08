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

export const SdpSchema = z.string().min(1).max(1_000_000);
export const SdpMidSchema = z.string().max(256).nullable();
export const ProtocolErrorCodeSchema = z.string().min(1).max(64);
export const ProtocolErrorMessageSchema = z.string().min(1).max(4_096);
export const ChatTextSchema = z
  .string()
  .max(1_000)
  .transform((text) => text.trim())
  .pipe(z.string().min(1).max(1_000));

const voiceStateShape = {
  enabled: z.boolean(),
  muted: z.boolean(),
};

const enforceEnabledMutedInvariant = (
  state: { enabled: boolean; muted: boolean },
  context: z.RefinementCtx,
) => {
  if (!state.enabled && state.muted) {
    context.addIssue({
      code: 'custom',
      path: ['muted'],
      message: 'Disabled voice cannot be muted',
    });
  }
};

export const VoiceStateSchema = z
  .object(voiceStateShape)
  .strict()
  .superRefine(enforceEnabledMutedInvariant);
export type VoiceState = z.infer<typeof VoiceStateSchema>;

const IceCandidateSchema = z
  .object({
    candidate: z.string().min(1).max(16_384),
    sdpMid: SdpMidSchema,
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
      payload: z.object({ sdp: SdpSchema }).strict(),
    })
    .strict(),
  z
    .object({
      ...envelopeShape,
      type: z.literal('signal.answer'),
      payload: z.object({ sdp: SdpSchema }).strict(),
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
      type: z.literal('voice.state'),
      payload: VoiceStateSchema,
    })
    .strict(),
  z
    .object({
      ...envelopeShape,
      type: z.literal('chat.send'),
      payload: z.object({ text: ChatTextSchema }).strict(),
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
      payload: z.object({ from: ActorRoleSchema, sdp: SdpSchema }).strict(),
    })
    .strict(),
  z
    .object({
      ...envelopeShape,
      type: z.literal('signal.answer'),
      payload: z.object({ from: ActorRoleSchema, sdp: SdpSchema }).strict(),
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
      type: z.literal('voice.state'),
      payload: z
        .object({ from: ActorRoleSchema, ...voiceStateShape })
        .strict()
        .superRefine(enforceEnabledMutedInvariant),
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
          text: ChatTextSchema,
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
          code: ProtocolErrorCodeSchema,
          message: ProtocolErrorMessageSchema,
          currentState: PlaybackStateSchema.optional(),
        })
        .strict(),
    })
    .strict(),
] as const;

export const ServerMessageSchema = z.discriminatedUnion('type', serverMessages);
export type ServerMessage = z.infer<typeof ServerMessageSchema>;
