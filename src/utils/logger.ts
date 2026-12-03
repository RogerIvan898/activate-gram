import pino from 'pino';
import { createWriteStream, mkdirSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { env } from '../config/env.js';
import { transactionLine } from './transaction-log.js';

const outputs = pino.multistream([{ level: 'trace', stream: process.stdout }]);
const requestOutput = pino.multistream([]);
function utcPlusThreeTimestamp(): string {
  const localTime = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();
  return ',"time":"' + localTime.replace(/Z$/, '+03:00') + '"';
}

export const requestLogger = pino({ base: null, timestamp: utcPlusThreeTimestamp }, requestOutput);
const secrets = [env.BOT_TOKEN, env.MTPROTO_SESSION, env.TG_API_HASH, env.TONCENTER_API_KEY, env.TON_SENDER_MNEMONIC]
  .filter((value): value is string => Boolean(value));

// SDK errors can contain the request headers and the complete signed BOC.
// Keep just the diagnostic fields; never serialize the request or response object.
function errorDetails(value: unknown) {
  const err = value instanceof Error ? value : undefined;
  let message = err?.message ?? 'Unknown error';
  if (message.startsWith('Received error: ')) {
    try {
      const response = JSON.parse(message.slice('Received error: '.length));
      message = 'TON Center: ' + (typeof response?.error === 'string' ? response.error : 'RPC error');
    } catch { message = 'Invalid TON Center error response'; }
  }
  for (const secret of secrets) message = message.replaceAll(secret, '[redacted]');
  message = message.replace(/[A-Za-z0-9+/=_-]{64,}/g, '[data]').slice(0, 350);
  const details = err as { code?: unknown; response?: { status?: unknown }; error_code?: unknown } | undefined;
  return {
    name: err?.name, message,
    code: typeof details?.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(details.code) ? details.code : undefined,
    httpStatus: typeof details?.response?.status === 'number' ? details.response.status : undefined,
    telegramCode: typeof details?.error_code === 'number' ? details.error_code : undefined,
  };
}

export const logger = pino({
  level: env.LOG_LEVEL,
  base: { service: 'gram-wallet-activator' },
  timestamp: utcPlusThreeTimestamp,
  serializers: { err: errorDetails, error: errorDetails, refundError: errorDetails, notificationError: errorDetails },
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
}, outputs);

function addLogFile(output: typeof outputs, file: string, format?: (line: string) => string) {
  try {
    mkdirSync(dirname(file), { recursive: true });
    const stream = createWriteStream(file, { fd: openSync(file, 'a', 0o600) });
    stream.on('error', error => logger.warn({ error, file }, 'Не удалось записать журнал в файл'));
    output.add({ level: 'trace', stream: { write(line: string) {
      if (stream.destroyed) return;
      const entry = format ? format(line) : line;
      if (entry) stream.write(entry);
    } } });
    logger.info({ file }, 'Файловый журнал включён');
  } catch (error) {
    logger.warn({ error, file }, 'Не удалось открыть файл журнала');
  }
}

export function enableFileLogging(file = join(dirname(env.DB_PATH), 'activation.log')) {
  addLogFile(outputs, file);
  addLogFile(outputs, join(dirname(file), 'transactions.log'), transactionLine);
  addLogFile(requestOutput, join(dirname(file), 'requests.log'));
}
