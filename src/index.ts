import { env } from './config/env';
import { InlineKeyboard } from 'grammy';
import { UnconfiguredActivationProvider } from './activation/provider';
import { connectTonProvider, SenderConfigurationError } from './activation/ton-provider';
import { createBot } from './bot/bot';
import { messages } from './bot/messages';
import { AppDatabase } from './db/database';
import { FulfillmentWorker } from './worker/fulfillment-worker';
import { enableFileLogging, logger } from './utils/logger';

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
      await bot.api.sendMessage(order.buyerTgId, `${t.orderLabel} ${order.id}\n\n${t.reviewHint}`, {
        reply_markup: new InlineKeyboard().url(t.contact, `https://t.me/${env.SUPPORT_USERNAME}`).row().text(t.ordersButton, 'menu:orders'),
      });
    },
    onCompleted: async (order, transactionRef) => {
      const t = messages[database.getLanguage(order.buyerTgId)];
      await bot.api.sendMessage(
        order.buyerTgId,
        t.completed(order.targetTgId, order.id, transactionRef),
      );
    },
    onFailed: async (order) => {
      const t = messages[database.getLanguage(order.buyerTgId)];
      if (!order.paymentRef) {
        await bot.api.sendMessage(order.buyerTgId, t.failed(order.id, env.SUPPORT_USERNAME));
        return;
      }

      let refundSucceeded = false;
      try {
        await bot.api.refundStarPayment(order.buyerTgId, order.paymentRef);
        database.markOrderRefunded(order.id);
        refundSucceeded = true;
      } catch (refundError) {
        database.markRefundRequired(order.id, String(refundError));
        logger.error({ orderId: order.id, refundError }, 'Stars refund failed; manual action required');
      }

      try {
        await bot.api.sendMessage(
          order.buyerTgId,
          refundSucceeded
            ? t.refunded(order.id)
            : t.refundFailed(order.id, env.SUPPORT_USERNAME),
        );
      } catch (notificationError) {
        logger.warn({ orderId: order.id, notificationError }, 'Could not notify buyer about failed activation/refund');
      }
    },
  });

  const server = Bun.serve({
    port: env.PORT,
    fetch(request) {
      const url = new URL(request.url);
      if (request.method === 'GET' && url.pathname === '/healthz') {
        return Response.json({ status: 'ok', uptime: process.uptime() });
      }
      if (request.method === 'GET' && url.pathname === '/readyz') {
        return Response.json(
          { ready: provider.ready, reason: provider.readinessReason },
          { status: provider.ready ? 200 : 503 },
        );
      }
      return new Response('Not found', { status: 404 });
    },
  });

  worker.start();
  logger.info({ port: server.port, providerReady: provider.ready }, 'HTTP health server started');
  if (!provider.ready) {
    logger.error({ reason: provider.readinessReason }, 'Checkout is disabled; no payments will be accepted');
  }

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Shutting down');
    await Promise.all([worker.stop(), bot.stop()]);
    await connection?.close();
    server.stop(true);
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
