import 'dotenv/config';
import { readFileSync, writeFileSync } from 'node:fs';
import { TelegramClient } from '@mtcute/node';
import { renderUnicodeCompact } from 'uqr';

const { TG_API_ID, TG_API_HASH } = process.env;
if (!TG_API_ID || !/^[1-9]\d*$/.test(TG_API_ID) || !TG_API_HASH || !/^[0-9a-f]{32}$/i.test(TG_API_HASH)) {
  throw new Error('Сначала заполните TG_API_ID и TG_API_HASH в .env');
}
if (process.env.MTPROTO_SESSION?.trim()) throw new Error('MTPROTO_SESSION уже заполнена');

const useQr = process.argv.slice(2).includes('--qr');
const client = new TelegramClient({ apiId: Number(TG_API_ID), apiHash: TG_API_HASH, storage: ':memory:', disableUpdates: !useQr });
try {
  if (useQr) {
    await client.start({ qrCodeHandler(url) {
      console.clear();
      console.log('Telegram на телефоне → Настройки → Устройства → Подключить устройство. Отсканируйте QR-код:');
      console.log('\x1b[97;40m' + renderUnicodeCompact(url, { border: 4 }) + '\x1b[0m');
    } });
  } else {
    await client.start();
  }
  const session = await client.exportSession();
  const content = readFileSync('.env', 'utf8');
  const line = /^[ \t]*MTPROTO_SESSION[ \t]*=.*$/m;
  const entry = 'MTPROTO_SESSION=' + session;
  writeFileSync('.env', line.test(content) ? content.replace(line, () => entry) : content.trimEnd() + '\n' + entry + '\n', { mode: 0o600 });
  console.log('MTPROTO_SESSION сохранена в .env');
} finally {
  await client.destroy();
}
