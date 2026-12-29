import { createServer } from 'node:http';
import { once } from 'node:events';
import { env } from './config/env.js';
import { InlineKeyboard } from 'grammy';
import { UnconfiguredActivationProvider } from './activation/provider.js';
import { connectTonProvider, SenderConfigurationError } from './activation/ton-provider.js';
import { createBot } from './bot/bot.js';
import { messages } from './bot/messages.js';
import { orderCard, receiptKeyboard } from './bot/screens.js';
import { AppDatabase } from './db/database.js';
import { FulfillmentWorker } from './worker/fulfillment-worker.js';
import { enableFileLogging, logger } from './utils/logger.js';

async function main(): Promise<void> {
  enableFileLogging();
  const database = new AppDatabase(env.DB_PATH);
  const connection = env.ACTIVATION_PROVIDER === 'ton' ? await connectTonProvider(database).catch(error => {
    if (!(error instanceof SenderConfigurationError)) throw error;
    return { provider: new UnconfiguredActivationProvider(error.message), close: async () => {} };
  }) : null;
  const provider = connection?.provider ?? new UnconfiguredActivationProvider();

  let worker: FulfillmentWorker;
  const bot = createBot(database, provider, () => worker.wakeUp());
  worker = new FulfillmentWorker(database, provider, {
    onReviewRequired: async order => {
      const t = messages[database.getLanguage(order.buyerTgId)];
      await bot.api.sendMessage(order.buyerTgId, orderCard(t, { ...order, status: 'RECONCILIATION_REQUIRED' }), {
        parse_mode: 'HTML',
        reply_markup: new InlineKeyboard().url(t.contact, `https://t.me/${env.SUPPORT_USERNAME}`).primary().row().text(t.ordersButton, 'menu:orders'),
      });
    },
    onCompleted: async (order, transactionRef) => {
      const t = messages[database.getLanguage(order.buyerTgId)];
      await bot.api.sendMessage(
        order.buyerTgId,
        orderCard(t, { ...order, status: 'COMPLETED', activationRef: transactionRef }),
        { parse_mode: 'HTML', reply_markup: receiptKeyboard(t, transactionRef) },
      );
    },
    onFailed: async (order) => {
      const t = messages[database.getLanguage(order.buyerTgId)];
      if (!order.paymentRef) {
        await bot.api.sendMessage(order.buyerTgId, t.failed(order.id, env.SUPPORT_USERNAME),
          { parse_mode: 'HTML', reply_markup: receiptKeyboard(t) });
        return;
      }

      let refundSucceeded = false;
      try {
        await bot.api.refundStarPayment(order.buyerTgId, order.paymentRef);
        database.markOrderRefunded(order.id);
        logger.info({ orderId: order.id, stars: order.expectedStars }, 'Звёзды возвращены покупателю');
        refundSucceeded = true;
      } catch (refundError) {
        database.markRefundRequired(order.id, String(refundError));
        logger.error({ orderId: order.id, refundError }, 'Возврат звёзд требует ручной проверки');
      }

      try {
        await bot.api.sendMessage(
          order.buyerTgId,
          refundSucceeded
            ? t.refunded(order.id)
            : t.refundFailed(order.id, env.SUPPORT_USERNAME),
          { parse_mode: 'HTML', reply_markup: receiptKeyboard(t) },
        );
      } catch (notificationError) {
        logger.warn({ orderId: order.id, notificationError }, 'Не удалось сообщить покупателю о результате возврата');
      }
    },
  });

  const server = createServer((request, response) => {
    const path = request.url?.split('?', 1)[0];
    if (request.method !== 'GET' || (path !== '/healthz' && path !== '/readyz')) {
      response.writeHead(404).end('Not found');
      return;
    }
    const ready = provider.ready;
    response.writeHead(path === '/readyz' && !ready ? 503 : 200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(path === '/healthz'
      ? { status: 'ok', uptime: process.uptime() }
      : { ready, reason: provider.readinessReason }));
  });
  server.listen(env.PORT, '0.0.0.0');
  await once(server, 'listening');

  worker.start();
  logger.info({ port: env.PORT, providerReady: provider.ready }, 'HTTP health server started');
  if (provider instanceof UnconfiguredActivationProvider) {
    logger.error({ reason: provider.readinessReason }, 'Checkout is disabled; no payments will be accepted');
  }

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down');
    await Promise.all([worker.stop(), bot.stop()]);
    await connection?.close();
    server.close();
    server.closeAllConnections();
    database.close();
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  await bot.start({
    onStart: (botInfo) => logger.info({ username: botInfo.username }, 'Telegram bot started'),
  });
}

main().catch((error) => {
  logger.fatal({ err: error }, 'Fatal startup error');
  process.exit(1);
});
