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

export const PlaybackCommandSchema = z
  .object({
    commandId: z.uuid(),
    baseRevision: z.number().int().nonnegative(),
    action: z.enum(['play', 'pause', 'seek']),
    targetPositionMs: z.number().int().nonnegative().optional(),
  })
  .strict()
  .superRefine((command, context) => {
    if (command.action === 'seek' && command.targetPositionMs === undefined) {
      context.addIssue({
        code: 'custom',
        path: ['targetPositionMs'],
        message: 'seek commands require targetPositionMs',
      });
    }

    if (command.action !== 'seek' && command.targetPositionMs !== undefined) {
      context.addIssue({
        code: 'custom',
        path: ['targetPositionMs'],
        message: 'only seek commands may include targetPositionMs',
      });
    }
  });
export type PlaybackCommand = z.infer<typeof PlaybackCommandSchema>;
