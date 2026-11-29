import { afterEach, beforeEach, expect, vi, test } from 'vitest';
import { unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Transformer } from 'grammy';
import type { Update } from 'grammy/types';
import { UnconfiguredActivationProvider, type ActivationProvider } from '../src/activation/provider.js';
import { createBot } from '../src/bot/bot.js';
import { AppDatabase } from '../src/db/database.js';
import { env } from '../src/config/env.js';

let db: AppDatabase;
const actualAdmins = env.ADMIN_IDS;
beforeEach(() => { db = new AppDatabase(':memory:'); env.ADMIN_IDS = []; });
afterEach(() => { db.close(); env.ADMIN_IDS = actualAdmins; });

const from = { id: 101, first_name: 'User', is_bot: false };
const message = { message_id: 1, date: 1, from, chat: { id: from.id, first_name: 'User', type: 'private' as const } };

function botFixture(provider: ActivationProvider, onPaid: (id: string) => void = () => {}) {
  const bot = createBot(db, provider, onPaid);
  bot.botInfo = {
    id: 42, first_name: 'Bot', username: 'test_bot', is_bot: true, can_join_groups: true,
    can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false,
    has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false,
    can_manage_bots: false, supports_join_request_queries: false,
  };
  const calls: { method: string; payload: unknown }[] = [];
  const failures = new Set<string>();
  const editFailure = { description: '' };
  bot.api.config.use((async (_prev, method, payload) => {
    calls.push({ method, payload });
    if (method === 'editMessageText' && editFailure.description) {
      return { ok: false, error_code: 400, description: editFailure.description };
    }
    if (failures.has(method)) return { ok: false, error_code: 400, description: 'Bad Request' };
    return { ok: true, result: method === 'sendMessage' || method === 'sendInvoice' ? message : true };
  }) as Transformer);
  let updateId = 0;
  const send = async (update: Omit<Update, 'update_id'>) => {
    calls.length = 0;
    await bot.handleUpdate({ update_id: ++updateId, ...update });
    return calls.at(-1);
  };
  return {
    calls,
    failures,
    editFailure,
    send,
    command: (text: string) => send({ message: { ...message, text, entities: [{ type: 'bot_command', offset: 0, length: text.length }] } }),
    click: (data: string) => send({ callback_query: { id: 'query', from, message, chat_instance: 'chat', data } }),
  };
}

test('start offers three languages and unavailable checkout stays closed in the chosen language', async () => {
  const bot = botFixture(new UnconfiguredActivationProvider());
  expect((await bot.command('/start'))?.payload).toMatchObject({
    reply_markup: { inline_keyboard: [[
      { text: '🇬🇧 English', callback_data: 'lang:en' }, { text: '🇷🇺 Русский', callback_data: 'lang:ru' },
      { text: '🇨🇳 简体中文', callback_data: 'lang:zh' },
    ]] },
  });
  for (const [language, unavailable, noOrders] of [
    ['en', 'Transfers are temporarily paused', 'No orders yet.'],
    ['ru', 'Переводы временно приостановлены', 'Заказов пока нет.'],
    ['zh', '转账服务暂时暂停', '还没有订单。'],
  ] as const) {
    const menu = await bot.click(`lang:${language}`);
    expect(menu?.payload).toMatchObject({ text: expect.stringContaining(unavailable) });
    expect(menu?.payload).toMatchObject({ reply_markup: { inline_keyboard: [[{ callback_data: 'menu:orders' }]] } });
    expect((await bot.command('/status'))?.payload).toMatchObject({ text: expect.stringContaining(noOrders) });
    for (const action of ['activation:self', 'activation:friend']) {
      expect((await bot.click(action))?.payload).toMatchObject({ text: expect.stringContaining(unavailable) });
    }
    expect(await bot.send({ pre_checkout_query: {
      id: 'checkout', from, invoice_payload: 'old', currency: 'XTR', total_amount: 50,
    } })).toMatchObject({
      method: 'answerPreCheckoutQuery', payload: { ok: false, error_message: expect.stringContaining(unavailable) },
    });
  }
  expect(db.getRecentOrdersByBuyer(from.id)).toHaveLength(0);
  expect(db.getLanguage(202)).toBe('ru');
});

test('private restart sends a fresh language picker after blocking, unblocking or clearing history', async () => {
  const bot = botFixture({
    ready: true, readinessReason: '',
    inspectTarget: async () => { throw new Error('Unexpected wallet lookup'); },
    activate: async () => { throw new Error('Unexpected transfer'); },
  });
  await bot.click('lang:en');
  await bot.click('activation:friend');
  const user = { id: 42, first_name: 'Bot', is_bot: true };
  const member = { status: 'member', user } as const;
  const blocked = { status: 'kicked', user, until_date: 0 } as const;
  const change = { chat: message.chat, from, date: 100 };
  expect(await bot.send({ my_chat_member: { ...change, old_chat_member: member, new_chat_member: blocked } })).toBeUndefined();
  const picker = {
    method: 'sendMessage',
    payload: { chat_id: from.id, reply_markup: { inline_keyboard: [[
      { callback_data: 'lang:en' }, { callback_data: 'lang:ru' }, { callback_data: 'lang:zh' },
    ]] } },
  };
  expect(await bot.send({ my_chat_member: { ...change, old_chat_member: blocked, new_chat_member: member } })).toBeUndefined();
  expect(await bot.send({ message: { ...message, text: '123' } })).toBeUndefined();
  expect(db.getLanguage(from.id)).toBe('en');

  const language = vi.spyOn(db, 'getLanguage').mockImplementation(() => { throw new Error('Database unavailable'); });
  try {
    expect(await bot.command('/start')).toMatchObject(picker);
    bot.editFailure.description = 'Bad Request: message is not modified';
    expect(await bot.command('/start')).toMatchObject({ method: 'editMessageText', payload: { message_id: message.message_id } });
    expect(bot.calls.some(call => call.method === 'sendMessage')).toBe(false);
    bot.editFailure.description = 'Bad Request: message to edit not found';
    expect(await bot.send({ message: { ...message, text: '/start wallet' } })).toMatchObject(picker);
    expect(language).not.toHaveBeenCalled();
  } finally {
    language.mockRestore();
  }
  expect(await bot.send({ message: { ...message, text: '/start@other_bot' } })).toBeUndefined();
});

test('ready provider uses the selected language for recipient selection, invoice and order status', async () => {
  const bot = botFixture({
    ready: true, readinessReason: '',
    inspectTarget: async (userId) => ({ userId, username: null, alreadyActive: false, canActivate: true }),
    activate: async () => { throw new Error('Unexpected activation'); },
  });
  expect((await bot.click('lang:zh'))?.payload).toMatchObject({
    reply_markup: { inline_keyboard: [
      [{ text: `给自己 · ${env.PRICE_STARS} ⭐`, callback_data: 'activation:self' }],
      [{ text: `给他人 · ${env.PRICE_STARS} ⭐`, callback_data: 'activation:friend' }],
      [{ text: '我的订单', callback_data: 'menu:orders' }],
    ] },
  });
  await bot.click('activation:friend');
  expect((await bot.send({ message: { ...message, text: '@recipient' } }))?.payload).toMatchObject({
    reply_markup: { inline_keyboard: [[{ callback_data: 'menu:home' }]] },
  });
  expect(await bot.send({ message: { ...message, text: '202' } })).toMatchObject({
    method: 'sendInvoice', payload: { title: 'Gram 钱包激活', description: expect.stringContaining('202'), currency: 'XTR', prices: [{ amount: env.PRICE_STARS }] },
  });
  expect((await bot.click('menu:orders'))?.payload).toMatchObject({ text: expect.stringContaining('接收人 202') });
  await bot.click('activation:friend');
  await bot.click('menu:home');
  expect(await bot.send({ message: { ...message, text: '203' } })).toBeUndefined();
});

test('new invoices use the current price and existing invoices retain their checkout and receipt amount', async () => {
  const bot = botFixture({
    ready: true, readinessReason: '',
    inspectTarget: async userId => ({ userId, username: null, alreadyActive: true, canActivate: false }),
    activate: async () => { throw new Error('Unexpected transfer'); },
  });
  const configuredPrice = env.PRICE_STARS;
  try {
    env.PRICE_STARS = 50;
    await bot.click('activation:self');
    const oldOrder = db.getRecentOrdersByBuyer(from.id)[0]!;
    env.PRICE_STARS = 40;
    expect((await bot.click('activation:self'))?.payload).toMatchObject({ prices: [{ amount: 40 }] });
    const checkout = { id: 'checkout', from, invoice_payload: oldOrder.id, currency: 'XTR' };
    for (const [total_amount, ok] of [[40, false], [50, true]] as const) {
      expect((await bot.send({ pre_checkout_query: { ...checkout, total_amount } }))?.payload).toMatchObject({ ok });
    }
    const receipt = await bot.send({ message: { ...message, successful_payment: {
      currency: 'XTR', invoice_payload: oldOrder.id, total_amount: 50,
      telegram_payment_charge_id: 'old-price-charge', provider_payment_charge_id: '',
    } } });
    expect(receipt?.payload).toMatchObject({ text: expect.stringContaining('50 ⭐') });
  } finally {
    env.PRICE_STARS = configuredPrice;
  }
});

test('order history requested in a group opens only in the private chat', async () => {
  const bot = botFixture(new UnconfiguredActivationProvider());
  db.createPendingOrder({ id: 'private-order', buyerTgId: from.id, targetTgId: 202, expectedStars: 40,
    expiresAt: Date.now() + 60_000, maxPendingOrders: 1 });
  const result = await bot.send({ message: { ...message, chat: { type: 'group', id: -1, title: 'Group' },
    text: '/status', entities: [{ type: 'bot_command', offset: 0, length: 7 }] } });
  expect(result?.payload).toMatchObject({ reply_markup: { inline_keyboard: [[{ url: 'https://t.me/test_bot?start=orders' }]] } });
  expect(JSON.stringify(result?.payload)).not.toContain('private-order');
  expect((await bot.send({ message: { ...message, text: '/start orders',
    entities: [{ type: 'bot_command', offset: 0, length: 6 }] } }))?.payload).toMatchObject({ text: expect.stringContaining('private-order') });
});

test('an undelivered invoice releases the pending slot and the buyer can retry', async () => {
  const bot = botFixture({
    ready: true, readinessReason: '',
    inspectTarget: async userId => ({ userId, username: null, alreadyActive: true, canActivate: false }),
    activate: async () => { throw new Error('Unexpected transfer'); },
  });
  bot.failures.add('sendInvoice');
  await bot.click('activation:self');
  const [order] = db.getRecentOrdersByBuyer(from.id);
  expect(order?.status).toBe('EXPIRED');
  bot.failures.clear();
  expect((await bot.click('activation:self'))?.method).toBe('sendInvoice');
});

test('obsolete buttons return to the current menu without creating an order', async () => {
  const bot = botFixture({
    ready: true, readinessReason: '',
    inspectTarget: async () => { throw new Error('Unexpected wallet lookup'); },
    activate: async () => { throw new Error('Unexpected transfer'); },
  });
  expect((await bot.click('admin:test-gram'))?.payload).toMatchObject({ reply_markup: { inline_keyboard: [
    [{ callback_data: 'activation:self' }], [{ callback_data: 'activation:friend' }], [{ callback_data: 'menu:orders' }],
  ] } });
  expect(db.getRecentOrdersByBuyer(from.id)).toHaveLength(0);
});

test('language changes survive reopening SQLite and stay separate for each buyer', () => {
  const path = join(tmpdir(), `activator-languages-${crypto.randomUUID()}.sqlite`);
  const initial = new AppDatabase(path);
  try {
    initial.setLanguage(101, 'en');
    initial.setLanguage(202, 'zh');
    initial.setLanguage(101, 'ru');
  } finally {
    initial.close();
  }
  const reopened = new AppDatabase(path);
  try {
    expect(reopened.getLanguage(101)).toBe('ru');
    expect(reopened.getLanguage(202)).toBe('zh');
  } finally {
    reopened.close();
    unlinkSync(path);
  }
});
