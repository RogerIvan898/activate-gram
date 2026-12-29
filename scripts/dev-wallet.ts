import { createHash } from 'node:crypto';
import { InlineKeyboard, type Transformer } from 'grammy';
import type { Opts } from 'grammy/types';
import type { ActivationProvider } from '../src/activation/provider.js';
import { createBot } from '../src/bot/bot.js';
import { AppDatabase } from '../src/db/database.js';
import type { Appearance, Style } from '../src/bot/messages.js';
import { FulfillmentWorker } from '../src/worker/fulfillment-worker.js';

export const contacts = [
  { user_id: 202, first_name: 'Анна', username: 'anna_lavrina' },
  { user_id: 303, first_name: 'Олег', username: 'oleg_ermolin' },
];

export const styles = [
  { id: 'classic', name: 'Классика', note: 'Статистика по строкам и четыре быстрых действия.' },
  { id: 'compact', name: 'Компакт', note: 'Короткие подписи и выбор получателя в один ряд.' },
  { id: 'color', name: 'Акцент', note: 'Расходы выделены в отдельном блоке, история открывается широкой кнопкой.' },
] as const satisfies readonly { id: Style; name: string; note: string }[];

// Keep the original localized labels and styles. Only the action changes:
// this gateway must never send an actual invoice or a native Pay button.
export function invoiceMessage(bill: Opts<'sendInvoice'>): Opts<'sendMessage'> {
  const rows = bill.reply_markup?.inline_keyboard;
  const pay = rows?.[0]?.[0];
  if (!rows || !pay || !('pay' in pay)) throw new Error('Missing invoice pay button');
  const keyboard = new InlineKeyboard().text(pay.text, 'dev:' + bill.payload).success();
  for (const row of rows.slice(1)) keyboard.row().add(...row);
  return {
    chat_id: bill.chat_id, text: bill.title + '\n\n' + bill.description,
    entities: [{ type: 'bold', offset: 0, length: bill.title.length }], reply_markup: keyboard,
  };
}

export function createDevWallet(transport: Transformer) {
  const users = new Map(contacts.map(c => [c.user_id, c.username]));
  const owners = new Set<number>();
  const db = new AppDatabase(':memory:');
  const ledger = new Map<string, { transactionRef: string; target: number }>();
  const provider: ActivationProvider = {
    ready: true, readinessReason: '',
    async resolveUsername(name) {
      const key = name.toLowerCase();
      return [...users].find(([, user]) => user.toLowerCase() === key)?.[0];
    },
    async inspectTarget(userId) {
      const username = users.get(userId) ?? null;
      const alreadyActive = owners.has(userId) || [...ledger.values()].some(entry => entry.target === userId);
      return { userId, username, alreadyActive, canActivate: !alreadyActive };
    },
    async activate({ targetUserId, orderId, idempotencyKey }) {
      const order = db.getOrderById(orderId);
      if (order?.status !== 'PROCESSING' || order.targetTgId !== targetUserId) throw new Error('Invalid local order');
      if (!ledger.has(idempotencyKey)) {
        const digest = createHash('sha256').update(JSON.stringify(order)).digest('hex');
        ledger.set(idempotencyKey, { transactionRef: digest, target: targetUserId });
      }
      return ledger.get(idempotencyKey)!;
    },
  };
  const appearance: Appearance = { style: 'classic' };
  const bot = createBot(db, provider, () => worker.wakeUp(), transport, appearance);
  const worker = new FulfillmentWorker(db, provider, {
    onCompleted: bot.notices.publish,
    onReviewRequired: bot.notices.publish,
    onFailed: bot.notices.publish,
  });
  worker.start();
  return { bot, db, users, owners, worker, appearance };
}
