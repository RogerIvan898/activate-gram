import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { parse } from 'dotenv';
import { Bot, type Transformer } from 'grammy';
import type { Opts } from 'grammy/types';

const dev = existsSync('.env.dev') ? parse(readFileSync('.env.dev')) : {};
const token = process.env.DEV_BOT_TOKEN ?? dev.DEV_BOT_TOKEN;
const ownerName = (process.env.DEV_OWNER_USERNAME ?? dev.DEV_OWNER_USERNAME)?.replace(/^@/, '').toLowerCase();
if (!token || !/^\d+:[A-Za-z0-9_-]{20,}$/.test(token)) {
  console.error('Сохраните токен отдельного бота из @BotFather в .env.dev как DEV_BOT_TOKEN и повторите npm run dev:tg.');
  process.exit(1);
}
const production = [process.env.BOT_TOKEN, existsSync('.env') ? parse(readFileSync('.env')).BOT_TOKEN : undefined];
if (production.some(t => t && Number(t.split(':')[0]) === Number(token.split(':')[0]))) {
  console.error('Рабочий бот заблокирован для DEV. Нужен отдельный токен.');
  process.exit(1);
}

Object.assign(process.env, {
  DOTENV_CONFIG_PATH: '.env.example', NODE_ENV: 'development', ACTIVATION_PROVIDER: 'disabled',
  BOT_TOKEN: token, ADMIN_IDS: '', DB_PATH: ':memory:', LOG_LEVEL: 'warn',
});
const { createDevWallet, invoiceMessage } = await import('./dev-wallet.js');
const { messages, telegramLanguage } = await import('../src/bot/messages.js');
const gateway = new Bot(token);
const invite = randomUUID();
const sandbox = createDevWallet((async (prev, method, payload, signal) => {
  if (method === 'sendInvoice') {
    return prev('sendMessage', invoiceMessage(payload as Opts<'sendInvoice'>), signal);
  }
  if (!['sendMessage', 'editMessageText', 'editMessageReplyMarkup', 'deleteMessage', 'sendChatAction', 'answerCallbackQuery'].includes(method)) {
    throw new Error('Disabled in local Telegram development');
  }
  const result = await prev(method, payload, signal);
  console.log(method, result.ok ? 'OK' : result.error_code);
  return result;
}) as Transformer);

gateway.chatType('private').use(async ctx => {
  const { bot, db, owners, users } = sandbox;
  const from = ctx.from;
  if (!from || ctx.message?.successful_payment || ctx.preCheckoutQuery) return;
  if (!owners.has(from.id)) {
    const invited = ctx.message?.text === '/start ' + invite;
    const known = ownerName && from.username?.toLowerCase() === ownerName;
    if (owners.size || (!known && !invited)) {
      if (ctx.message?.text?.startsWith('/start')) {
        console.log('Private start requires invite');
        await ctx.reply('Доступ по приглашению. Откройте личную ссылку и нажмите «Старт».');
      }
      return;
    }
    owners.add(from.id);
    console.log('Test account connected');
  }
  if (from.username) users.set(from.id, from.username);
  for (const user of ctx.message?.users_shared?.users ?? []) {
    if (user.username) users.set(user.user_id, user.username);
  }
  const orderId = ctx.callbackQuery?.data?.match(/^dev:([0-9A-F]{20})$/)?.[1];
  if (!orderId) return bot.handleUpdate(ctx.update);
  const language = telegramLanguage(from.language_code);
  const order = db.getOrderById(orderId);
  if (!order || order.buyerTgId !== from.id || db.approveCheckout({
    buyerTgId: from.id, orderId, currency: 'XTR', totalAmount: order.expectedStars, queryId: ctx.callbackQuery!.id,
  }) !== 'approved') {
    await ctx.answerCallbackQuery(messages[language].checkout.not_payable);
    return;
  }
  await ctx.answerCallbackQuery({ ru: 'Списано 0 ⭐', en: 'Charged 0 ⭐', zh: '已扣除 0 ⭐' }[language]);
  await bot.handleUpdate({ update_id: ctx.update.update_id, message: {
    message_id: ctx.callbackQuery!.message!.message_id, from, chat: ctx.chat, date: Math.floor(Date.now() / 1000),
    successful_payment: {
      currency: 'XTR', total_amount: order.expectedStars, invoice_payload: orderId,
      telegram_payment_charge_id: 'LOCAL-' + orderId, provider_payment_charge_id: '',
    },
  } });
  const bill = ctx.callbackQuery?.message;
  if (db.getOrderById(orderId)?.paymentRef && bill?.from?.id === ctx.me.id &&
    bill.reply_markup?.inline_keyboard.flat().some(key => 'callback_data' in key && key.callback_data === 'dev:' + orderId)) {
    await ctx.deleteMessage().catch(() => ctx.editMessageReplyMarkup());
  }
});

gateway.catch(() => console.error('Не удалось обработать тестовое действие. Откройте /start.'));
try {
  await gateway.init();
  if ((await gateway.api.getWebhookInfo()).url) {
    console.error('У бота уже есть webhook. Для DEV нужен свободный бот.');
    process.exit(1);
  }
  sandbox.bot.botInfo = gateway.botInfo;
  await gateway.api.setMyCommands([
    { command: 'start', description: 'Меню кошелька' },
    { command: 'profile', description: 'Профиль' },
    { command: 'status', description: 'История переводов' },
    { command: 'help', description: 'Как это работает' },
  ], { scope: { type: 'all_private_chats' } });
  for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => void gateway.stop());
  await gateway.start({
    allowed_updates: ['message', 'callback_query'],
    onStart: me => console.log('Откройте личную ссылку и нажмите Start. Не пересылайте её.\nhttps://t.me/' + me.username + '?start=' + invite),
  });
} catch (error) {
  if (error instanceof Error) console.error(error.name, 'error_code' in error ? error.error_code : 'network');
  console.error('Не удалось запустить тестового бота. Проверьте токен, сеть и другие процессы DEV.');
  process.exitCode = 1;
} finally {
  await sandbox.worker.stop();
  sandbox.db.close();
}
