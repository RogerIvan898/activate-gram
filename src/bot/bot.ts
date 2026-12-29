import { randomInt } from 'node:crypto';
import { Bot, GrammyError, InlineKeyboard, session, type Context, type SessionFlavor, type Transformer } from 'grammy';
import { env } from '../config/env.js';
import type { ActivationProvider } from '../activation/provider.js';
import { AppDatabase, isConfirmingPayment } from '../db/database.js';
import { logger } from '../utils/logger.js';
import { logUserRequest } from './request-log.js';
import { code, messages, telegramLanguage, type Appearance, type Messages } from './messages.js';
import { editCard, orderNotices } from './cards.js';
import { contactKeyboard, guideScreen, historyScreen, homeScreen, invoiceKeyboard, profileScreen, receiptKeyboard } from './screens.js';

interface SessionData {
  contactRequest?: number;
  screenId?: number;
  recipientWarning?: boolean;
  historyTotal?: number;
}

type BotContext = Context & SessionFlavor<SessionData> & { t: Messages };

function makeOrderId(): string {
  return crypto.randomUUID().replaceAll('-', '').slice(0, 20).toUpperCase();
}

function backButton(ctx: BotContext) {
  return new InlineKeyboard().text(ctx.t.menuButton, 'menu:home');
}

function isKeyboardBack(text: string) {
  return Object.values(messages).some(t => text === t.menuButton);
}

function orderActions(ctx: BotContext) {
  const keyboard = new InlineKeyboard();
  if (ctx.chat?.type === 'private') keyboard.text(ctx.t.ordersButton, 'menu:orders');
  return keyboard.text(ctx.t.menuButton, 'menu:home');
}

// Only adopt old cards that can be identified as our navigation, never a
// receipt (which also has Home and History buttons) or an active invoice.
function navigationSource(ctx: BotContext) {
  const source = ctx.callbackQuery?.message;
  if (!source || source.from?.id !== ctx.me.id || source.invoice || source.successful_payment) return;
  const buttons = source.reply_markup?.inline_keyboard.flat();
  if (buttons?.some(button => 'callback_data' in button && (
    /^(menu:profile|menu:help|activation:friend)$/.test(button.callback_data)
    || (buttons.length === 1 && button.callback_data === 'menu:orders')
  ))) return source.message_id;
  return undefined;
}

async function removeCard(ctx: BotContext, id: number) {
  if (ctx.chat?.type !== 'private') return false;
  try {
    await ctx.api.deleteMessage(ctx.chat.id, id);
    return true;
  } catch (error) {
    if (error instanceof GrammyError && /message to delete not found/i.test(error.description)) return true;
    logger.warn({ updateId: ctx.update.update_id }, 'Не удалось убрать предыдущий экран');
    return false;
  }
}

// Publish the replacement before retiring the old screen. Never register
// invoices, payment notifications or user messages as disposable navigation.
async function replaceScreen(ctx: BotContext, next: number, invoice = false) {
  if (ctx.chat?.type !== 'private') return;
  const previous = new Set([ctx.session.screenId, navigationSource(ctx)]);
  delete ctx.session.recipientWarning;
  delete ctx.session.historyTotal;
  if (invoice) delete ctx.session.screenId;
  else ctx.session.screenId = next;
  for (const id of previous) {
    if (id && id !== next) await removeCard(ctx, id);
  }
}

async function showScreen(ctx: BotContext, text: string, keyboard: InlineKeyboard) {
  const options = { parse_mode: 'HTML' as const, reply_markup: keyboard };
  if (ctx.chat?.type !== 'private') {
    await ctx.reply(text, options);
    return;
  }
  // A reply keyboard can survive a process restart or a change of Telegram language.
  if (ctx.session.contactRequest !== undefined || isKeyboardBack(ctx.message?.text?.trim() ?? '')) {
    // Telegram accepts either a reply keyboard removal or inline buttons per send.
    const message = await ctx.reply(text, { parse_mode: 'HTML', reply_markup: { remove_keyboard: true } });
    delete ctx.session.contactRequest;
    await replaceScreen(ctx, message.message_id);
    try {
      await ctx.api.editMessageReplyMarkup(ctx.chat.id, message.message_id, { reply_markup: keyboard });
    } catch (error) {
      if (!(error instanceof GrammyError) || error.error_code !== 400) throw error;
      if (!error.description.includes('message is not modified')) {
        const fallback = await ctx.reply(text, options);
        await replaceScreen(ctx, fallback.message_id);
      }
    }
    return;
  }
  const source = ctx.callbackQuery?.message;
  if (source) {
    // A receipt or invoice can open the current menu but must never become it.
    const protectedSource = source.invoice || source.successful_payment || /^(cancel|change|receipt):/.test(ctx.callbackQuery?.data ?? '');
    const id = ctx.session.screenId ?? (protectedSource ? undefined : navigationSource(ctx) ?? (!source.reply_markup ? source.message_id : undefined));
    if (id && await editCard(ctx.api, ctx.chat.id, id, text, keyboard)) {
      await replaceScreen(ctx, id);
      return;
    }
  }
  const message = await ctx.reply(text, options);
  await replaceScreen(ctx, message.message_id);
}

export function createBot(
  database: AppDatabase,
  provider: ActivationProvider,
  onOrderPaid: (orderId: string) => void,
  transport?: Transformer,
  appearance: Appearance = { style: 'classic' },
) {
  const bot = new Bot<BotContext>(env.BOT_TOKEN);
  if (transport) bot.api.config.use(transport);
  const notices = orderNotices(bot.api, database, Number(env.BOT_TOKEN.split(':')[0]));

  bot.use(logUserRequest);
  bot.use(session({
    initial: (): SessionData => ({}),
    getSessionKey: (ctx) => ctx.chat && ctx.from ? `${ctx.chat.id}:${ctx.from.id}` : undefined,
  }));
  bot.catch(({ error, ctx }) => {
    logger.error(
      {
        updateId: ctx.update.update_id,
        error,
        ...(error instanceof GrammyError ? { method: error.method, code: error.error_code } : {}),
      },
      'Unhandled Telegram update error',
    );
  });

  bot.use(async (ctx, next) => {
    const language = telegramLanguage(ctx.from?.language_code);
    ctx.t = messages[language];
    if (ctx.from && database.getLanguage(ctx.from.id) !== language) {
      database.setLanguage(ctx.from.id, language);
    }
    await next();
  });

  async function welcome(ctx: BotContext) {
    if (!ctx.from) return;
    if (ctx.chat?.type === 'private' && /^\/start(?:@\w+)?\s+orders$/i.test(ctx.message?.text?.trim() ?? '')) {
      await showOrders(ctx);
      return;
    }
    await showMenu(ctx);
  }
  bot.command('start', welcome);
  bot.chatType('private').hears(/^\/start(?:\s+[A-Za-z0-9_-]+)?$/u, welcome);
  bot.chatType('private').on('my_chat_member', async ctx => {
    const { new_chat_member } = ctx.myChatMember;
    if (new_chat_member.status === 'kicked') {
      delete ctx.session.contactRequest;
    }
  });

  async function showMenu(ctx: BotContext) {
    if (!ctx.from || !ctx.chat) return;
    if (ctx.chat.type !== 'private') {
      await ctx.reply(ctx.t.privateMenu, {
        reply_markup: new InlineKeyboard().url(ctx.t.openBot, `https://t.me/${ctx.me.username}?start=wallet`),
      });
      return;
    }
    const screen = homeScreen(ctx.t, provider.ready, env.ACTIVATION_AMOUNT_GRAM, env.PRICE_STARS, appearance.style);
    await showScreen(ctx, screen.text, screen.keyboard);
  }

  bot.callbackQuery(['menu:home', 'receipt:home'], async ctx => {
    await ctx.answerCallbackQuery();
    await showMenu(ctx);
  });

  async function showProfile(ctx: BotContext) {
    if (!ctx.from || ctx.chat?.type !== 'private') return;
    const screen = profileScreen(ctx.t, ctx.from, database.getBuyerSummary(ctx.from.id), appearance.style);
    await showScreen(ctx, screen.text, screen.keyboard);
  }
  bot.chatType('private').command('profile', showProfile);
  bot.chatType('private').callbackQuery('menu:profile', async ctx => {
    await ctx.answerCallbackQuery();
    await showProfile(ctx);
  });

  async function showHelp(ctx: BotContext) {
    const screen = guideScreen(ctx.t);
    await showScreen(ctx, screen.text, ctx.chat?.type === 'private' ? screen.keyboard : backButton(ctx));
  }
  bot.command(['help', 'paysupport'], showHelp);
  bot.chatType('private').callbackQuery('menu:help', async ctx => {
    await ctx.answerCallbackQuery();
    await showHelp(ctx);
  });

  async function showOrders(ctx: BotContext, requestedPage?: number) {
    if (!ctx.from || !ctx.chat) return;
    if (ctx.chat?.type !== 'private') {
      await ctx.reply(ctx.t.privateOrders, {
        reply_markup: new InlineKeyboard().url(ctx.t.ordersButton, `https://t.me/${ctx.me.username}?start=orders`),
      });
      return;
    }
    const summary = database.getBuyerSummary(ctx.from.id);
    // New orders prepend rows. Keep refresh and paging anchored to the
    // displayed history, but open a fresh history at the latest order.
    const previousTotal = ctx.callbackQuery?.message?.message_id === ctx.session.screenId
      ? ctx.session.historyTotal : undefined;
    const offset = requestedPage === undefined ? 0
      : requestedPage + Math.max(0, summary.total - (previousTotal ?? summary.total));
    const page = offset < summary.total ? offset : 0;
    const [order] = database.getRecentOrdersByBuyer(ctx.from.id, 1, page);
    const screen = historyScreen(ctx.t, order, page, summary, appearance.style);
    await showScreen(ctx, screen.text, screen.keyboard);
    ctx.session.historyTotal = summary.total;
  }
  bot.command('status', ctx => showOrders(ctx));
  bot.callbackQuery(['menu:orders', 'receipt:orders'], async ctx => {
    await ctx.answerCallbackQuery();
    await showOrders(ctx);
  });
  bot.chatType('private').callbackQuery(/^(orders|refresh):(\d{1,9})$/, async ctx => {
    await ctx.answerCallbackQuery(ctx.match[1] === 'refresh' ? ctx.t.updated : undefined);
    await showOrders(ctx, Number(ctx.match[2]));
  });

  bot.chatType('private').command('admin', async (ctx) => {
    if (!ctx.from || !env.ADMIN_IDS.includes(ctx.from.id)) return;
    const stats = database.getStats();
    const t = ctx.t;
    await showScreen(ctx, [
      t.adminTitle, '',
      `${t.totalOrders}: ${stats.total}`,
      `${t.status.PENDING_PAYMENT}: ${stats.PENDING_PAYMENT}`,
      `${t.status.PAID} / ${t.status.PROCESSING}: ${stats.PAID + stats.PROCESSING}`,
      `${t.status.COMPLETED}: ${stats.COMPLETED}`,
      `${t.status.FAILED}: ${stats.FAILED}`,
      `${t.status.REFUND_REQUIRED}: ${stats.REFUND_REQUIRED}`,
      `${t.status.RECONCILIATION_REQUIRED}: ${stats.RECONCILIATION_REQUIRED}`,
      `${t.unresolvedRefunds}: ${database.countUnresolvedPaymentExceptions()}`,
      provider.ready ? t.providerReady : t.providerUnavailable + '\n' + code(provider.readinessReason),
    ].join('\n'), backButton(ctx));
  });

  bot.chatType('private').callbackQuery('activation:self', async (ctx) => {
    await ctx.answerCallbackQuery(provider.ready ? ctx.t.checking : undefined);
    await createActivationInvoice(ctx, ctx.from.id, database, provider, ctx.from.username);
  });

  async function askRecipient(ctx: BotContext) {
    if (!provider.ready) {
      await showScreen(ctx, ctx.t.unavailable, backButton(ctx));
      return;
    }
    const request = randomInt(1, 0x80000000);
    const prompt = await ctx.reply(ctx.t.askTarget, { parse_mode: 'HTML', reply_markup: contactKeyboard(ctx.t, request) });
    ctx.session.contactRequest = request;
    await replaceScreen(ctx, prompt.message_id);
  }

  bot.chatType('private').callbackQuery('activation:friend', async ctx => {
    await ctx.answerCallbackQuery();
    await askRecipient(ctx);
  });

  bot.chatType('private').callbackQuery(/^(cancel|change):([A-F0-9]{20})$/, async ctx => {
    const orderId = ctx.match[2]!;
    if (!database.cancelInvoice(orderId, ctx.from.id)) {
      const order = database.getOrderById(orderId);
      const confirming = order?.buyerTgId === ctx.from.id && isConfirmingPayment(order);
      await ctx.answerCallbackQuery({
        text: confirming ? ctx.t.checkout.in_progress : ctx.t.checkout.not_payable, show_alert: true,
      });
      return;
    }
    // The cancellation is committed even if Telegram has expired the callback.
    await ctx.answerCallbackQuery(ctx.t.cancelled).catch(error => {
      logger.warn({ orderId, error }, 'Не удалось показать уведомление об отмене счёта');
    });
    if (ctx.match[1] === 'change') await askRecipient(ctx);
    else await showMenu(ctx);
    const bill = ctx.callbackQuery.message;
    if (bill && bill.message_id !== ctx.session.screenId && bill.from?.id === ctx.me.id &&
      bill.reply_markup?.inline_keyboard.flat().some(key => 'callback_data' in key && key.callback_data === ctx.callbackQuery.data)) {
      if (!await removeCard(ctx, bill.message_id)) await ctx.editMessageReplyMarkup().catch(() => undefined);
    }
  });

  async function recipientError(ctx: BotContext, text: string) {
    // The first prompt uses a reply keyboard. Later validation hints use
    // inline buttons and can be corrected in place without another push.
    if (ctx.chat && ctx.session.recipientWarning && ctx.session.screenId &&
      await editCard(ctx.api, ctx.chat.id, ctx.session.screenId, text, backButton(ctx))) return;
    const warning = await ctx.reply(text, { reply_markup: backButton(ctx) });
    await replaceScreen(ctx, warning.message_id);
    ctx.session.recipientWarning = true;
  }

  async function selectRecipient(ctx: BotContext, id?: number, username?: string) {
    if (!provider.ready) return showScreen(ctx, ctx.t.unavailable, backButton(ctx));
    if (username) {
      let resolved: number | undefined;
      try {
        resolved = await provider.resolveUsername?.(username);
      } catch {
        logger.warn({ updateId: ctx.update.update_id }, 'Ошибка поиска получателя в Telegram');
        await recipientError(ctx, ctx.t.invoiceFailed);
        return;
      }
      if (!resolved || (id !== undefined && resolved !== id)) {
        await recipientError(ctx, ctx.t.unknownUser);
        return;
      }
      id = resolved;
    }
    if (!id || !Number.isSafeInteger(id) || id <= 0) {
      await recipientError(ctx, ctx.t.invalidId);
      return;
    }
    await ctx.replyWithChatAction('typing').catch(() => undefined);
    await createActivationInvoice(ctx, id, database, provider, username);
  }

  bot.chatType('private').on('message:users_shared', async ctx => {
    const { request_id, users } = ctx.message.users_shared;
    if (ctx.session.contactRequest !== request_id || users.length !== 1) return;
    const user = users[0]!;
    await selectRecipient(ctx, user.user_id, user.username);
  });

  bot.chatType('private').on('message:text', async (ctx, next) => {
    const input = ctx.message.text.trim();
    if (input.startsWith('/')) return next();
    if (ctx.session.contactRequest === undefined) {
      if (!/^\d+$/.test(input)) await showMenu(ctx);
      return;
    }
    if (isKeyboardBack(input)) return showMenu(ctx);
    const username = /^@([a-zA-Z][a-zA-Z0-9_]{0,31})$/.exec(input)?.[1];
    await selectRecipient(ctx, /^\d+$/.test(input) ? Number(input) : undefined, username);
  });

  bot.on('pre_checkout_query', async (ctx) => {
    if (!provider.ready) {
      await ctx.answerPreCheckoutQuery(false, ctx.t.unavailable);
      return;
    }

    const query = ctx.preCheckoutQuery;
    if (provider.canCheckout && !provider.canCheckout(query.invoice_payload)) {
      await ctx.answerPreCheckoutQuery(false, ctx.t.unavailable);
      return;
    }
    const result = database.approveCheckout({
      queryId: query.id,
      orderId: query.invoice_payload,
      buyerTgId: query.from.id,
      currency: query.currency,
      totalAmount: query.total_amount,
    });

    if (result !== 'approved') {
      await ctx.answerPreCheckoutQuery(false, ctx.t.checkout[result]);
      return;
    }

    await ctx.answerPreCheckoutQuery(true);
  });

  bot.on('message:successful_payment', async (ctx) => {
    if (!ctx.from) return;
    const payment = ctx.message.successful_payment;
    const result = database.confirmStarsPayment({
      orderId: payment.invoice_payload,
      buyerTgId: ctx.from.id,
      currency: payment.currency,
      totalAmount: payment.total_amount,
      chargeId: payment.telegram_payment_charge_id,
    });

    if (result === 'paid') {
      logger.info({ orderId: payment.invoice_payload, source: 'stars', stars: payment.total_amount }, 'Оплата подтверждена, перевод поставлен в очередь');
      const notice = notices.paid(payment.invoice_payload, ctx.from.id,
        ctx.t.paid(payment.invoice_payload, payment.total_amount), receiptKeyboard(ctx.t));
      onOrderPaid(payment.invoice_payload);
      await notice;
      return;
    }

    if (result === 'duplicate') {
      logger.info({ orderId: payment.invoice_payload }, 'Повторное уведомление об оплате пропущено');
      return;
    }

    const exceptionCreated = database.recordPaymentException({
      chargeId: payment.telegram_payment_charge_id,
      invoicePayload: payment.invoice_payload,
      buyerTgId: ctx.from.id,
      currency: payment.currency,
      totalAmount: payment.total_amount,
      reason: result,
    });
    if (!exceptionCreated) return;
    logger.error(
      { orderId: payment.invoice_payload, buyerId: ctx.from.id, result },
      'Платёж не соответствует заказу, требуется возврат',
    );

    try {
      await ctx.api.refundStarPayment(ctx.from.id, payment.telegram_payment_charge_id);
      database.markPaymentExceptionRefunded(payment.telegram_payment_charge_id);
      logger.info({ orderId: payment.invoice_payload, stars: payment.total_amount }, 'Несопоставленный платёж возвращён покупателю');
    } catch (refundError) {
      database.markPaymentExceptionRefundFailed(payment.telegram_payment_charge_id, String(refundError));
      logger.error(
        { orderId: payment.invoice_payload, refundError },
        'Возврат несопоставленного платежа требует ручной проверки',
      );
      await ctx.api.sendMessage(ctx.from.id, ctx.t.unmatchedRefundFailed, { reply_markup: receiptKeyboard(ctx.t) });
      return;
    }
    await ctx.api.sendMessage(ctx.from.id, ctx.t.unmatchedRefunded, { reply_markup: receiptKeyboard(ctx.t) });
  });

  bot.on('callback_query:data', async ctx => {
    await ctx.answerCallbackQuery();
    await showMenu(ctx);
  });

  return Object.assign(bot, { notices });
}

async function createActivationInvoice(
  ctx: BotContext,
  targetTgId: number,
  database: AppDatabase,
  provider: ActivationProvider,
  username?: string,
): Promise<void> {
  if (!ctx.from) return;

  if (!provider.ready) {
    await showScreen(ctx, ctx.t.unavailable, backButton(ctx));
    return;
  }

  let pendingInvoiceId: string | undefined;
  try {
    const quote = {
      buyerTgId: ctx.from.id,
      targetTgId,
      expectedStars: env.PRICE_STARS,
      amountGram: env.ACTIVATION_AMOUNT_GRAM,
      maxPendingOrders: env.MAX_PENDING_ORDERS_PER_USER,
    };
    database.checkInvoiceLimit(quote);
    const target = await provider.inspectTarget(targetTgId);
    if (!Number.isSafeInteger(target.userId) || target.userId <= 0 || target.userId !== targetTgId) {
      await showScreen(ctx, ctx.t.invalidTarget, backButton(ctx));
      return;
    }

    if (!target.canActivate && !target.alreadyActive) {
      logger.info({ updateId: ctx.update.update_id }, 'Счёт не выставлен, кошелёк получателя недоступен');
      await showScreen(ctx, ctx.t.cannotActivate, orderActions(ctx));
      return;
    }

    if (!provider.ready) {
      await showScreen(ctx, ctx.t.unavailable, backButton(ctx));
      return;
    }
    const name = target.username || username;
    const recipient = name ? `@${name} (ID ${target.userId})` : `ID ${target.userId}`;
    const t = ctx.t;
    const amount = t.gram(quote.amountGram);
    const title = target.alreadyActive ? t.topUpTitle : t.invoiceTitle;
    if (ctx.session.contactRequest !== undefined) {
      const closing = await ctx.reply(t.checking, { disable_notification: true, reply_markup: { remove_keyboard: true } });
      delete ctx.session.contactRequest;
      await replaceScreen(ctx, closing.message_id);
    }
    const orderId = makeOrderId();
    const order = database.createPendingOrder({
      ...quote,
      id: orderId,
      ...(target.address ? { targetAddress: target.address } : {}),
      expiresAt: Date.now() + env.ORDER_TTL_MINUTES * 60_000,
    });

    pendingInvoiceId = order.id;
    const bill = await ctx.replyWithInvoice(
      title,
      t.invoiceDescription(recipient, amount, env.ORDER_TTL_MINUTES),
      order.id,
      'XTR',
      [{ label: title, amount: order.expectedStars }],
      { provider_token: '', reply_markup: invoiceKeyboard(t, order) },
    );
    pendingInvoiceId = undefined;
    await replaceScreen(ctx, bill.message_id, true);
    logger.info({ orderId, targetTgId, updateId: ctx.update.update_id, stars: order.expectedStars }, 'Счёт отправлен покупателю');
  } catch (error) {
    if (pendingInvoiceId) database.expireUndeliveredInvoice(pendingInvoiceId);
    const message = error instanceof Error ? error.message : String(error);
    if (message === 'RECENT_INVOICE' || message === 'PENDING_ORDER_LIMIT') {
      logger.info({ updateId: ctx.update.update_id, reason: message }, 'Новый счёт не создан, есть открытые счета');
      await showScreen(ctx, message === 'RECENT_INVOICE' ? ctx.t.recentInvoice : ctx.t.pendingLimit, orderActions(ctx));
      return;
    }
    logger.warn({ orderId: pendingInvoiceId, targetTgId, error }, 'Не удалось подготовить или отправить счёт');
    await showScreen(ctx, ctx.t.invoiceFailed, orderActions(ctx));
  }
}
