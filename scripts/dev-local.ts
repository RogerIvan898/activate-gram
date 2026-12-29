import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import type { Transformer } from 'grammy';
import type { Opts, Update } from 'grammy/types';
import { z } from 'zod';

// Never load .env or start polling. This process only accepts local browser events.
Object.assign(process.env, {
  DOTENV_CONFIG_PATH: '.env.example', NODE_ENV: 'development', ACTIVATION_PROVIDER: 'disabled',
  BOT_TOKEN: '1:' + randomUUID(), ADMIN_IDS: '', DB_PATH: ':memory:', LOG_LEVEL: 'warn',
});
const { createDevWallet, contacts, styles } = await import('./dev-wallet.js');
const { guideScreen, historyScreen, homeScreen, profileScreen } = await import('../src/bot/screens.js');
const { messages, styleIds } = await import('../src/bot/messages.js');
const { env } = await import('../src/config/env.js');
const from = { id: 101, first_name: 'Иван', is_bot: false, language_code: 'ru' };
type Event = { method: string; payload: unknown };
const events: Event[] = [];
const invoices = new Map<number, Opts<'sendInvoice'>>();
let seq = 0;
const message = () => ({
  message_id: ++seq, date: Math.floor(Date.now() / 1000), from,
  chat: { type: 'private' as const, id: from.id, first_name: from.first_name },
});
const localTransport = (async (_prev, method, payload) => {
  const outgoing = message();
  if (method === 'sendInvoice') invoices.set(outgoing.message_id, payload as Opts<'sendInvoice'>);
  if (method === 'deleteMessage') invoices.delete((payload as Opts<'deleteMessage'>).message_id);
  events.push({ method, payload: { ...payload, message_id: 'message_id' in payload ? payload.message_id : outgoing.message_id } });
  return { ok: true, result: method === 'sendMessage' || method === 'sendInvoice' ? outgoing : true };
}) as Transformer;
const { bot, db, owners, appearance } = createDevWallet(localTransport);
owners.add(from.id);
bot.botInfo = {
  id: 1, first_name: 'Gram Wallet', username: 'gram_local_bot', is_bot: true,
  can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false,
  can_connect_to_business: false, has_main_web_app: false, has_topics_enabled: false,
  allows_users_to_create_topics: false, can_manage_bots: false, supports_join_request_queries: false,
};
const action = z.discriminatedUnion('type', [
  z.object({ type: z.literal('text'), text: z.string().trim().min(1).max(128) }),
  z.object({ type: z.literal('callback'), data: z.string().max(64), message_id: z.number().int().positive() }),
  z.object({ type: z.literal('contact'), request_id: z.number().int(), user_id: z.number().int() }),
  z.object({ type: z.literal('checkout'), id: z.string().regex(/^[A-F0-9]{20}$/) }),
]);
const request = action.and(z.object({ style: z.enum(styleIds).default('classic') }));

// The comparison is read-only. In particular, opening it cannot start a checkout
// or dismiss a pending contact picker in the local chat.
function previews() {
  const summary = db.getBuyerSummary(from.id);
  const [order] = db.getRecentOrdersByBuyer(from.id, 1);
  const t = messages.ru;
  const screen = ({ text, keyboard }: ReturnType<typeof profileScreen>) =>
    ({ text, parse_mode: 'HTML', reply_markup: keyboard });
  return styles.map(style => {
    return {
      ...style,
      profile: screen(profileScreen(t, from, summary, style.id)),
      home: screen(homeScreen(t, true, env.ACTIVATION_AMOUNT_GRAM, env.PRICE_STARS, style.id)),
      orders: screen(historyScreen(t, order, 0, summary, style.id)),
      help: screen(guideScreen(t)),
    };
  });
}
const send = (update: Omit<Update, 'update_id'>) => bot.handleUpdate({ ...update, update_id: ++seq });
async function dispatch(input: z.infer<typeof action>) {
  events.length = 0;
  db.expireOldOrders();
  if (input.type === 'text') {
    const cmd = input.text.match(/^\/\w+/)?.[0];
    const entities = cmd ? [{ type: 'bot_command' as const, offset: 0, length: cmd.length }] : [];
    await send({ message: { ...message(), text: input.text, entities } });
  } else if (input.type === 'callback') {
    const bill = invoices.get(input.message_id);
    await send({ callback_query: { id: randomUUID(), from, chat_instance: 'local', data: input.data,
      message: { ...message(), from: bot.botInfo, message_id: input.message_id,
        ...(bill?.reply_markup && { reply_markup: bill.reply_markup }) } } });
  } else if (input.type === 'contact') {
    const user = contacts.find(c => c.user_id === input.user_id);
    if (!user) throw new Error('Unknown test contact');
    await send({ message: { ...message(), users_shared: { request_id: input.request_id, users: [user] } } });
  } else {
    const order = db.getOrderById(input.id);
    if (!order || order.buyerTgId !== from.id) throw new Error('Unknown local invoice');
    const payment = { currency: 'XTR', invoice_payload: order.id, total_amount: order.expectedStars };
    await send({ pre_checkout_query: { ...payment, id: randomUUID(), from } });
    const answer = events.find(e => e.method === 'answerPreCheckoutQuery')?.payload as { ok?: boolean } | undefined;
    if (answer?.ok) {
      await send({ message: { ...message(), successful_payment: { ...payment,
        telegram_payment_charge_id: 'LOCAL-' + randomUUID(), provider_payment_charge_id: '' } } });
      for (const [id, bill] of invoices) {
        if (bill.payload === order.id && db.getOrderById(order.id)?.paymentRef) await bot.api.deleteMessage(from.id, id);
      }
      await new Promise<void>(resolve => setImmediate(resolve));
    }
  }
  return JSON.stringify({ events, contacts });
}

const host = '127.0.0.1:4173';
let busy = false;
createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'");
  if (req.headers.host !== host) return res.writeHead(403).end();
  const path = req.url?.split('?')[0];
  if (req.method === 'GET' && (path === '/' || path === '/styles')) {
    const html = await readFile(new URL('./dev-local.html', import.meta.url));
    return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
  }
  if (req.method === 'GET' && path === '/designs') {
    return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(previews()));
  }
  if (req.method !== 'POST' || req.url !== '/event') return res.writeHead(404).end();
  if (req.headers.origin !== 'http://' + host || req.headers['content-type'] !== 'application/json') {
    return res.writeHead(403).end();
  }
  if (busy) return res.writeHead(409).end();
  busy = true;
  try {
    let body = '';
    req.setEncoding('utf8');
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 4096) return res.writeHead(413).end();
    }
    const input = request.parse(JSON.parse(body));
    appearance.style = input.style;
    const response = await dispatch(input);
    return res.writeHead(200, { 'Content-Type': 'application/json' }).end(response);
  } catch {
    return res.writeHead(400).end();
  } finally {
    busy = false;
  }
}).listen(4173, '127.0.0.1', () => console.log('Gram Wallet DEV · http://' + host));
