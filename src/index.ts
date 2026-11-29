import { env } from './config/env';
import { UnconfiguredActivationProvider } from './activation/provider';
import { createBot } from './bot/bot';
import { AppDatabase } from './db/database';
import { FulfillmentWorker } from './worker/fulfillment-worker';
import { logger } from './utils/logger';

async function main(): Promise<void> {
  const database = new AppDatabase(env.DB_PATH);
  const provider = new UnconfiguredActivationProvider();

  let worker: FulfillmentWorker;
  const bot = createBot(database, provider, () => worker.wakeUp());
  worker = new FulfillmentWorker(database, provider, {
    onCompleted: async (order, transactionRef) => {
      await bot.api.sendMessage(
        order.buyerTgId,
        `Готово: активация для Telegram ID ${order.targetTgId} подтверждена.\n` +
        `Заказ: ${order.id}\nТранзакция: ${transactionRef}`,
      );
    },
    onFailed: async (order, reason) => {
      if (!order.paymentRef) {
        await bot.api.sendMessage(order.buyerTgId, `Заказ ${order.id} завершился ошибкой: ${reason}`);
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
            ? `Активация не выполнена. Stars по заказу ${order.id} возвращены.`
            : `Активация не выполнена, автоматический возврат Stars не прошёл. ` +
              `Обратитесь в поддержку @${env.SUPPORT_USERNAME} и укажите заказ ${order.id}.`,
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
    worker.stop();
    await bot.stop();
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
  logger.fatal({ error }, 'Fatal startup error');
  process.exit(1);
});
