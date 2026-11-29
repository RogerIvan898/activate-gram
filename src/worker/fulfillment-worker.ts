import { ActivationError, type ActivationProvider } from '../activation/provider';
import type { AppDatabase, Order } from '../db/database';
import { logger } from '../utils/logger';

const MAX_RETRIES = 5;
const BASE_BACKOFF_MS = 3_000;
const MAX_BACKOFF_MS = 5 * 60_000;

export interface FulfillmentHooks {
  onCompleted(order: Order, transactionRef: string): Promise<void>;
  onFailed(order: Order, reason: string): Promise<void>;
}

export class FulfillmentWorker {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  public constructor(
    private readonly database: AppDatabase,
    private readonly provider: ActivationProvider,
    private readonly hooks: FulfillmentHooks,
  ) {}

  public start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), 2_000);
    void this.tick();
    logger.info('Fulfillment worker started');
  }

  public stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  public wakeUp(): void {
    void this.tick();
  }

  private async tick(): Promise<void> {
    if (this.running || !this.provider.ready) return;
    this.running = true;

    try {
      this.database.expireOldOrders();
      while (this.provider.ready) {
        const order = this.database.claimNextPaidOrder();
        if (!order) break;
        await this.processOrder(order);
      }
    } catch (error) {
      logger.error({ error }, 'Unexpected fulfillment loop error');
    } finally {
      this.running = false;
    }
  }

  private async processOrder(order: Order): Promise<void> {
    logger.info({ orderId: order.id, targetTgId: order.targetTgId }, 'Processing activation order');

    let transactionRef: string;
    try {
      const result = await this.provider.activate({
        targetUserId: order.targetTgId,
        orderId: order.id,
        // A provider must deduplicate repeated calls using this stable key.
        idempotencyKey: order.id,
      });
      transactionRef = result.transactionRef.trim();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);

      // Unknown errors may happen after a network request reached the provider.
      // Do not assume "not sent" and do not issue a refund automatically.
      if (!(error instanceof ActivationError) || error.deliveryState === 'unknown') {
        this.database.markOrderReconciliationRequired(order.id, reason);
        logger.error({ orderId: order.id, error }, 'Activation outcome is unknown; automatic retry blocked');
        return;
      }

      if (error.kind === 'retryable' && error.deliveryState === 'not_sent') {
        const retryCount = order.retryCount + 1;
        if (retryCount <= MAX_RETRIES) {
          const backoffMs = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** (retryCount - 1));
          this.database.scheduleOrderRetry(order.id, retryCount, Date.now() + backoffMs, reason);
          logger.warn({ orderId: order.id, retryCount, backoffMs, error }, 'Retrying activation');
          return;
        }
      }

      this.database.markOrderFailed(order.id, reason);
      logger.error({ orderId: order.id, error }, 'Activation failed permanently');
      await this.hooks.onFailed(order, reason);
      return;
    }

    if (!transactionRef) {
      this.database.markOrderReconciliationRequired(
        order.id,
        'Provider returned no verifiable transaction reference.',
      );
      return;
    }

    try {
      this.database.markOrderCompleted(order.id, transactionRef);
    } catch (error) {
      // The external transfer may already be final. Keep this order for manual
      // reconciliation rather than trying to send again or refunding blindly.
      this.database.markOrderReconciliationRequired(
        order.id,
        `Transfer may have succeeded but local completion could not be saved: ${String(error)}`,
      );
      logger.fatal({ orderId: order.id, error }, 'Could not persist successful activation');
      return;
    }

    try {
      await this.hooks.onCompleted(order, transactionRef);
    } catch (notificationError) {
      // Notification failure must never revert a fulfilled order or trigger a refund.
      logger.warn({ orderId: order.id, notificationError }, 'Activation completed but notification failed');
    }
  }
}
