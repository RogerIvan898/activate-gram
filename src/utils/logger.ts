import pino from 'pino';
import { env } from '../config/env';

export const logger = pino({
  level: env.LOG_LEVEL,
  base: { service: 'gram-wallet-activator' },
  timestamp: pino.stdTimeFunctions.isoTime,
  redact: {
    paths: [
      'BOT_TOKEN',
      '*.BOT_TOKEN',
      '*.token',
      '*.session',
      '*.mnemonic',
      '*.secretKey',
      '*.password',
    ],
    remove: true,
  },
});
