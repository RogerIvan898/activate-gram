import { Bot, InlineKeyboard, session, type Context, type SessionFlavor } from 'grammy';
import { env } from '../config/env';
import type { ActivationProvider } from '../activation/provider';
import { AppDatabase } from '../db/database';
import { logger } from '../utils/logger';

interface SessionData {
  awaitingTargetId: boolean;
}

type BotContext = Context & SessionFlavor<SessionData>;

function makeOrderId(): string {
  return crypto.randomUUID().replaceAll('-', '').slice(0, 20).toUpperCase();
}

export function createBot(
  database: AppDatabase,
  provider: ActivationProvider,
  onOrderPaid: (orderId: string) => void,
): Bot<BotContext> {
  const bot = new Bot<BotContext>(env.BOT_TOKEN);

  bot.use(session({ initial: (): SessionData => ({ awaitingTargetId: false }) }));

  bot.catch((error) => {
    logger.error(
      { error: error.error, updateId: error.ctx.update.update_id },
      'Unhandled Telegram update error',
    );
  });

  bot.command('start', async (ctx) => {
    ctx.session.awaitingTargetId = false;
    const readiness = provider.ready
      ? 'Сервис готов. Выберите получателя.'
      : `Сервис временно недоступен: ${provider.readinessReason}`;
    await ctx.reply(
      `⚡️ Активатор Telegram Wallet\n\n${readiness}`,
      { reply_markup: new InlineKeyboard()
        .text('Активировать себе', 'activation:self')
        .row()
        .text('Активировать другому пользователю', 'activation:friend') },
    );
  });

  bot.command('paysupport', async (ctx) => {
    await ctx.reply(
      `Поддержка платежей: @${env.SUPPORT_USERNAME}\n` +
      'Пришлите ID заказа из /status и приложите квитанцию Telegram.',
    );
  });

  bot.command('status', async (ctx) => {
    if (!ctx.from) return;
    const orders = database.getRecentOrdersByBuyer(ctx.from.id, 10);
    if (orders.length === 0) {
      await ctx.reply('Заказов пока нет.');
      return;
    }

    const lines = orders.map((order) =>
      `${order.id} | получатель ${order.targetTgId} | ${order.status}`,
    );
    await ctx.reply(`Ваши последние заказы:\n\n${lines.join('\n')}`);
  });

  bot.command('admin', async (ctx) => {
    if (!ctx.from || !env.ADMIN_IDS.includes(ctx.from.id)) return;
    const stats = database.getStats();
    await ctx.reply(
      `Orders: ${stats.total}\n` +
      `Pending: ${stats.PENDING_PAYMENT}\n` +
      `Paid/processing: ${stats.PAID + stats.PROCESSING}\n` +
      `Completed: ${stats.COMPLETED}\n` +
      `Failed: ${stats.FAILED}\n` +
      `Refund required: ${stats.REFUND_REQUIRED}\n` +
      `Reconciliation required: ${stats.RECONCILIATION_REQUIRED}\n` +
      `Unresolved payment refunds: ${database.countUnresolvedPaymentExceptions()}\n` +
      `Provider ready: ${provider.ready}`,
    );
  });

  bot.callbackQuery('activation:self', async (ctx) => {
    await ctx.answerCallbackQuery();
    if (!ctx.from) return;
    await createActivationInvoice(ctx, ctx.from.id, database, provider);
  });

  bot.callbackQuery('activation:friend', async (ctx) => {
    await ctx.answerCallbackQuery();
    ctx.session.awaitingTargetId = true;
    await ctx.reply('Отправьте числовой Telegram ID получателя. Поиск по @username не используется: он не является надёжным идентификатором платежа.');
  });

  bot.on('message:text', async (ctx, next) => {
    if (!ctx.session.awaitingTargetId || ctx.message.text.startsWith('/')) {
      return next();
    }

    ctx.session.awaitingTargetId = false;
    const targetId = Number(ctx.message.text.trim());
    if (!Number.isSafeInteger(targetId) || targetId <= 0) {
      await ctx.reply('Некорректный Telegram ID. Нужен положительный целочисленный ID.');
      return;
    }

    await createActivationInvoice(ctx, targetId, database, provider);
  });

  bot.on('pre_checkout_query', async (ctx) => {
    if (!provider.ready) {
      await ctx.answerPreCheckoutQuery(false, 'Сервис активации временно недоступен.');
      return;
    }

    const query = ctx.preCheckoutQuery;
    const result = database.approveCheckout({
      orderId: query.invoice_payload,
      buyerTgId: query.from.id,
      currency: query.currency,
      totalAmount: query.total_amount,
    });

    if (result !== 'approved') {
      const messages: Record<string, string> = {
        not_found: 'Заказ не найден.',
        wrong_buyer: 'Этот счёт создан для другого пользователя.',
        wrong_amount: 'Сумма счёта не совпадает.',
        wrong_currency: 'Неверная валюта счёта.',
        not_payable: 'Заказ уже обработан.',
        expired: 'Срок действия заказа истёк.',
      };
      await ctx.answerPreCheckoutQuery(false, messages[result] ?? 'Заказ не может быть оплачен.');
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
      await ctx.reply(`Оплата получена. Заказ ${payment.invoice_payload} передан в обработку.`);
      onOrderPaid(payment.invoice_payload);
      return;
    }

    if (result === 'duplicate') {
      logger.warn({ chargeId: payment.telegram_payment_charge_id }, 'Duplicate Stars payment update');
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
    logger.error(
      { orderId: payment.invoice_payload, buyerId: ctx.from.id, result },
      'Successful payment did not match a payable order; refund flow required',
    );

    if (!exceptionCreated) return;

    try {
      await ctx.api.refundStarPayment(ctx.from.id, payment.telegram_payment_charge_id);
      database.markPaymentExceptionRefunded(payment.telegram_payment_charge_id);
      await ctx.reply('Платёж не удалось привязать к действующему заказу. Telegram Stars автоматически возвращены.');
    } catch (refundError) {
      database.markPaymentExceptionRefundFailed(payment.telegram_payment_charge_id, String(refundError));
      logger.error(
        { chargeId: payment.telegram_payment_charge_id, refundError },
        'Could not refund unmatched Stars payment; manual action required',
      );
      await ctx.reply(
        `Платёж получен, но автоматический возврат не прошёл. Не оплачивайте повторно; ` +
        `обратитесь в поддержку @${env.SUPPORT_USERNAME}.`,
      );
    }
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
    await ctx.reply(`Оплата пока отключена. ${provider.readinessReason}`);
    return;
  }

  try {
    const target = await provider.inspectTarget(targetTgId);
    if (!Number.isSafeInteger(target.userId) || target.userId <= 0 || target.userId !== targetTgId) {
      await ctx.reply('Провайдер вернул некорректный ID получателя. Заказ не создан.');
      return;
    }

    if (!target.canActivate || target.alreadyActive) {
      await ctx.reply(
        target.alreadyActive
          ? 'У получателя уже активирован кошелёк.'
          : 'Провайдер не подтвердил возможность активации этого пользователя.',
      );
      return;
    }

    const orderId = makeOrderId();
    const order = database.createPendingOrder({
      id: orderId,
      buyerTgId: ctx.from.id,
      targetTgId: target.userId,
      expectedStars: env.PRICE_STARS,
      expiresAt: Date.now() + env.ORDER_TTL_MINUTES * 60_000,
      maxPendingOrders: env.MAX_PENDING_ORDERS_PER_USER,
    });

    await ctx.replyWithInvoice(
      `Активация Telegram Wallet для ${target.username ? `@${target.username}` : `ID ${target.userId}`}`,
      'Активация кошелька Telegram.',
      order.id,
      'XTR',
      [{ label: 'Активация Telegram Wallet', amount: env.PRICE_STARS }],
      { provider_token: '' },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message === 'PENDING_ORDER_LIMIT') {
      await ctx.reply('У вас уже есть максимальное количество незавершённых заказов.');
      return;
    }
    logger.warn({ targetTgId, error }, 'Could not prepare activation invoice');
    await ctx.reply('Не удалось подготовить заказ. Проверьте ID получателя или обратитесь в поддержку.');
  }
}
