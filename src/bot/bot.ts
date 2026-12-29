import { randomInt } from 'node:crypto';
import { Bot, GrammyError, InlineKeyboard, session, type Context, type SessionFlavor } from 'grammy';
import { env } from '../config/env.js';
import type { ActivationProvider } from '../activation/provider.js';
import { AppDatabase, isConfirmingPayment } from '../db/database.js';
import { logger } from '../utils/logger.js';
import { logUserRequest } from './request-log.js';
import { code, messages, telegramLanguage, type Messages } from './messages.js';
import { contactKeyboard, historyScreen, homeScreen, invoiceKeyboard } from './screens.js';

interface SessionData {
  contactRequest?: number;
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

function orderActions(ctx: BotContext, withSupport = false) {
  const keyboard = new InlineKeyboard();
  if (withSupport) keyboard.url(ctx.t.contact, `https://t.me/${env.SUPPORT_USERNAME}`).primary().row();
  if (ctx.chat?.type === 'private') keyboard.text(ctx.t.ordersButton, 'menu:orders');
  return keyboard.text(ctx.t.menuButton, 'menu:home');
}

async function showScreen(ctx: BotContext, text: string, keyboard: InlineKeyboard) {
  const options = { parse_mode: 'HTML' as const, reply_markup: keyboard };
  // A reply keyboard can survive a process restart or a change of Telegram language.
  if (ctx.chat?.type === 'private' && (ctx.session.contactRequest !== undefined || isKeyboardBack(ctx.message?.text?.trim() ?? ''))) {
    // Telegram accepts either a reply keyboard removal or inline buttons per send.
    const message = await ctx.reply(text, { parse_mode: 'HTML', reply_markup: { remove_keyboard: true } });
    delete ctx.session.contactRequest;
    try {
      await ctx.api.editMessageReplyMarkup(ctx.chat.id, message.message_id, { reply_markup: keyboard });
    } catch (error) {
      if (!(error instanceof GrammyError) || error.error_code !== 400) throw error;
      if (!error.description.includes('message is not modified')) await ctx.reply(text, options);
    }
    return;
  }
  if (ctx.chat?.type === 'private' && ctx.callbackQuery?.message && !ctx.callbackQuery.message.invoice) {
    try {
      await ctx.editMessageText(text, options);
      return;
    } catch (error) {
      if (!(error instanceof GrammyError) || error.error_code !== 400) throw error;
      if (error.description.includes('message is not modified')) return;
      if (!/message (can't be edited|to edit not found)/i.test(error.description)) throw error;
    }
  }
  await ctx.reply(text, options);
}

export function createBot(
  database: AppDatabase,
  provider: ActivationProvider,
  onOrderPaid: (orderId: string) => void,
): Bot<BotContext> {
  const bot = new Bot<BotContext>(env.BOT_TOKEN);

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
    const screen = homeScreen(ctx.t, provider.ready, env.ACTIVATION_AMOUNT_GRAM, env.PRICE_STARS);
    await showScreen(ctx, screen.text, screen.keyboard);
  }

  bot.callbackQuery('menu:home', async ctx => {
    await ctx.answerCallbackQuery();
    await showMenu(ctx);
  });

  async function showHelp(ctx: BotContext) {
    await showScreen(ctx, ctx.t.support(env.SUPPORT_USERNAME), orderActions(ctx, true));
  }
  bot.command(['help', 'paysupport'], showHelp);
  bot.chatType('private').callbackQuery('menu:help', async ctx => {
    await ctx.answerCallbackQuery();
    await showHelp(ctx);
  });

  async function showOrders(ctx: BotContext, requestedPage = 0) {
    if (!ctx.from || !ctx.chat) return;
    if (ctx.chat?.type !== 'private') {
      await ctx.reply(ctx.t.privateOrders, {
        reply_markup: new InlineKeyboard().url(ctx.t.ordersButton, `https://t.me/${ctx.me.username}?start=orders`),
      });
      return;
    }
    const summary = database.getBuyerSummary(ctx.from.id);
    const page = requestedPage < summary.total ? requestedPage : 0;
    const [order] = database.getRecentOrdersByBuyer(ctx.from.id, 1, page);
    const screen = historyScreen(ctx.t, order, page, summary, env.SUPPORT_USERNAME);
    await showScreen(ctx, screen.text, screen.keyboard);
  }
  bot.command('status', ctx => showOrders(ctx));
  bot.callbackQuery('menu:orders', async ctx => {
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
    await ctx.reply([
      t.adminTitle, '',
      `${t.totalOrders}: ${stats.total}`,
      `${t.status.PENDING_PAYMENT}: ${stats.PENDING_PAYMENT}`,
      `${t.status.PAID} / ${t.status.PROCESSING}: ${stats.PAID + stats.PROCESSING}`,
      `${t.status.COMPLETED}: ${stats.COMPLETED}`,
      `${t.status.FAILED}: ${stats.FAILED}`,
      `${t.status.REFUND_REQUIRED}: ${stats.REFUND_REQUIRED}`,
      `${t.status.RECONCILIATION_REQUIRED}: ${stats.RECONCILIATION_REQUIRED}`,
      `${t.unresolvedRefunds}: ${database.countUnresolvedPaymentExceptions()}`,
      provider.ready ? t.providerReady : t.providerUnavailable + '\n' + provider.readinessReason,
    ].join('\n'));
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
    await ctx.reply(ctx.t.askTarget, { parse_mode: 'HTML', reply_markup: contactKeyboard(ctx.t, request) });
    ctx.session.contactRequest = request;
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
    await ctx.answerCallbackQuery(ctx.t.cancelled);
    // A stale Pay button can never pass pre-checkout, even if Telegram cannot update the message.
    await ctx.editMessageReplyMarkup().catch(error => {
      logger.warn({ error, updateId: ctx.update.update_id }, 'Не удалось скрыть кнопки закрытого счёта');
    });
    if (ctx.match[1] === 'change') await askRecipient(ctx);
    else await showMenu(ctx);
  });

  async function selectRecipient(ctx: BotContext, id?: number, username?: string) {
    if (!provider.ready) return showScreen(ctx, ctx.t.unavailable, backButton(ctx));
    if (username) {
      let resolved: number | undefined;
      try {
        resolved = await provider.resolveUsername?.(username);
      } catch {
        logger.warn({ updateId: ctx.update.update_id }, 'Ошибка поиска получателя в Telegram');
        await ctx.reply(ctx.t.invoiceFailed, { reply_markup: backButton(ctx) });
        return;
      }
      if (!resolved || (id !== undefined && resolved !== id)) {
        await ctx.reply(ctx.t.unknownUser, { reply_markup: backButton(ctx) });
        return;
      }
      id = resolved;
    }
    if (!id || !Number.isSafeInteger(id) || id <= 0) {
      await ctx.reply(ctx.t.invalidId, { reply_markup: backButton(ctx) });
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
      onOrderPaid(payment.invoice_payload);
      try {
        await ctx.api.sendMessage(ctx.from.id, ctx.t.paid(payment.invoice_payload, payment.total_amount),
          { parse_mode: 'HTML', reply_markup: orderActions(ctx) });
      } catch (notificationError) {
        logger.warn({ orderId: payment.invoice_payload, notificationError }, 'Не удалось доставить уведомление о принятой оплате');
      }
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
      await ctx.api.sendMessage(ctx.from.id, ctx.t.unmatchedRefundFailed(env.SUPPORT_USERNAME), { reply_markup: orderActions(ctx, true) });
      return;
    }
    await ctx.api.sendMessage(ctx.from.id, ctx.t.unmatchedRefunded, { reply_markup: orderActions(ctx) });
  });

  bot.on('callback_query:data', async ctx => {
    await ctx.answerCallbackQuery();
    await showMenu(ctx);
  });

  return bot;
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
      await showScreen(ctx, ctx.t.cannotActivate, orderActions(ctx, true));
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
      await ctx.reply(`🎁 <b>${title}</b>\n\n${t.recipient} ${code(recipient)}\n<blockquote><b>${amount}</b>   ·   ${quote.expectedStars} ⭐</blockquote>`, {
        parse_mode: 'HTML', reply_markup: { remove_keyboard: true },
      });
      delete ctx.session.contactRequest;
    }
    const orderId = makeOrderId();
    const order = database.createPendingOrder({
      ...quote,
      id: orderId,
      ...(target.address ? { targetAddress: target.address } : {}),
      expiresAt: Date.now() + env.ORDER_TTL_MINUTES * 60_000,
    });

    pendingInvoiceId = order.id;
    await ctx.replyWithInvoice(
      title,
      t.invoiceDescription(recipient, amount, env.ORDER_TTL_MINUTES),
      order.id,
      'XTR',
      [{ label: title, amount: order.expectedStars }],
      { provider_token: '', reply_markup: invoiceKeyboard(t, order) },
    );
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
    await showScreen(ctx, ctx.t.invoiceFailed, orderActions(ctx, true));
  }
}
