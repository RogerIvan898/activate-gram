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
import { requestLogger } from '../src/utils/logger.js';

let db: AppDatabase;
const actualAdmins = env.ADMIN_IDS;
beforeEach(() => { db = new AppDatabase(':memory:'); env.ADMIN_IDS = []; delete from.language_code; });
afterEach(() => { db.close(); env.ADMIN_IDS = actualAdmins; });

const from: { id: number; first_name: string; is_bot: boolean; language_code?: string } = { id: 101, first_name: 'User', is_bot: false };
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
  bot.api.config.use((async (_prev, method, payload) => {
    calls.push({ method, payload });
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
    send,
    command: (text: string) => send({ message: { ...message, text, entities: [{ type: 'bot_command', offset: 0, length: text.length }] } }),
    click: (data: string) => send({ callback_query: { id: 'query', from, message, chat_instance: 'chat', data } }),
  };
}

test('activity identifies returning visitors without storing their message or callback contents', async () => {
  const sink: { info(record: { visitor: string }): void } = requestLogger;
  const log = vi.spyOn(sink, 'info');
  try {
    const bot = botFixture(new UnconfiguredActivationProvider());
    await bot.command('/start');
    await bot.click('menu:home');
    await bot.send({ message: { ...message, text: 'private text' } });
    await bot.click('private callback');
    await bot.send({ message: { ...message, from: { ...from, id: 202 }, text: 'private text' } });
    const visitor = expect.stringMatching(/^[a-f0-9]{24}$/);
    const actions = ['/start', 'menu:home', 'message', 'other_button', 'message'];
    expect(log.mock.calls).toEqual(actions.map((action, i) => [{ updateId: i + 1, action, visitor }]));
    const visits = log.mock.calls.map(([record]) => record.visitor);
    expect(new Set(visits.slice(0, 4)).size).toBe(1);
    expect(visits[4]).not.toBe(visits[0]);
  } finally {
    log.mockRestore();
  }
});

test('start follows the Telegram language, including changes and English fallback', async () => {
  const bot = botFixture(new UnconfiguredActivationProvider());
  db.setLanguage(from.id, 'zh');
  for (const [code, language, unavailable, noOrders] of [
    [undefined, 'en', 'Transfers are temporarily paused', 'No orders yet.'],
    ['RU-ru', 'ru', 'Переводы временно приостановлены', 'Заказов пока нет.'],
    ['zh-Hans-CN', 'zh', '转账服务暂时暂停', '还没有订单。'],
    ['fr', 'en', 'Transfers are temporarily paused', 'No orders yet.'],
  ] as const) {
    if (code) from.language_code = code;
    const menu = await bot.command('/start');
    expect(db.getLanguage(from.id)).toBe(language);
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
  expect(db.getLanguage(202)).toBe('en');
});

test('private restart opens the menu after unblocking and discards a pending recipient', async () => {
  const bot = botFixture({
    ready: true, readinessReason: '',
    inspectTarget: async () => { throw new Error('Unexpected wallet lookup'); },
    activate: async () => { throw new Error('Unexpected transfer'); },
  });
  from.language_code = 'en';
  await bot.click('activation:friend');
  const user = { id: 42, first_name: 'Bot', is_bot: true };
  const member = { status: 'member', user } as const;
  const blocked = { status: 'kicked', user, until_date: 0 } as const;
  const change = { chat: message.chat, from, date: 100 };
  expect(await bot.send({ my_chat_member: { ...change, old_chat_member: member, new_chat_member: blocked } })).toBeUndefined();
  const menu = { method: 'sendMessage', payload: { text: expect.stringContaining('Choose a recipient') } };
  expect(await bot.send({ my_chat_member: { ...change, old_chat_member: blocked, new_chat_member: member } })).toBeUndefined();
  expect(await bot.send({ message: { ...message, text: '123' } })).toBeUndefined();
  expect(db.getLanguage(from.id)).toBe('en');

  expect(await bot.command('/start')).toMatchObject(menu);
  expect(await bot.send({ message: { ...message, text: '/start wallet' } })).toMatchObject(menu);
  expect(await bot.send({ message: { ...message, text: '/start@other_bot' } })).toBeUndefined();
});

test('ready provider uses the Telegram language for recipient selection, invoice and order status', async () => {
  const bot = botFixture({
    ready: true, readinessReason: '',
    inspectTarget: async (userId) => ({ userId, username: null, alreadyActive: false, canActivate: true }),
    activate: async () => { throw new Error('Unexpected activation'); },
  });
  from.language_code = 'zh';
  expect((await bot.command('/start'))?.payload).toMatchObject({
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
    expect((await bot.send({ pre_checkout_query: { ...checkout, total_amount: 50 } }))?.payload).toMatchObject({ ok: true });
    expect((await bot.send({ pre_checkout_query: { ...checkout, id: 'second', total_amount: 50 } }))?.payload)
      .toMatchObject({ ok: false, error_message: expect.stringContaining('already in progress') });
    const receipt = await bot.send({ message: { ...message, successful_payment: {
      currency: 'XTR', invoice_payload: oldOrder.id, total_amount: 50,
      telegram_payment_charge_id: 'old-price-charge', provider_payment_charge_id: '',
    } } });
    expect(receipt?.payload).toMatchObject({ text: expect.stringContaining('50 ⭐') });
  } finally {
    env.PRICE_STARS = configuredPrice;
  }
});

test('group menus and old buttons never expose invoices or admin stats', async () => {
  env.ADMIN_IDS = [from.id];
  const bot = botFixture({
    ready: true, readinessReason: '',
    inspectTarget: async () => { throw new Error('Unexpected wallet lookup'); },
    activate: async () => { throw new Error('Unexpected transfer'); },
  });
  const group = { ...message, chat: { type: 'group' as const, id: -1, title: 'Group' } };
  const command = (text: string) => bot.send({ message: { ...group, text,
    entities: [{ type: 'bot_command', offset: 0, length: text.length }] } });
  const redirect = { method: 'sendMessage', payload: {
    reply_markup: { inline_keyboard: [[{ url: 'https://t.me/test_bot?start=wallet' }]] },
  } };
  expect(await command('/start')).toMatchObject(redirect);
  for (const data of ['activation:self', 'activation:friend']) {
    expect(await bot.send({ callback_query: { id: 'query', from, message: group, chat_instance: 'group', data } }))
      .toMatchObject(redirect);
    expect(bot.calls.map(call => call.method)).toEqual(['answerCallbackQuery', 'sendMessage']);
  }
  expect(await bot.send({ message: { ...group, text: '202' } })).toBeUndefined();
  expect(db.getRecentOrdersByBuyer(from.id)).toHaveLength(0);
  expect(await command('/admin')).toBeUndefined();
  expect(await bot.command('/admin')).toMatchObject({ method: 'sendMessage' });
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

test('double tap sends one invoice and a failed notification cannot block a paid order', async () => {
  const onPaid = vi.fn();
  const inspectTarget = vi.fn(async (userId: number) => ({ userId, username: null, alreadyActive: true, canActivate: false }));
  const bot = botFixture({
    ready: true, readinessReason: '',
    inspectTarget,
    activate: async () => { throw new Error('Unexpected transfer'); },
  }, onPaid);
  expect((await bot.click('activation:self'))?.method).toBe('sendInvoice');
  expect((await bot.click('activation:self'))?.payload).toMatchObject({ text: expect.stringContaining('already an invoice') });
  expect(inspectTarget).toHaveBeenCalledTimes(1);
  const orders = db.getRecentOrdersByBuyer(from.id);
  expect(orders).toHaveLength(1);
  const order = orders[0]!;
  expect(order.amountGram).toBe(env.ACTIVATION_AMOUNT_GRAM);
  const invoice = { invoice_payload: order.id, currency: 'XTR', total_amount: order.expectedStars };
  await bot.send({ pre_checkout_query: { ...invoice, id: 'query', from } });
  bot.failures.add('sendMessage');
  const payment = { ...invoice, telegram_payment_charge_id: 'paid-once', provider_payment_charge_id: '' };
  await bot.send({ message: { ...message, successful_payment: payment } });
  await bot.send({ message: { ...message, successful_payment: payment } });
  expect(onPaid).toHaveBeenCalledExactlyOnceWith(order.id);
  expect(db.getOrderById(order.id)?.status).toBe('PAID');
  expect((await bot.click('activation:self'))?.method).toBe('sendInvoice');
});

test('an unavailable recipient receives a wallet-specific response and no invoice', async () => {
  const bot = botFixture({
    ready: true, readinessReason: '',
    inspectTarget: async userId => ({ userId, username: null, alreadyActive: false, canActivate: false }),
    activate: async () => { throw new Error('Unexpected transfer'); },
  });
  from.language_code = 'ru';
  expect((await bot.click('activation:self'))?.payload).toMatchObject({ text: expect.stringContaining('Кошелёк получателя недоступен') });
  expect(db.getRecentOrdersByBuyer(from.id)).toHaveLength(0);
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

function walletMenus() {
  const inspectTarget = vi.fn(async (userId: number) => ({
    userId, username: null, alreadyActive: userId === from.id, canActivate: userId !== from.id,
  }));
  const resolveUsername = vi.fn(async (name: string) => name === 'example_user' ? 202 : undefined);
  const bot = botFixture({
    ready: true, readinessReason: '', inspectTarget, resolveUsername,
    activate: async () => { throw new Error('Unexpected transfer'); },
  });
  const input = (text: string) => bot.send({ message: { ...message, text } });
  const choose = async () => {
    const reply = await bot.click('activation:friend');
    expect(reply).toMatchObject({ method: 'sendMessage', payload: {
      parse_mode: 'HTML', reply_markup: { keyboard: [
        [{ style: 'primary', request_users: { user_is_bot: false, max_quantity: 1, request_username: true } }],
        [{ text: expect.any(String) }],
      ] },
    } });
    const payload = reply!.payload as { reply_markup: { keyboard: { request_users: { request_id: number } }[][] } };
    return payload.reply_markup.keyboard[0]![0]!.request_users.request_id;
  };
  const share = (request_id: number, user_id: number, username?: string) => bot.send({
    message: { ...message, users_shared: { request_id, users: [{ user_id, ...(username && { username }) }] } },
  });
  return { ...bot, input, choose, share, resolveUsername, inspectTarget };
}

test.each(['ru', 'en', 'zh'])('menu, help and native invoice share a localized flow in %s', async language => {
  from.language_code = language;
  const bot = walletMenus();
  const menu = await bot.command('/start');
  expect(menu?.payload).toMatchObject({
    parse_mode: 'HTML', text: expect.stringContaining(`<b>${env.PRICE_STARS} ⭐</b>`),
    reply_markup: { inline_keyboard: [
      [{ style: 'success', callback_data: 'activation:self' }],
      [{ style: 'primary', callback_data: 'activation:friend' }], [{ callback_data: 'menu:orders' }],
    ] },
  });
  expect(await bot.input('hello')).toEqual(menu);
  const help = await bot.command('/help');
  expect(help?.payload).toMatchObject({ parse_mode: 'HTML', text: expect.stringContaining('@' + env.SUPPORT_USERNAME) });
  expect(await bot.command('/paysupport')).toEqual(help);
  expect((await bot.click('menu:help'))?.method).toBe('editMessageText');
  const invoice = await bot.click('activation:self');
  const [order] = db.getRecentOrdersByBuyer(from.id);
  expect(invoice).toMatchObject({ method: 'sendInvoice', payload: {
    payload: order!.id, description: expect.stringContaining('ID 101'),
    reply_markup: { inline_keyboard: [
      [{ pay: true, style: 'success', text: expect.stringContaining(`${order!.expectedStars} ⭐`) }],
      [{ callback_data: 'change:' + order!.id }, { callback_data: 'cancel:' + order!.id }],
    ] },
  } });
});

test('a stale contact, an ID mismatch and a replay cannot create invoices', async () => {
  const bot = walletMenus();
  const request = await bot.choose();
  expect(await bot.share(request + 1, 202, 'example_user')).toBeUndefined();
  expect(bot.resolveUsername).not.toHaveBeenCalled();
  expect((await bot.share(request, 303, 'example_user'))?.payload).toMatchObject({
    text: expect.stringContaining('verify the recipient'),
  });
  expect(bot.inspectTarget).not.toHaveBeenCalled();
  expect(await bot.share(request, 202, 'example_user')).toMatchObject({
    method: 'sendInvoice', payload: { description: expect.stringContaining('@example_user (ID 202)') },
  });
  expect(bot.calls).toContainEqual(expect.objectContaining({ method: 'sendMessage',
    payload: expect.objectContaining({ reply_markup: { remove_keyboard: true } }) }));
  expect(await bot.share(request, 202, 'example_user')).toBeUndefined();
  expect(bot.inspectTarget).toHaveBeenCalledExactlyOnceWith(202);
  expect(db.getRecentOrdersByBuyer(from.id)).toHaveLength(1);
});

test('recipient selection accepts a verified username after a typo and a shared ID without a username', async () => {
  const bot = walletMenus();
  await bot.choose();
  await bot.input('@<invalid>');
  expect(bot.resolveUsername).not.toHaveBeenCalled();
  await bot.input('@missing');
  expect(bot.inspectTarget).not.toHaveBeenCalled();
  expect((await bot.input('@example_user'))?.method).toBe('sendInvoice');
  expect(bot.inspectTarget).toHaveBeenCalledWith(202);
  const request = await bot.choose();
  expect((await bot.share(request, 303))?.method).toBe('sendInvoice');
  expect(db.getRecentOrdersByBuyer(from.id).map(order => order.targetTgId)).toEqual([303, 202]);
});

test('help, the keyboard back button and history leave contact selection without accepting stale replies', async () => {
  from.language_code = 'ru';
  const bot = walletMenus();
  for (const back of [() => bot.input('‹ В меню'), () => bot.command('/help'), () => bot.command('/status')]) {
    const request = await bot.choose();
    await back();
    expect(bot.calls[0]?.payload).toMatchObject({ reply_markup: { remove_keyboard: true } });
    expect(await bot.share(request, 202)).toBeUndefined();
    expect(await bot.input('202')).toBeUndefined();
  }
  expect(bot.inspectTarget).not.toHaveBeenCalled();
});

test('a stale back key clears the picker after a restart even if Telegram rejects editing the keyboard', async () => {
  const bot = walletMenus();
  from.language_code = 'en';
  bot.failures.add('editMessageReplyMarkup');
  const menu = await bot.input('‹ В меню');
  expect(bot.calls[0]?.payload).toMatchObject({ reply_markup: { remove_keyboard: true } });
  expect(menu).toMatchObject({ method: 'sendMessage', payload: {
    text: expect.stringContaining('Choose a recipient'), reply_markup: { inline_keyboard: expect.any(Array) },
  } });
  expect(bot.inspectTarget).not.toHaveBeenCalled();
});

test('change recipient closes the old invoice and cancellation cannot interrupt checkout', async () => {
  const bot = walletMenus();
  await bot.click('activation:self');
  const first = db.getRecentOrdersByBuyer(from.id)[0]!;
  expect(db.cancelInvoice(first.id, 999)).toBe(false);
  expect(await bot.click('change:' + first.id)).toMatchObject({ method: 'sendMessage',
    payload: { reply_markup: { keyboard: expect.any(Array) } } });
  expect(db.getOrderById(first.id)?.status).toBe('EXPIRED');
  const checkout = { id: 'q', from, currency: 'XTR', total_amount: first.expectedStars };
  expect((await bot.send({ pre_checkout_query: { ...checkout, invoice_payload: first.id } }))?.payload)
    .toMatchObject({ ok: false });
  await bot.input('202');
  const second = db.getRecentOrdersByBuyer(from.id)[0]!;
  expect(second.targetTgId).toBe(202);
  expect((await bot.send({ pre_checkout_query: { ...checkout, invoice_payload: second.id } }))?.payload)
    .toMatchObject({ ok: true });
  expect(await bot.click('cancel:' + second.id)).toMatchObject({ method: 'answerCallbackQuery',
    payload: { show_alert: true, text: expect.stringContaining('already in progress') } });
  expect(db.getOrderById(second.id)?.status).toBe('PENDING_PAYMENT');
  expect((await bot.command('/status'))?.payload).toMatchObject({ text: expect.stringContaining('Confirming payment') });
});

test('history paginates only this buyer’s orders and shows a copyable, escaped receipt', async () => {
  const bot = walletMenus();
  const input = { buyerTgId: from.id, targetTgId: 555, amountGram: '0.12', expectedStars: 32,
    expiresAt: Date.now() + 60_000, maxPendingOrders: 5 };
  db.createPendingOrder({ ...input, id: 'old&<order>' });
  const checkout = { orderId: 'old&<order>', buyerTgId: from.id, currency: 'XTR', totalAmount: 32 };
  expect(db.approveCheckout(checkout)).toBe('approved');
  expect(db.confirmStarsPayment({ ...checkout, chargeId: 'charge' })).toBe('paid');
  expect(db.claimNextPaidOrder()?.id).toBe(checkout.orderId);
  const hash = 'a'.repeat(64);
  db.markOrderCompleted(checkout.orderId, hash);
  await bot.click('activation:self');
  const id = db.getRecentOrdersByBuyer(from.id)[0]!.id;
  await bot.click('cancel:' + id);
  db.createPendingOrder({ ...input, id: 'another-buyer', buyerTgId: 999 });
  expect(db.getBuyerSummary(from.id)).toEqual({ total: 2, completed: 1, active: 0 });
  expect((await bot.click('menu:orders'))?.payload).toMatchObject({ text: expect.stringContaining('Invoice cancelled') });
  const receipt = await bot.click('orders:1');
  expect(receipt?.payload).toMatchObject({ text: expect.stringContaining('<code>old&amp;&lt;order&gt;</code>') });
  expect(receipt?.payload).toMatchObject({ text: expect.stringContaining('0.12 GRAM') });
  expect(receipt?.payload).toMatchObject({ reply_markup: { inline_keyboard: [
    [{ copy_text: { text: hash } }], [{ callback_data: 'orders:0' }, { callback_data: 'refresh:1' }],
    [{ callback_data: 'menu:home' }, { callback_data: 'menu:help' }],
  ] } });
  expect(await bot.click('refresh:1')).toEqual(receipt);
  expect(JSON.stringify((await bot.click('orders:99999999'))?.payload)).not.toContain('another-buyer');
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
