import 'dotenv/config';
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
  PRICE_STARS: z.coerce.number().int().positive().default(40),
  ACTIVATION_PROVIDER: z.enum(['disabled', 'ton']).default('disabled'),
  TON_NETWORK: z.string().default('mainnet'),
  TG_API_ID: z.string().optional(),
  TG_API_HASH: z.string().optional(),
  MTPROTO_SESSION: z.string().optional(),
  TON_SENDER_MNEMONIC: z.string().optional(),
  TON_SENDER_ADDRESS: z.string().optional(),
  TONCENTER_API_KEY: z.string().optional(),
  ACTIVATION_AMOUNT_GRAM: z.string().regex(/^(0|[1-9]\d*)(\.\d{1,9})?$/).default('0.1'),
  ORDER_TTL_MINUTES: z.coerce.number().int().min(1).max(1440).default(30),
  MAX_PENDING_ORDERS_PER_USER: z.coerce.number().int().min(1).max(20).default(3),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('Invalid environment configuration:', z.treeifyError(parsed.error));
  process.exit(1);
}

export const env = parsed.data;
