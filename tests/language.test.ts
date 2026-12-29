import { afterEach, beforeEach, expect, vi, test } from 'vitest';
import { unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InlineKeyboard, type Transformer } from 'grammy';
import type { InlineKeyboardMarkup, Opts, Update } from 'grammy/types';
import { createDevWallet, invoiceMessage } from '../scripts/dev-wallet.js';
import { UnconfiguredActivationProvider, type ActivationProvider } from '../src/activation/provider.js';
import { createBot } from '../src/bot/bot.js';
import { messages, type Appearance } from '../src/bot/messages.js';
import { historyScreen, orderCard } from '../src/bot/screens.js';
import { AppDatabase } from '../src/db/database.js';
import { env } from '../src/config/env.js';
import { requestLogger } from '../src/utils/logger.js';

let db: AppDatabase;
const actualAdmins = env.ADMIN_IDS;
beforeEach(() => { db = new AppDatabase(':memory:'); env.ADMIN_IDS = []; delete from.language_code; });
afterEach(() => { db.close(); env.ADMIN_IDS = actualAdmins; });

const from: { id: number; first_name: string; is_bot: boolean; language_code?: string } = { id: 101, first_name: 'User', is_bot: false };
const message = { message_id: 1, date: 1, from, chat: { id: from.id, first_name: 'User', type: 'private' as const } };

function botFixture(provider: ActivationProvider, onPaid: (id: string) => void = () => {}, appearance?: Appearance, distinctIds = false) {
  const calls: { method: string; payload: unknown }[] = [];
  const failures = new Set<string>();
  let seq = 100;
  const visible = new Map<number, { text?: string; payload?: string; reply_markup?: InlineKeyboardMarkup }>();
  const bot = createBot(db, provider, onPaid, (async (_prev, method, payload) => {
    calls.push({ method, payload });
    if (failures.has(method)) return { ok: false, error_code: 400, description: 'Bad Request' };
    if (method === 'editMessageText' && failures.has('unchanged')) {
      return { ok: false, error_code: 400, description: 'Bad Request: message is not modified' };
    }
    if (distinctIds) {
      const params = payload as { message_id: number; text?: string; payload?: string; reply_markup?: InlineKeyboardMarkup };
      if (method === 'sendMessage' || method === 'sendInvoice') {
        visible.set(++seq, params);
        return { ok: true, result: { ...message, message_id: seq } };
      }
      if (method === 'deleteMessage') visible.delete(params.message_id);
      if (method === 'editMessageText' || method === 'editMessageReplyMarkup') {
        if (!visible.has(params.message_id)) return { ok: false, error_code: 400, description: 'Bad Request: message to edit not found' };
        visible.set(params.message_id, { ...visible.get(params.message_id), ...params });
      }
    }
    if (failures.has('premium') && JSON.stringify(payload).includes('icon_custom_emoji_id')) {
      return { ok: false, error_code: 400, description: 'Bad Request: PREMIUM_ACCOUNT_REQUIRED' };
    }
    if (failures.has('stripped') && method === 'sendMessage') {
      return { ok: true, result: { ...message, reply_markup: { inline_keyboard: [[{ text: 'Profile', callback_data: 'menu:profile' }]] } } };
    }
    return { ok: true, result: method === 'sendMessage' || method === 'sendInvoice' ? message : true };
  }) as Transformer, appearance);
  bot.botInfo = {
    id: 42, first_name: 'Bot', username: 'test_bot', is_bot: true, can_join_groups: true,
    can_read_all_group_messages: false, supports_inline_queries: false, can_connect_to_business: false,
    has_main_web_app: false, has_topics_enabled: false, allows_users_to_create_topics: false,
    can_manage_bots: false, supports_join_request_queries: false,
  };
  let updateId = 0;
  const send = async (update: Omit<Update, 'update_id'>) => {
    calls.length = 0;
    await bot.handleUpdate({ update_id: ++updateId, ...update });
    return calls.at(-1);
  };
  return {
    calls,
    visible,
    info: bot.botInfo,
    notices: bot.notices,
    tap: (data: string, id = [...visible.keys()].at(-1)!) => {
      const markup = visible.get(id)?.reply_markup;
      return send({ callback_query: { id: 'query', from, chat_instance: 'chat', data, message: {
        ...message, message_id: id, from: bot.botInfo, ...(markup && { reply_markup: markup }),
      } } });
    },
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
    if (language === 'ru') expect(menu?.payload).toMatchObject({ text: expect.stringContaining('💎 <b>Gram Wallet</b>') });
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
      [{ text: '👛 给自己', callback_data: 'activation:self' }],
      [{ text: '🎁 给他人', callback_data: 'activation:friend' }],
      [{ text: '👤 个人资料', callback_data: 'menu:profile' }, { text: 'ℹ️ 使用说明', callback_data: 'menu:help' }],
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
  expect(await command('/profile')).toBeUndefined();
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
    [{ callback_data: 'activation:self' }], [{ callback_data: 'activation:friend' }], [{ callback_data: 'menu:profile' }, { callback_data: 'menu:help' }],
  ] } });
  expect(db.getRecentOrdersByBuyer(from.id)).toHaveLength(0);
});

function walletMenus(appearance?: Appearance, distinctIds = false) {
  const inspectTarget = vi.fn(async (userId: number) => ({
    userId, username: null, alreadyActive: userId === from.id, canActivate: userId !== from.id,
  }));
  const resolveUsername = vi.fn(async (name: string) => name === 'example_user' ? 202 : undefined);
  const bot = botFixture({
    ready: true, readinessReason: '', inspectTarget, resolveUsername,
    activate: async () => { throw new Error('Unexpected transfer'); },
  }, undefined, appearance, distinctIds);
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
    parse_mode: 'HTML', text: expect.stringContaining(`<b>${env.PRICE_STARS} ⭐️</b>\n\n`),
    reply_markup: { inline_keyboard: [
      [{ style: 'success', text: expect.stringMatching(/^👛 .+/u), callback_data: 'activation:self' }],
      [{ style: 'primary', text: expect.stringMatching(/^🎁 .+/u), callback_data: 'activation:friend' }],
      [{ callback_data: 'menu:profile', text: expect.stringMatching(/^👤 .+/u) },
        { callback_data: 'menu:help', text: expect.stringMatching(/^ℹ️ .+/u) }],
    ] },
  });
  const offer = (menu!.payload as { text: string }).text;
  const amount = language === 'ru' ? env.ACTIVATION_AMOUNT_GRAM.replace('.', ',') : env.ACTIVATION_AMOUNT_GRAM;
  const joiner = language === 'ru' ? ' за ' : language === 'en' ? ' for ' : '  ·  ';
  expect(offer.split('\n')[0]).toBe(`💎 <b>${amount} GRAM</b>${joiner}<b>${env.PRICE_STARS} ⭐️</b>`);
  expect(offer).not.toContain('<blockquote>');
  expect(offer.match(/<b>[^<]+<\/b>/gu)).toHaveLength(4);
  expect(await bot.input('hello')).toEqual(menu);
  expect(JSON.stringify(menu?.payload).split('⭐')).toHaveLength(2);
  const profile = await bot.click('menu:profile');
  expect(profile).toMatchObject({ method: 'editMessageText', payload: {
    text: expect.stringContaining('Telegram ID   <code>101</code>'),
    reply_markup: { inline_keyboard: [[{ callback_data: 'menu:orders', style: 'primary', text: expect.stringMatching(/^🧾 .+ · 0$/u) },
      { copy_text: { text: '101' }, text: expect.stringMatching(/^📋 .+ID$/u) }],
      [{ callback_data: 'menu:help', text: expect.stringMatching(/^ℹ️ .+/u) },
        { callback_data: 'menu:home', text: expect.stringMatching(/^‹ .+/u) }]] },
  } });
  expect(JSON.stringify([menu, profile])).not.toMatch(/tg-emoji|icon_custom_emoji_id/);
  expect((await bot.command('/profile'))?.payload).toMatchObject({ text: expect.stringContaining('<code>User</code>') });
  const help = await bot.command('/help');
  expect(help?.payload).toMatchObject({ parse_mode: 'HTML', text: expect.stringContaining('/status'),
    reply_markup: { inline_keyboard: [[{ callback_data: 'menu:orders' }],
      [{ callback_data: 'menu:profile' }, { callback_data: 'menu:home' }]] } });
  expect(JSON.stringify(help)).not.toMatch(/t\.me|@support|поддержк|contact support|客服/i);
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

test('switching styles keeps the current buyer, navigation and spend intact without creating invoices', async () => {
  from.language_code = 'ru';
  const appearance: Appearance = { style: 'classic' };
  const bot = walletMenus(appearance);
  const purchase = { buyerTgId: from.id, orderId: 'paid', currency: 'XTR', totalAmount: 17 };
  db.createPendingOrder({ buyerTgId: from.id, id: 'paid', targetTgId: 202, expectedStars: 17,
    expiresAt: Date.now() + 60_000, maxPendingOrders: 3 });
  expect(db.approveCheckout(purchase)).toBe('approved');
  expect(db.confirmStarsPayment({ ...purchase, chargeId: 'paid-once' })).toBe('paid');
  for (const [style, layout, homeLayout] of [
    ['classic', [2, 2], [1, 1, 2]],
    ['compact', [1, 2], [2, 2]],
    ['color', [1, 2, 1], [1, 1, 2]],
  ] as const) {
    appearance.style = style;
    for (const page of ['profile', 'help', 'orders', 'profile', 'home']) {
      const result = await bot.click('menu:' + page);
      expect(bot.calls.map(c => c.method)).toEqual(['answerCallbackQuery', 'editMessageText']);
      const screen = result?.payload as { text: string; reply_markup: { inline_keyboard: { callback_data?: string }[][] } };
      const rows = screen.reply_markup.inline_keyboard;
      const actions = rows.flat().map(b => b.callback_data);
      expect(JSON.stringify(screen)).not.toMatch(/tg-emoji|icon_custom_emoji_id/);
      if (page === 'profile') {
        expect(screen.text).toContain('👤 <b>Профиль</b> · <code>User</code>');
        expect(screen.text).toContain(style === 'classic' ? '🕓 В обработке   <b>1</b>' : 'В обработке <b>1</b>');
        expect(screen.text).toContain('Потрачено   <b>17 ⭐</b>');
        expect(rows.map(row => row.length)).toEqual(layout);
        expect(actions).toEqual(expect.arrayContaining(['menu:home', 'menu:orders', 'menu:help']));
      } else if (page === 'home') {
        expect(screen.text).toMatch(/^💎 <b>[^<]+ GRAM<\/b> за <b>\d+ ⭐️<\/b>\n\n<b>Активируем<\/b> новый кошелёк\nили <b>пополним<\/b> уже активный\.\n\nКому отправить\?$/u);
        expect(rows.map(row => row.length)).toEqual(homeLayout);
        expect(actions).toEqual(['activation:self', 'activation:friend', 'menu:profile', 'menu:help']);
      } else {
        if (page === 'orders' && style !== 'compact') expect(screen.text).toContain('В обработке <b>1</b>');
        expect(actions).toEqual(expect.arrayContaining(['menu:profile', 'menu:home']));
      }
    }
  }
  expect(db.getBuyerSummary(from.id)).toEqual({ total: 1, completed: 0, active: 1, spentStars: 17 });
  expect(bot.inspectTarget).not.toHaveBeenCalled();
});

test('profile escapes account names, handles zero spend and leaves no stale contact picker', async () => {
  from.language_code = 'ru';
  const bot = walletMenus();
  const request = await bot.choose();
  await bot.send({ message: { ...message, from: { ...from, first_name: '<x> &\n✅ test' }, text: '/profile',
    entities: [{ type: 'bot_command', offset: 0, length: 8 }] } });
  expect(bot.calls[0]?.payload).toMatchObject({ text: expect.stringContaining('<code>&lt;x&gt; &amp; ✅ test</code>'),
    reply_markup: { remove_keyboard: true } });
  expect(bot.calls[0]?.payload).toMatchObject({ text: expect.stringContaining('Потрачено   <b>0 ⭐</b>') });
  expect(bot.calls[0]?.payload).toMatchObject({ text: expect.stringContaining('🕓 В обработке   <b>0</b>') });
  expect(await bot.share(request, 202)).toBeUndefined();
  expect((await bot.click('menu:orders'))?.payload).toMatchObject({ text: expect.stringContaining('Заказов пока нет.'),
    reply_markup: { inline_keyboard: [[{ callback_data: 'menu:profile' }, { callback_data: 'menu:home' }]] } });
});

test('a non-Premium bot sends a complete emoji menu on the first request without retrying', async () => {
  from.language_code = 'ru';
  const bot = walletMenus();
  bot.failures.add('premium');
  const menu = await bot.command('/start');
  expect(bot.calls.map(c => c.method)).toEqual(['sendMessage']);
  expect(bot.calls[0]?.payload).toMatchObject({
    text: `💎 <b>${env.ACTIVATION_AMOUNT_GRAM.replace('.', ',')} GRAM</b> за <b>${env.PRICE_STARS} ⭐️</b>\n\n<b>Активируем</b> новый кошелёк\nили <b>пополним</b> уже активный.\n\nКому отправить?`,
  });
  expect(JSON.stringify(menu)).not.toMatch(/tg-emoji|icon_custom_emoji_id/);
  expect(menu?.payload).toMatchObject({ reply_markup: { inline_keyboard: [
    [{ style: 'success', text: '👛 Себе' }],
    [{ style: 'primary', text: '🎁 Другу' }],
    [{ text: '👤 Профиль' }, { text: 'ℹ️ Инструкция' }],
  ] } });
});

test('plain emoji survive a Telegram response without icon metadata and require no keyboard repair', async () => {
  from.language_code = 'ru';
  const bot = walletMenus();
  bot.failures.add('stripped');
  const initial = await bot.command('/start');
  expect(bot.calls.map(call => call.method)).toEqual(['sendMessage']);
  expect(initial?.payload).toMatchObject({ chat_id: from.id });
  expect(JSON.stringify(initial)).toContain('👤 Профиль');
  const reopened = await bot.click('menu:home');
  expect(reopened?.payload).toMatchObject({ message_id: message.message_id, chat_id: from.id });
  expect(JSON.stringify(reopened)).toContain('👤 Профиль');
  expect(JSON.stringify([initial, reopened])).not.toMatch(/tg-emoji|icon_custom_emoji_id/);
  expect(bot.calls.map(call => call.method)).toEqual(['answerCallbackQuery', 'editMessageText']);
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

test.each([
  ['ru', 'Спасибо за доверие! 💙'],
  ['en', 'Thank you for trusting us! 💙'],
  ['zh', '感谢您的信任！💙'],
] as const)('only the completed %s receipt thanks the buyer, once after the hash', (language, thanks) => {
  const t = messages[language];
  const order = db.createPendingOrder({ id: 'transfer', buyerTgId: from.id, targetTgId: 202, expectedStars: 40,
    amountGram: '0.1', expiresAt: Date.now() + 60_000, maxPendingOrders: 5 });
  const completed = { ...order, status: 'COMPLETED' as const, activationRef: 'a'.repeat(64), paymentRef: 'charge' };
  const receipt = orderCard(t, completed);
  expect(receipt).toContain(`✅ <b>${t.status.COMPLETED}</b>`);
  expect(receipt.endsWith(`<code>${completed.activationRef}</code>\n\n${thanks}`)).toBe(true);
  expect(receipt.split(thanks)).toHaveLength(2);
  expect(t.paid(order.id, order.expectedStars)).not.toContain(thanks);
  for (const status of ['PENDING_PAYMENT', 'PAID', 'PROCESSING', 'RECONCILIATION_REQUIRED', 'FAILED',
    'REFUND_REQUIRED', 'REFUNDED', 'EXPIRED'] as const) {
    expect(orderCard(t, { ...order, status })).not.toContain(thanks);
  }
  const summary = { total: 1, completed: 1, active: 0, spentStars: 40 };
  expect(historyScreen(t, completed, 0, summary).text).not.toContain(thanks);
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
  expect(db.getBuyerSummary(from.id)).toEqual({ total: 2, completed: 1, active: 0, spentStars: 32 });
  expect((await bot.click('menu:orders'))?.payload).toMatchObject({ text: expect.stringContaining('Invoice cancelled') });
  const receipt = await bot.click('orders:1');
  expect(receipt?.payload).toMatchObject({ text: expect.stringContaining('<code>old&amp;&lt;order&gt;</code>') });
  expect(receipt?.payload).toMatchObject({ text: expect.stringContaining('0.12 GRAM') });
  expect(receipt?.payload).toMatchObject({ reply_markup: { inline_keyboard: [
    [{ copy_text: { text: hash } }], [{ callback_data: 'orders:0' }, { callback_data: 'refresh:1' }],
    [{ callback_data: 'menu:profile' }, { callback_data: 'menu:home' }],
  ] } });
  expect(await bot.click('refresh:1')).toEqual(receipt);
  expect(JSON.stringify((await bot.click('orders:99999999'))?.payload)).not.toContain('another-buyer');
});

test('restarts, typing, navigation, stale menus and back leave one temporary bot card', async () => {
  const bot = walletMenus(undefined, true);
  for (const command of ['/start', '/start', '/profile', '/help', '/status']) {
    await bot.command(command);
    expect(bot.visible.size).toBe(1);
  }
  await bot.input('hello');
  const [latest] = [...bot.visible.keys()];
  expect(bot.visible.size).toBe(1);
  for (const action of ['menu:profile', 'menu:orders', 'menu:home', 'menu:help', 'menu:home']) {
    await bot.tap(action);
    expect([...bot.visible.keys()]).toEqual([latest]);
    expect(bot.calls.map(call => call.method)).toEqual(['answerCallbackQuery', 'editMessageText']);
  }
  bot.visible.set(5, { reply_markup: new InlineKeyboard().text('Profile', 'menu:profile') });
  await bot.tap('menu:profile', 5);
  expect([...bot.visible.keys()]).toEqual([latest]);
  expect(bot.visible.get(latest!)?.text).toContain('Telegram ID');
  await bot.tap('menu:home');
  await bot.tap('activation:friend');
  for (const text of ['abc', '@missing', '@invalid!', '‹ В меню']) {
    await bot.input(text);
    expect(bot.visible.size).toBe(1);
  }
  expect([...bot.visible.values()][0]?.text).toContain('Choose a recipient');
  await bot.tap('activation:friend');
  bot.failures.add('editMessageReplyMarkup');
  await bot.command('/help');
  expect(bot.visible.size).toBe(1);
  expect([...bot.visible.values()][0]?.reply_markup?.inline_keyboard).toBeDefined();
  await bot.input('202');
  expect(bot.inspectTarget).not.toHaveBeenCalled();
});

test('recipient and correction prompts disappear on billing, only explicitly cancelled bills are removed', async () => {
  const bot = walletMenus(undefined, true);
  await bot.command('/start');
  await bot.tap('activation:friend');
  await bot.input('@missing');
  await bot.input('@example_user');
  expect(bot.visible.size).toBe(1);
  const first = db.getRecentOrdersByBuyer(from.id)[0]!;
  expect([...bot.visible.values()][0]?.payload).toBe(first.id);
  await bot.tap('change:' + first.id);
  expect(bot.visible.size).toBe(1);
  expect([...bot.visible.values()][0]?.reply_markup).toHaveProperty('keyboard');
  await bot.input('303');
  const second = db.getRecentOrdersByBuyer(from.id)[0]!;
  expect(bot.visible.size).toBe(1);
  const [bill] = [...bot.visible.keys()];
  await bot.command('/start');
  await bot.tap('activation:self');
  const third = db.getRecentOrdersByBuyer(from.id)[0]!;
  expect([...bot.visible.values()].map(v => v.payload)).toEqual([second.id, third.id]);
  await bot.tap('cancel:' + second.id, bill);
  expect(bot.visible.has(bill!)).toBe(false);
  expect([...bot.visible.values()].map(v => v.payload)).toEqual([third.id, undefined]);
  expect(db.getOrderById(third.id)?.status).toBe('PENDING_PAYMENT');
  await bot.tap('cancel:' + third.id, [...bot.visible.keys()][0]);
  expect(bot.visible.size).toBe(1);
  expect([...bot.visible.values()][0]?.text).toContain('Choose a recipient');
});

test('an unchanged edit is a no-op, missing cards recover and failed cleanup never voids a delivered invoice', async () => {
  const bot = walletMenus(undefined, true);
  await bot.command('/start');
  bot.failures.add('unchanged');
  await bot.tap('menu:home');
  expect(bot.calls.map(c => c.method)).toEqual(['answerCallbackQuery', 'editMessageText']);
  bot.failures.clear();
  const [deleted] = [...bot.visible.keys()];
  bot.visible.clear();
  await bot.tap('menu:profile', deleted);
  expect(bot.visible.size).toBe(1);
  expect([...bot.visible.values()][0]?.text).toContain('Telegram ID');
  await bot.tap('menu:home');
  await bot.tap('activation:friend');
  bot.failures.add('sendInvoice');
  await bot.input('202');
  expect(bot.visible.size).toBe(1);
  expect(db.getRecentOrdersByBuyer(from.id)[0]?.status).toBe('EXPIRED');
  bot.failures.clear();
  await bot.tap('menu:home');
  bot.failures.add('deleteMessage');
  await bot.tap('activation:self');
  expect(db.getRecentOrdersByBuyer(from.id)[0]?.status).toBe('PENDING_PAYMENT');
  expect(bot.calls.filter(call => call.method === 'sendInvoice')).toHaveLength(1);
  expect(bot.calls.filter(call => call.method === 'sendMessage')).toHaveLength(0);
});

async function paidTransfer() {
  from.language_code = 'ru';
  const bot = walletMenus(undefined, true);
  await bot.command('/start');
  await bot.tap('activation:self');
  const order = db.getRecentOrdersByBuyer(from.id)[0]!;
  const bill = { currency: 'XTR', invoice_payload: order.id, total_amount: order.expectedStars };
  await bot.send({ pre_checkout_query: { ...bill, id: 'checkout', from } });
  await bot.send({ message: { ...message, successful_payment: { ...bill,
    telegram_payment_charge_id: 'transfer-once', provider_payment_charge_id: '' } } });
  const [id, card] = [...bot.visible.entries()].at(-1)!;
  expect(card.text).toContain('Оплата получена');
  expect(card.text).not.toContain(messages.ru.transferThanks);
  const restarted = walletMenus(undefined, true);
  restarted.visible.set(id, card);
  return { restarted, id, order };
}

test('a queued payment survives a bot restart and the worker updates the same receipt once', async () => {
  const { restarted, id, order } = await paidTransfer();
  await restarted.notices.recover();
  expect(restarted.calls).toEqual([]);
  expect(db.claimNextPaidOrder()?.id).toBe(order.id);
  const hash = 'b'.repeat(64);
  db.markOrderCompleted(order.id, hash);
  await restarted.notices.publish(order);
  await restarted.notices.recover();
  expect(restarted.calls).toEqual([{ method: 'editMessageText', payload: expect.objectContaining({
    chat_id: from.id, message_id: id, text: expect.stringContaining(hash + '</code>\n\nСпасибо за доверие! 💙'),
  }) }]);
  expect(restarted.visible.get(id)?.reply_markup?.inline_keyboard[0]?.[0]).toMatchObject({ copy_text: { text: hash } });
  expect(db.claimNextPaidOrder()).toBeNull();
});

test.each(['COMPLETED', 'RECONCILIATION_REQUIRED', 'REFUND_REQUIRED', 'REFUNDED'] as const)(
  'after a restart a missing %s notice is restored without repeating the payment or transfer', async status => {
    const { restarted, id, order } = await paidTransfer();
    expect(db.claimNextPaidOrder()?.id).toBe(order.id);
    if (status === 'COMPLETED') db.markOrderCompleted(order.id, 'hash');
    else if (status === 'RECONCILIATION_REQUIRED') db.markOrderReconciliationRequired(order.id, 'unknown');
    else {
      db.markOrderFailed(order.id, 'not sent');
      if (status === 'REFUNDED') db.markOrderRefunded(order.id);
    }
    restarted.failures.add('editMessageText');
    await restarted.notices.recover();
    expect(restarted.visible.get(id)?.text).toContain('Оплата получена');
    restarted.failures.clear();
    await restarted.notices.recover();
    await restarted.notices.recover();
    expect(restarted.calls.map(c => c.method)).toEqual(['editMessageText', 'editMessageText']);
    const result = restarted.visible.get(id)?.text;
    expect(result).toContain(order.id);
    if (status === 'COMPLETED') expect(result).toContain(messages.ru.transferThanks);
    else expect(result).not.toContain(messages.ru.transferThanks);
    if (status === 'RECONCILIATION_REQUIRED') expect(result).toContain(messages.ru.reviewHint);
    if (status === 'REFUND_REQUIRED') expect(result).toBe(messages.ru.refundFailed(order.id));
    if (status === 'REFUNDED') expect(result).toBe(messages.ru.refunded(order.id));
    expect(db.getOrderById(order.id)?.status).toBe(status);
    expect(db.claimNextPaidOrder()).toBeNull();
  },
);

test('payment progress becomes one receipt, independent of navigation and other orders', async () => {
  const bot = walletMenus(undefined, true);
  const keyboard = new InlineKeyboard().text('Menu', 'receipt:home');
  const order = { id: 'one', buyerTgId: from.id };
  const sending = bot.notices.paid(order.id, from.id, 'queued', keyboard);
  const finishing = bot.notices.finish(order, 'done', keyboard);
  await Promise.all([sending, finishing]);
  expect([...bot.visible.values()].map(v => v.text)).toEqual(['done']);
  const [receipt] = [...bot.visible.keys()];
  await bot.tap('receipt:home', receipt);
  await bot.tap('menu:profile');
  await bot.tap('receipt:home', receipt);
  expect(bot.visible.get(receipt!)?.text).toBe('done');
  expect(bot.visible.size).toBe(2);
  const other = await bot.notices.paid('other', from.id, 'queued', keyboard);
  bot.visible.delete(other!);
  await bot.notices.finish({ ...order, id: 'other' }, 'refunded', keyboard);
  expect([...bot.visible.values()].map(v => v.text)).toEqual(['done', expect.stringContaining('Choose a recipient'), 'refunded']);
});

test.each(['ru', 'en', 'zh'])('private preview matches the %s wallet screens and replaces native payment with a callback', async language => {
  from.language_code = language;
  const live = walletMenus();
  const main = await live.command('/start');
  const sent: Opts<'sendMessage'>[] = [];
  const preview = createDevWallet((async (_prev, method, payload) => {
    if (method === 'sendMessage') sent.push(payload as Opts<'sendMessage'>);
    if (method === 'sendInvoice') sent.push(invoiceMessage(payload as Opts<'sendInvoice'>));
    return { ok: true, result: { ...message, message_id: sent.length } };
  }) as Transformer);
  try {
    preview.bot.botInfo = live.info;
    preview.owners.add(from.id);
    const command = (text: string) => preview.bot.handleUpdate({ update_id: sent.length + 1,
      message: { ...message, text, entities: [{ type: 'bot_command', offset: 0, length: text.length }] } });
    await command('/start');
    expect(sent).toEqual([main?.payload]);
    await command('/styles');
    expect(sent).toEqual([main?.payload]);
    await command('/start');
    expect(sent).toEqual([main?.payload, main?.payload]);
    await preview.bot.handleUpdate({ update_id: 4, callback_query: {
      id: 'checkout', from, chat_instance: 'chat', message, data: 'activation:self',
    } });
    const invoice = (await live.click('activation:self'))!.payload as Opts<'sendInvoice'>;
    const screen = sent.at(-1)!;
    expect(screen.text).toBe(invoice.title + '\n\n' + invoice.description);
    const keys = (screen.reply_markup as InlineKeyboardMarkup).inline_keyboard;
    expect(keys[0]?.[0]).toMatchObject({ text: invoice.reply_markup!.inline_keyboard[0]![0]!.text,
      callback_data: expect.stringMatching(/^dev:[A-F0-9]{20}$/), style: 'success' });
    expect(keys.flat().some(key => 'pay' in key)).toBe(false);
    expect(keys[1]?.map(key => key.text)).toEqual(invoice.reply_markup!.inline_keyboard[1]!.map(key => key.text));
    for (const card of sent) {
      const labels = (card.reply_markup as InlineKeyboardMarkup).inline_keyboard.flat().map(key => key.text);
      expect([card.text, ...labels].join(' ')).not.toMatch(/\bDEV\b|🧪|тестов|_demo|\/styles|LOCAL-/iu);
    }
  } finally {
    await preview.worker.stop();
    preview.db.close();
  }
});

function expectEdited(bot: ReturnType<typeof walletMenus>, id: number) {
  expect(bot.calls.map(c => c.method)).toEqual(['answerCallbackQuery', 'editMessageText']);
  expect(bot.calls[1]?.payload).toMatchObject({ chat_id: from.id, message_id: id });
}

test('a profile opened on a previous run is still editable after restart', async () => {
  const bot = walletMenus(undefined, true);
  bot.visible.set(82, { reply_markup: new InlineKeyboard().text('Help', 'menu:help').text('Menu', 'menu:home') });
  await bot.tap('menu:help', 82);
  expectEdited(bot, 82);
  expect(bot.visible.get(82)?.text).toContain('/status');
});

test('a paused wallet menu from an earlier run is editable while legacy receipts stay untouched', async () => {
  const bot = walletMenus(undefined, true);
  bot.visible.set(80, { text: 'Receipt', reply_markup: new InlineKeyboard()
    .text('History', 'menu:orders').text('Menu', 'menu:home') });
  bot.visible.set(82, { reply_markup: new InlineKeyboard().text('History', 'menu:orders') });
  await bot.tap('menu:orders', 82);
  expectEdited(bot, 82);
  await bot.tap('menu:home', 80);
  expectEdited(bot, 82);
  expect(bot.visible.get(80)?.text).toBe('Receipt');
});

test('empty history returns to the same profile, including its copy-ID button', async () => {
  const bot = walletMenus(undefined, true);
  await bot.command('/profile');
  const [id, original] = [...bot.visible][0]!;
  await bot.tap('menu:orders');
  expectEdited(bot, id);
  expect(bot.visible.get(id)?.text).toContain('No orders yet.');
  await bot.tap('menu:profile');
  expectEdited(bot, id);
  expect(bot.visible.get(id)?.reply_markup).toEqual(original.reply_markup);
});

test('a change of Telegram language replaces the help text and keyboard together', async () => {
  const bot = walletMenus(undefined, true);
  await bot.command('/help');
  const [id] = [...bot.visible.keys()];
  from.language_code = 'ru';
  await bot.tap('menu:profile');
  expectEdited(bot, id!);
  const updated = bot.visible.get(id!)!;
  expect(updated.text).toContain('Профиль');
  expect(updated.reply_markup?.inline_keyboard.flat().map(b => b.text)).toContain('‹ В меню');
});

test('history pagination updates the same card and reverses its navigation keys', async () => {
  const bot = walletMenus(undefined, true);
  for (const id of ['first', 'second']) {
    db.createPendingOrder({ id, buyerTgId: from.id, targetTgId: 202, expectedStars: 40,
      maxPendingOrders: 4, expiresAt: Date.now() + 60_000 });
  }
  await bot.command('/status');
  const [id, firstPage] = [...bot.visible][0]!;
  await bot.tap('orders:1');
  expectEdited(bot, id);
  expect(bot.visible.get(id)?.text).toContain('2 / 2');
  expect(JSON.stringify(bot.visible.get(id)?.reply_markup)).toContain('orders:0');
  await bot.tap('orders:0');
  expectEdited(bot, id);
  expect(bot.visible.get(id)?.text).toBe(firstPage.text);
});

test('history refresh and paging keep their target when a newer invoice arrives', async () => {
  const bot = walletMenus(undefined, true);
  const create = (id: string) => db.createPendingOrder({ id, buyerTgId: from.id, targetTgId: 202, expectedStars: 40,
    maxPendingOrders: 5, expiresAt: Date.now() + 60_000 });
  create('old');
  create('current');
  await bot.command('/status');
  const [id] = [...bot.visible.keys()];
  create('newer');
  await bot.tap('refresh:0');
  expectEdited(bot, id!);
  expect(bot.visible.get(id!)?.text).toContain('<code>current</code>');
  expect(bot.visible.get(id!)?.text).toContain('2 / 3');
  create('latest');
  await bot.tap('orders:2');
  expect(bot.visible.get(id!)?.text).toContain('<code>old</code>');
  expect(bot.visible.get(id!)?.text).toContain('4 / 4');
  await bot.tap('menu:profile');
  await bot.tap('menu:orders');
  expect(bot.visible.get(id!)?.text).toContain('<code>latest</code>');
});

test('refresh of an unchanged order only acknowledges the tap and attempts one edit', async () => {
  const bot = walletMenus(undefined, true);
  await bot.command('/start');
  await bot.tap('activation:self');
  await bot.command('/status');
  const before = [...bot.visible];
  bot.failures.add('unchanged');
  await bot.tap('refresh:0');
  expectEdited(bot, before[1]![0]);
  expect(bot.calls[0]?.payload).toMatchObject({ text: expect.any(String) });
  expect([...bot.visible]).toEqual(before);
});

test('receipt shortcuts reuse the existing menu without editing the receipt', async () => {
  const bot = walletMenus(undefined, true);
  const receipt = await bot.notices.paid('order', from.id, 'received',
    new InlineKeyboard().text('Home', 'receipt:home').text('History', 'receipt:orders'));
  await bot.command('/profile');
  const id = [...bot.visible.keys()][1]!;
  for (const action of ['receipt:orders', 'receipt:home']) {
    await bot.tap(action, receipt);
    expectEdited(bot, id);
    expect(bot.visible.get(receipt!)?.text).toBe('received');
  }
});

test.each(['cancel', 'change'])('an expired Telegram callback cannot leave a closed %s invoice on screen', async action => {
  const bot = walletMenus(undefined, true);
  await bot.command('/start');
  await bot.tap('activation:self');
  const [id, bill] = [...bot.visible][0]!;
  bot.failures.add('answerCallbackQuery');
  await bot.tap(action + ':' + bill.payload, id);
  expect(db.getOrderById(bill.payload!)?.status).toBe('EXPIRED');
  expect(bot.visible.has(id)).toBe(false);
  expect(bot.visible.size).toBe(1);
  const next = [...bot.visible.values()][0]!;
  if (action === 'change') expect(next.reply_markup).toHaveProperty('keyboard');
  else expect(next.text).toContain('Choose a recipient');
});

test('closing an invoice from history reuses the menu and retires only the cancelled invoice', async () => {
  const bot = walletMenus(undefined, true);
  await bot.command('/start');
  await bot.tap('activation:self');
  const [id, bill] = [...bot.visible][0]!;
  await bot.command('/status');
  const menu = [...bot.visible.keys()][1]!;
  await bot.tap('cancel:' + bill.payload, id);
  expect(bot.calls.map(c => c.method)).toEqual(['answerCallbackQuery', 'editMessageText', 'deleteMessage']);
  expect(bot.calls[1]?.payload).toMatchObject({ message_id: menu });
  expect(bot.calls[2]?.payload).toMatchObject({ message_id: id });
  expect([...bot.visible.keys()]).toEqual([menu]);
});

test('successive recipient typos edit one warning while keeping the contact request valid', async () => {
  const bot = walletMenus(undefined, true);
  await bot.command('/start');
  await bot.tap('activation:friend');
  const picker = bot.calls.find(c => c.method === 'sendMessage')!.payload as {
    reply_markup: { keyboard: { request_users: { request_id: number } }[][] };
  };
  await bot.input('bad id');
  const [id] = [...bot.visible.keys()];
  await bot.input('@missing');
  expect(bot.calls).toEqual([{ method: 'editMessageText', payload: expect.objectContaining({
    message_id: id, text: expect.stringContaining('verify the recipient'),
  }) }]);
  await bot.share(picker.reply_markup.keyboard[0]![0]!.request_users.request_id, 202);
  expect(bot.calls.filter(c => c.method === 'sendInvoice')).toHaveLength(1);
  expect(bot.visible.size).toBe(1);
});

test('when a recipient warning is missing, the next error recovers with exactly one visible message', async () => {
  const bot = walletMenus(undefined, true);
  await bot.command('/start');
  await bot.tap('activation:friend');
  await bot.input('@missing');
  bot.visible.clear();
  await bot.input('wrong');
  expect(bot.calls.filter(c => c.method === 'sendMessage')).toHaveLength(1);
  expect(bot.visible.size).toBe(1);
  expect([...bot.visible.values()][0]?.text).toContain('Telegram ID');
  expect(db.getRecentOrdersByBuyer(from.id)).toHaveLength(0);
});

test('a fresh contact picker cannot inherit an editable warning from a previous request', async () => {
  const bot = walletMenus(undefined, true);
  await bot.command('/start');
  await bot.tap('activation:friend');
  await bot.input('wrong');
  await bot.tap('menu:home');
  expect(bot.calls.filter(c => c.method === 'editMessageReplyMarkup')).toHaveLength(1);
  await bot.tap('activation:friend');
  await bot.input('wrong');
  expect(bot.calls.map(c => c.method)).toEqual(['sendMessage', 'deleteMessage']);
  expect(bot.visible.size).toBe(1);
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
