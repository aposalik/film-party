import { z } from 'zod';

const PublicBaseUrlSchema = z
  .url()
  .superRefine((value, context) => {
    if (!URL.canParse(value)) return;
    const url = new URL(value);

    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      context.addIssue({
        code: 'custom',
        message: 'PUBLIC_BASE_URL must use http or https',
      });
    }
    if (url.username !== '' || url.password !== '') {
      context.addIssue({
        code: 'custom',
        message: 'PUBLIC_BASE_URL must not contain credentials',
      });
    }
    if (value.includes('?')) {
      context.addIssue({
        code: 'custom',
        message: 'PUBLIC_BASE_URL must not contain a query delimiter',
      });
    }
    if (value.includes('#')) {
      context.addIssue({
        code: 'custom',
        message: 'PUBLIC_BASE_URL must not contain a fragment delimiter',
      });
    }
  })
  .transform((value) => new URL(value).toString());

const TurnUrlSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(
    /^turns?:[^\s@?#]+(?::\d{1,5})?(?:\?transport=(?:udp|tcp))?$/,
    'TURN URLs must use turn: or turns: without credentials',
  );

export const ConfigSchema = z
  .object({
    PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
    HOST: z.string().trim().min(1).max(255).default('127.0.0.1'),
    PUBLIC_BASE_URL: PublicBaseUrlSchema.prefault('http://localhost:3000'),
    TURN_SECRET: z.string().min(32).max(512).optional(),
    TURN_URLS: z
      .string()
      .optional()
      .transform((value) =>
        value
          ? value
              .split(',')
              .map((url) => url.trim())
              .filter(Boolean)
          : [],
      )
      .pipe(z.array(TurnUrlSchema).max(8)),
    TURN_TTL_SECONDS: z.coerce.number().int().min(60).max(86_400).default(3_600),
  })
  .superRefine((config, context) => {
    if (Boolean(config.TURN_SECRET) !== (config.TURN_URLS.length > 0)) {
      context.addIssue({
        code: 'custom',
        message: 'TURN_SECRET and TURN_URLS must be configured together',
        path: config.TURN_SECRET ? ['TURN_URLS'] : ['TURN_SECRET'],
      });
    }
  });

export type AppConfig = z.infer<typeof ConfigSchema>;
export type AppConfigInput = z.input<typeof ConfigSchema>;
