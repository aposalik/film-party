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

export const ConfigSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
  HOST: z.string().trim().min(1).max(255).default('127.0.0.1'),
  PUBLIC_BASE_URL: PublicBaseUrlSchema.prefault('http://localhost:3000'),
});

export type AppConfig = z.infer<typeof ConfigSchema>;
