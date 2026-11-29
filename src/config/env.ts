import { z } from 'zod';

const adminIdsSchema = z
  .string()
  .default('')
  .transform((value: string) =>
    value.trim() === ''
      ? []
      : value.split(',').map((item: string) => item.trim()),
  )
  .pipe(z.array(z.string().regex(/^[1-9]\d*$/, 'ADMIN_IDS must contain comma-separated positive integers')))
  .transform((items: string[]) => items.map(Number))
  .pipe(z.array(z.number().int().positive().max(Number.MAX_SAFE_INTEGER)));

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('production'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(8080),
  BOT_TOKEN: z.string().regex(/^\d+:[A-Za-z0-9_-]{20,}$/, 'BOT_TOKEN does not look like a Telegram bot token'),
  ADMIN_IDS: adminIdsSchema,
  SUPPORT_USERNAME: z.string().trim().regex(/^[A-Za-z0-9_]{5,32}$/).default('support'),
  DB_PATH: z.string().min(1).default('./data/activator-bun.sqlite'),
  PRICE_STARS: z.coerce.number().int().positive().default(50),
  ORDER_TTL_MINUTES: z.coerce.number().int().min(1).max(1440).default(30),
  MAX_PENDING_ORDERS_PER_USER: z.coerce.number().int().min(1).max(20).default(3),
});

const parsed = envSchema.safeParse(Bun.env);

if (!parsed.success) {
  console.error('Invalid environment configuration:', z.treeifyError(parsed.error));
  process.exit(1);
}

export const env = parsed.data;
