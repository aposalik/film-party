import { z } from 'zod';

export const ActorRoleSchema = z.enum(['host', 'viewer']);
export type ActorRole = z.infer<typeof ActorRoleSchema>;

export const RoomPhaseSchema = z.enum([
  'created',
  'paired',
  'negotiating',
  'ready',
  'playing',
  'paused',
  'seeking',
  'reconnecting',
  'ended',
]);

export const SourceKindSchema = z.enum(['chrome-tab', 'local-file']);

export const PlaybackStateSchema = z
  .object({
    revision: z.number().int().nonnegative(),
    status: z.enum(['idle', 'playing', 'paused', 'seeking', 'ended']),
    sourceKind: SourceKindSchema.nullable(),
    positionMs: z.number().int().nonnegative(),
    durationMs: z.number().int().positive().nullable(),
    updatedAt: z.iso.datetime(),
  })
  .strict();
export type PlaybackState = z.infer<typeof PlaybackStateSchema>;

const playbackCommandShape = {
  commandId: z.uuid(),
  baseRevision: z.number().int().nonnegative(),
};

export const PlaybackCommandSchema = z.discriminatedUnion('action', [
  z.object({ ...playbackCommandShape, action: z.literal('play') }).strict(),
  z.object({ ...playbackCommandShape, action: z.literal('pause') }).strict(),
  z
    .object({
      ...playbackCommandShape,
      action: z.literal('seek'),
      targetPositionMs: z.number().int().nonnegative(),
    })
    .strict(),
]);
export type PlaybackCommand = z.infer<typeof PlaybackCommandSchema>;
