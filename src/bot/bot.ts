import { Bot, GrammyError, InlineKeyboard, session, type Context, type SessionFlavor } from 'grammy';
import { env } from '../config/env.js';
import type { ActivationProvider } from '../activation/provider.js';
import { AppDatabase } from '../db/database.js';
import { logger } from '../utils/logger.js';
import { logUserRequest } from './request-log.js';
import { messages, telegramLanguage, type Messages } from './messages.js';

interface SessionData {
  awaitingTargetId: boolean;
}

type BotContext = Context & SessionFlavor<SessionData> & { t: Messages };

function makeOrderId(): string {
  return crypto.randomUUID().replaceAll('-', '').slice(0, 20).toUpperCase();
}

function backButton(ctx: BotContext) {
  return new InlineKeyboard().text(ctx.t.menuButton, 'menu:home');
}

function orderActions(ctx: BotContext, withSupport = false) {
  const keyboard = new InlineKeyboard();
  if (ctx.chat?.type === 'private') keyboard.text(ctx.t.refresh, 'menu:orders').row();
  if (withSupport) keyboard.url(ctx.t.contact, `https://t.me/${env.SUPPORT_USERNAME}`).row();
  return keyboard.text(ctx.t.menuButton, 'menu:home');
}

async function showScreen(ctx: BotContext, text: string, keyboard: InlineKeyboard) {
  const options = { reply_markup: keyboard };
  if (ctx.chat?.type === 'private' && ctx.callbackQuery?.message) {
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
    initial: (): SessionData => ({ awaitingTargetId: false }),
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
      ctx.session.awaitingTargetId = false;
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
    ctx.session.awaitingTargetId = false;
    const t = ctx.t;
    const lines = [t.title, provider.ready ? t.offer(env.ACTIVATION_AMOUNT_GRAM, env.PRICE_STARS) : t.unavailable];
    const keyboard = new InlineKeyboard();
    if (provider.ready) {
      const price = env.PRICE_STARS + ' ⭐';
      keyboard.text(`${t.self} · ${price}`, 'activation:self');
      keyboard.row().text(`${t.friend} · ${price}`, 'activation:friend').row();
    }
    keyboard.text(t.ordersButton, 'menu:orders');
    await showScreen(ctx, lines.join('\n\n'), keyboard);
  }

  bot.callbackQuery('menu:home', async ctx => {
    await ctx.answerCallbackQuery();
    await showMenu(ctx);
  });

  bot.command('paysupport', async (ctx) => {
    await ctx.reply(ctx.t.support(env.SUPPORT_USERNAME), { reply_markup: orderActions(ctx, true) });
  });

  async function showOrders(ctx: BotContext) {
    if (!ctx.from || !ctx.chat) return;
    if (ctx.chat?.type !== 'private') {
      await ctx.reply(ctx.t.privateOrders, {
        reply_markup: new InlineKeyboard().url(ctx.t.ordersButton, `https://t.me/${ctx.me.username}?start=orders`),
      });
      return;
    }
    ctx.session.awaitingTargetId = false;
    const orders = database.getRecentOrdersByBuyer(ctx.from.id, 10);
    if (orders.length === 0) {
      await showScreen(ctx, ctx.t.noOrders, backButton(ctx));
      return;
    }

    const lines = orders.map(order => {
      const price = order.paymentRef || ['PENDING_PAYMENT', 'EXPIRED'].includes(order.status) ? ` · ${order.expectedStars} ⭐` : '';
      return `${ctx.t.status[order.status]}${price}\n${ctx.t.recipient} ${order.targetTgId}\n${ctx.t.orderLabel} ${order.id}`;
    });
    const needsReview = orders.some(order => order.status === 'RECONCILIATION_REQUIRED');
    if (needsReview) lines.push(ctx.t.reviewHint);
    await showScreen(ctx, [ctx.t.recentOrders, ...lines].join('\n\n'), orderActions(ctx, needsReview));
  }
  bot.command('status', showOrders);
  bot.callbackQuery('menu:orders', async ctx => {
    await ctx.answerCallbackQuery();
    await showOrders(ctx);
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
    await ctx.answerCallbackQuery();
    if (!ctx.from) return;
    ctx.session.awaitingTargetId = false;
    await createActivationInvoice(ctx, ctx.from.id, database, provider);
  });

  bot.chatType('private').callbackQuery('activation:friend', async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!provider.ready) {
      await showScreen(ctx, ctx.t.unavailable, backButton(ctx));
      return;
    }
    ctx.session.awaitingTargetId = true;
    await showScreen(ctx, ctx.t.askTarget, backButton(ctx));
  });

  bot.chatType('private').on('message:text', async (ctx, next) => {
    if (!ctx.session.awaitingTargetId || ctx.message.text.startsWith('/')) {
      return next();
    }

    const input = ctx.message.text.trim();
    const targetId = Number(input);
    if (!/^\d+$/.test(input) || !Number.isSafeInteger(targetId) || targetId <= 0) {
      await ctx.reply(ctx.t.invalidId, { reply_markup: backButton(ctx) });
      return;
    }

    ctx.session.awaitingTargetId = false;
    await createActivationInvoice(ctx, targetId, database, provider);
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
        await ctx.api.sendMessage(ctx.from.id, ctx.t.paid(payment.invoice_payload, payment.total_amount), { reply_markup: orderActions(ctx) });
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
    const orderId = makeOrderId();
    const order = database.createPendingOrder({
      ...quote,
      id: orderId,
      ...(target.address ? { targetAddress: target.address } : {}),
      expiresAt: Date.now() + env.ORDER_TTL_MINUTES * 60_000,
    });

    pendingInvoiceId = order.id;
    const recipient = target.username ? `@${target.username}` : `ID ${target.userId}`;
    const title = target.alreadyActive ? ctx.t.topUpTitle : ctx.t.invoiceTitle;
    await ctx.replyWithInvoice(
      title,
      ctx.t.invoiceDescription(recipient, quote.amountGram, env.ORDER_TTL_MINUTES),
      order.id,
      'XTR',
      [{ label: title, amount: order.expectedStars }],
      { provider_token: '' },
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
