import { mkdirSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import Database from 'better-sqlite3';
import type { Language } from '../bot/messages.js';
import { logger } from '../utils/logger.js';

const checkoutWindowMs = 15 * 60_000;

export function isConfirmingPayment(order: Order): boolean {
  return order.status === 'PENDING_PAYMENT' && order.checkoutApprovedAt !== null
    && order.checkoutApprovedAt > Date.now() - checkoutWindowMs;
}

export type OrderStatus =
  | 'PENDING_PAYMENT'
  | 'PAID'
  | 'PROCESSING'
  | 'COMPLETED'
  | 'FAILED'
  | 'REFUND_REQUIRED'
  | 'REFUNDED'
  | 'EXPIRED'
  | 'RECONCILIATION_REQUIRED';

export interface BuyerSummary {
  total: number;
  completed: number;
  active: number;
  spentStars: number;
}

interface OrderRow {
  id: string;
  buyer_tg_id: number;
  target_tg_id: number;
  status: OrderStatus;
  expected_stars: number;
  amount_gram: string | null;
  payment_ref: string | null;
  activation_ref: string | null;
  error_message: string | null;
  retry_count: number;
  next_retry_at: number;
  checkout_approved_at: number | null;
  expires_at: number;
  created_at: number;
  updated_at: number;
}

export interface Order {
  id: string;
  buyerTgId: number;
  targetTgId: number;
  status: OrderStatus;
  expectedStars: number;
  amountGram: string | null;
  paymentRef: string | null;
  activationRef: string | null;
  errorMessage: string | null;
  retryCount: number;
  nextRetryAt: number;
  checkoutApprovedAt: number | null;
  expiresAt: number;
  createdAt: number;
  updatedAt: number;
}

export interface NewOrder {
  targetAddress?: string;
  amountGram?: string;
  id: string;
  buyerTgId: number;
  targetTgId: number;
  expectedStars: number;
  expiresAt: number;
  maxPendingOrders: number;
}

export type CheckoutApproval = 'approved' | 'not_found' | 'wrong_buyer' | 'wrong_amount' | 'wrong_currency' | 'not_payable' | 'expired' | 'in_progress';
export type PaymentConfirmation = 'paid' | 'duplicate' | 'not_found' | 'wrong_buyer' | 'wrong_amount' | 'wrong_currency' | 'not_approved' | 'already_processed';

function fromRow(row: OrderRow): Order {
  return {
    id: row.id,
    buyerTgId: row.buyer_tg_id,
    targetTgId: row.target_tg_id,
    status: row.status,
    expectedStars: row.expected_stars,
    amountGram: row.amount_gram,
    paymentRef: row.payment_ref,
    activationRef: row.activation_ref,
    errorMessage: row.error_message,
    retryCount: row.retry_count,
    nextRetryAt: row.next_retry_at,
    checkoutApprovedAt: row.checkout_approved_at,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class AppDatabase {
  private readonly sql: Database.Database;

  public constructor(dbPath: string) {
    const resolvedPath = dbPath === ':memory:' ? dbPath : isAbsolute(dbPath) ? dbPath : resolve(dbPath);

    if (resolvedPath !== ':memory:') {
      mkdirSync(dirname(resolvedPath), { recursive: true });
    }

    this.sql = new Database(resolvedPath);
    this.sql.exec('PRAGMA journal_mode = WAL;');
    this.sql.exec('PRAGMA synchronous = NORMAL;');
    this.sql.exec('PRAGMA foreign_keys = ON;');
    this.sql.exec('PRAGMA busy_timeout = 5000;');
    this.migrate();
  }

  private migrate(): void {
    const submissionsSchema = `CREATE TABLE IF NOT EXISTS activation_submissions (
      order_id TEXT PRIMARY KEY REFERENCES orders(id), sender TEXT NOT NULL,
      seqno INTEGER NOT NULL, address TEXT NOT NULL, amount TEXT NOT NULL, UNIQUE(sender, seqno)
    )`;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS user_languages (
        user_id INTEGER PRIMARY KEY,
        language TEXT NOT NULL CHECK(language IN ('en', 'ru', 'zh'))
      );

      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        buyer_tg_id INTEGER NOT NULL,
        target_tg_id INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN (
          'PENDING_PAYMENT', 'PAID', 'PROCESSING', 'COMPLETED', 'FAILED',
          'REFUND_REQUIRED', 'REFUNDED', 'EXPIRED', 'RECONCILIATION_REQUIRED'
        )),
        expected_stars INTEGER NOT NULL CHECK(expected_stars > 0),
        amount_gram TEXT,
        payment_ref TEXT UNIQUE,
        activation_ref TEXT,
        error_message TEXT,
        retry_count INTEGER NOT NULL DEFAULT 0,
        next_retry_at INTEGER NOT NULL DEFAULT 0,
        checkout_approved_at INTEGER,
        checkout_query_id TEXT,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_orders_worker
        ON orders(status, next_retry_at, created_at);
      CREATE TABLE IF NOT EXISTS activation_targets (
        order_id TEXT PRIMARY KEY REFERENCES orders(id),
        address TEXT NOT NULL
      );
      ${submissionsSchema};
      CREATE INDEX IF NOT EXISTS idx_orders_buyer
        ON orders(buyer_tg_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_orders_expiry
        ON orders(status, expires_at);

      CREATE TABLE IF NOT EXISTS pending_receipts (
        order_id TEXT PRIMARY KEY REFERENCES orders(id),
        bot_id INTEGER NOT NULL,
        message_id INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS payment_exceptions (
        charge_id TEXT PRIMARY KEY,
        invoice_payload TEXT NOT NULL,
        buyer_tg_id INTEGER NOT NULL,
        currency TEXT NOT NULL,
        total_amount INTEGER NOT NULL,
        reason TEXT NOT NULL,
        refund_status TEXT NOT NULL CHECK(refund_status IN ('PENDING', 'REFUNDED', 'FAILED')),
        refund_error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);

    this.sql.transaction(() => {
      if (!this.sql.prepare("SELECT 1 FROM pragma_table_info('orders') WHERE name = 'amount_gram'").get()) {
        this.sql.exec('ALTER TABLE orders ADD COLUMN amount_gram TEXT');
      }
      if (!this.sql.prepare("SELECT 1 FROM pragma_table_info('orders') WHERE name = 'checkout_query_id'").get()) {
        this.sql.exec('ALTER TABLE orders ADD COLUMN checkout_query_id TEXT');
      }
      const oldSchema = this.sql.prepare<[], { sql: string }>(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name='activation_submissions'",
      ).get()?.sql;
      if (!oldSchema || !/address\s+TEXT\s+NOT NULL\s+UNIQUE/i.test(oldSchema)) return;
      this.sql.exec(`
        ALTER TABLE activation_submissions RENAME TO old_activation_submissions;
        ${submissionsSchema};
        INSERT INTO activation_submissions SELECT order_id, sender, seqno, address, amount FROM old_activation_submissions;
        DROP TABLE old_activation_submissions;
      `);
    }).immediate();

    // Older versions queued promotional transfers without a Stars payment.
    this.sql.prepare("UPDATE orders SET status = 'FAILED', updated_at = ? WHERE status = 'PAID' AND payment_ref IS NULL").run(Date.now());

    // Never blindly replay an external transfer after a crash. It may have
    // reached the chain before the process died but before COMPLETED was saved.
    const recovery = this.sql
      .prepare("UPDATE orders SET status = 'RECONCILIATION_REQUIRED', error_message = ?, updated_at = ? WHERE status = 'PROCESSING'")
      .run('Process restarted during fulfillment; verify the external transaction before retrying.', Date.now());

    if (recovery.changes > 0) {
      logger.error({ orders: recovery.changes }, 'Moved interrupted orders to reconciliation');
    }
  }

  public getLanguage(userId: number): Language {
    const row = this.sql
      .prepare<[number], { language: Language }>('SELECT language FROM user_languages WHERE user_id = ?')
      .get(userId);
    return row?.language ?? 'en';
  }

  public setLanguage(userId: number, language: Language): void {
    this.sql.prepare(
      `INSERT INTO user_languages (user_id, language) VALUES (?, ?)
       ON CONFLICT(user_id) DO UPDATE SET language = excluded.language`,
    ).run(userId, language);
  }

  public checkInvoiceLimit(input: Omit<NewOrder, 'id' | 'expiresAt' | 'targetAddress'>): void {
    const now = Date.now();
    const pending = this.sql.prepare(
      `SELECT COUNT(*) AS count,
        MAX(target_tg_id = ? AND expected_stars = ? AND amount_gram = ? AND created_at > ?) AS recent
       FROM orders WHERE buyer_tg_id = ? AND status = 'PENDING_PAYMENT' AND expires_at > ?`,
    ).get(input.targetTgId, input.expectedStars, input.amountGram ?? null, now - 10_000, input.buyerTgId, now) as {
      count: number; recent: number | null;
    };
    if (pending.recent) throw new Error('RECENT_INVOICE');
    if (pending.count >= input.maxPendingOrders) throw new Error('PENDING_ORDER_LIMIT');
  }

  public createPendingOrder(input: NewOrder): Order {
    const now = Date.now();
    const create = this.sql.transaction(() => {
      // Recheck atomically in case another invoice arrived during the wallet lookup.
      this.checkInvoiceLimit(input);

      this.sql
        .prepare(
          `INSERT INTO orders (
            id, buyer_tg_id, target_tg_id, status, expected_stars, amount_gram,
            expires_at, created_at, updated_at
          ) VALUES (?, ?, ?, 'PENDING_PAYMENT', ?, ?, ?, ?, ?)`,
        )
        .run(input.id, input.buyerTgId, input.targetTgId, input.expectedStars, input.amountGram ?? null, input.expiresAt, now, now);

      const row = this.getOrderById(input.id);
      if (input.targetAddress) {
        this.sql.prepare('INSERT INTO activation_targets VALUES (?, ?)').run(input.id, input.targetAddress);
      }
      if (!row) throw new Error('ORDER_INSERT_FAILED');
    });

    create.immediate();
    const createdOrder = this.getOrderById(input.id);
    if (!createdOrder) throw new Error('ORDER_INSERT_FAILED');
    return createdOrder;
  }

  public getOrderById(id: string): Order | null {
    const row = this.sql.prepare<[string], OrderRow>('SELECT * FROM orders WHERE id = ?').get(id);
    return row ? fromRow(row) : null;
  }

  public saveReceiptMessage(botId: number, orderId: string, buyer: number, messageId: number): boolean {
    return this.sql.prepare(
      `INSERT INTO pending_receipts (order_id, bot_id, message_id)
       SELECT id, ?, ? FROM orders WHERE id = ? AND buyer_tg_id = ? AND payment_ref IS NOT NULL
       ON CONFLICT(order_id) DO NOTHING`,
    ).run(botId, messageId, orderId, buyer).changes === 1;
  }

  public receiptMessage(botId: number, orderId: string, buyer: number): number | undefined {
    return this.sql.prepare<[number, string, number], { message_id: number }>(
      `SELECT message_id FROM pending_receipts JOIN orders ON orders.id = order_id
       WHERE bot_id = ? AND order_id = ? AND buyer_tg_id = ?`,
    ).get(botId, orderId, buyer)?.message_id;
  }

  public clearReceiptMessage(botId: number, orderId: string, messageId: number): void {
    this.sql.prepare('DELETE FROM pending_receipts WHERE bot_id = ? AND order_id = ? AND message_id = ?')
      .run(botId, orderId, messageId);
  }

  public receiptsToRecover(botId: number) {
    return this.sql.prepare<[number], { id: string }>(
      `SELECT orders.id FROM pending_receipts JOIN orders ON orders.id = order_id
       WHERE bot_id = ? AND status IN ('COMPLETED', 'RECONCILIATION_REQUIRED', 'FAILED', 'REFUNDED', 'REFUND_REQUIRED')`,
    ).all(botId);
  }

  public targetAddress(id: string): string | undefined {
    return this.sql.prepare<[string], { address: string }>('SELECT address FROM activation_targets WHERE order_id = ?').get(id)?.address;
  }

  public submission(id: string) {
    return this.sql.prepare<[string], { sender: string; address: string; amount: string }>(
      'SELECT sender, address, amount FROM activation_submissions WHERE order_id = ?',
    ).get(id);
  }

  public reserveSubmission(id: string, sender: string, seqno: number, address: string, amount: bigint): boolean {
    return this.sql.prepare('INSERT INTO activation_submissions VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING')
      .run(id, sender, seqno, address, amount.toString()).changes === 1;
  }

  public reservedSeqno(sender: string, seqno: number): boolean {
    return !!this.sql.prepare('SELECT 1 FROM activation_submissions WHERE sender = ? AND seqno = ?').get(sender, seqno);
  }

  public getBuyerSummary(buyerTgId: number) {
    return this.sql.prepare<[number], BuyerSummary>(
      `SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE status = 'COMPLETED') AS completed,
        COUNT(*) FILTER (WHERE status IN ('PAID', 'PROCESSING', 'RECONCILIATION_REQUIRED', 'REFUND_REQUIRED')) AS active,
        COALESCE(SUM(expected_stars) FILTER (WHERE payment_ref IS NOT NULL AND status != 'REFUNDED'), 0) AS spentStars
       FROM orders WHERE buyer_tg_id = ?`,
    ).get(buyerTgId)!;
  }

  public getRecentOrdersByBuyer(buyerTgId: number, limit = 5, offset = 0): Order[] {
    const rows = this.sql
      .prepare<[number, number, number], OrderRow>(
        'SELECT * FROM orders WHERE buyer_tg_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?',
      )
      .all(buyerTgId, Math.max(1, Math.min(20, limit)), offset);
    return rows.map(fromRow);
  }

  public cancelInvoice(orderId: string, buyerTgId: number): boolean {
    const now = Date.now();
    const result = this.sql.prepare(
      `UPDATE orders SET status = 'EXPIRED', error_message = 'CANCELLED_BY_BUYER', updated_at = ?
       WHERE id = ? AND buyer_tg_id = ? AND status = 'PENDING_PAYMENT' AND expires_at > ?
       AND (checkout_approved_at IS NULL OR checkout_approved_at <= ?)`,
    ).run(now, orderId, buyerTgId, now, now - checkoutWindowMs);
    return result.changes === 1;
  }

  public approveCheckout(input: {
    queryId?: string;
    orderId: string;
    buyerTgId: number;
    currency: string;
    totalAmount: number;
  }): CheckoutApproval {
    const order = this.getOrderById(input.orderId);
    if (!order) return 'not_found';
    if (order.buyerTgId !== input.buyerTgId) return 'wrong_buyer';
    if (input.currency !== 'XTR') return 'wrong_currency';
    if (input.totalAmount !== order.expectedStars) return 'wrong_amount';
    if (order.status === 'EXPIRED') return 'expired';
    if (order.status !== 'PENDING_PAYMENT') return 'not_payable';
    const now = Date.now();
    if (order.expiresAt <= now) return 'expired';

    // Only a replay of the same Telegram query may reuse a live approval.
    const result = this.sql
      .prepare(
        `UPDATE orders SET checkout_approved_at = ?, checkout_query_id = ?, updated_at = ?
         WHERE id = ? AND status = 'PENDING_PAYMENT' AND buyer_tg_id = ? AND expires_at > ?
           AND (checkout_approved_at IS NULL OR checkout_approved_at <= ?)`,
      )
      .run(now, input.queryId ?? null, now, input.orderId, input.buyerTgId, now, now - checkoutWindowMs);
    if (result.changes === 1) return 'approved';
    const pending = this.sql.prepare<[string], { checkout_query_id: string | null }>(
      "SELECT checkout_query_id FROM orders WHERE id = ? AND status = 'PENDING_PAYMENT'",
    ).get(input.orderId);
    if (!pending) return 'not_payable';
    return pending.checkout_query_id === input.queryId ? 'approved' : 'in_progress';
  }

  public confirmStarsPayment(input: {
    orderId: string;
    buyerTgId: number;
    currency: string;
    totalAmount: number;
    chargeId: string;
  }): PaymentConfirmation {
    // A previously unmatched charge may already have been refunded, even if
    // the invoice has since received a valid pre-checkout query.
    if (this.sql.prepare('SELECT 1 FROM payment_exceptions WHERE charge_id = ?').get(input.chargeId)) {
      return 'duplicate';
    }
    const order = this.getOrderById(input.orderId);
    if (!order) return 'not_found';

    if (order.paymentRef === input.chargeId && order.status !== 'PENDING_PAYMENT') {
      return 'duplicate';
    }
    if (order.buyerTgId !== input.buyerTgId) return 'wrong_buyer';
    if (input.currency !== 'XTR') return 'wrong_currency';
    if (input.totalAmount !== order.expectedStars) return 'wrong_amount';
    if (order.status !== 'PENDING_PAYMENT') return 'already_processed';
    if (order.checkoutApprovedAt === null) return 'not_approved';

    const now = Date.now();
    if (order.checkoutApprovedAt <= now - checkoutWindowMs) return 'not_approved';
    try {
      const result = this.sql
        .prepare(
          `UPDATE orders SET status = 'PAID', payment_ref = ?, error_message = NULL, updated_at = ?
           WHERE id = ? AND status = 'PENDING_PAYMENT' AND checkout_approved_at IS NOT NULL`,
        )
        .run(input.chargeId, now, input.orderId);
      return result.changes === 1 ? 'paid' : 'already_processed';
    } catch (error) {
      // A charge id already attached to another order is not a new payment.
      if (this.getOrderByPaymentRef(input.chargeId)) return 'duplicate';
      throw error;
    }
  }

  public recordPaymentException(input: {
    chargeId: string;
    invoicePayload: string;
    buyerTgId: number;
    currency: string;
    totalAmount: number;
    reason: string;
  }): boolean {
    // Never initiate a refund for a charge already associated with a valid order.
    if (this.getOrderByPaymentRef(input.chargeId)) return false;

    const now = Date.now();
    const result = this.sql
      .prepare(
        `INSERT INTO payment_exceptions (
          charge_id, invoice_payload, buyer_tg_id, currency, total_amount, reason,
          refund_status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)
        ON CONFLICT(charge_id) DO NOTHING`,
      )
      .run(
        input.chargeId,
        input.invoicePayload,
        input.buyerTgId,
        input.currency,
        input.totalAmount,
        input.reason.slice(0, 1000),
        now,
        now,
      );
    return result.changes === 1;
  }

  public markPaymentExceptionRefunded(chargeId: string): void {
    this.sql
      .prepare(
        `UPDATE payment_exceptions SET refund_status = 'REFUNDED', refund_error = NULL, updated_at = ?
         WHERE charge_id = ? AND refund_status = 'PENDING'`,
      )
      .run(Date.now(), chargeId);
  }

  public markPaymentExceptionRefundFailed(chargeId: string, error: string): void {
    this.sql
      .prepare(
        `UPDATE payment_exceptions SET refund_status = 'FAILED', refund_error = ?, updated_at = ?
         WHERE charge_id = ? AND refund_status = 'PENDING'`,
      )
      .run(error.slice(0, 1000), Date.now(), chargeId);
  }

  public countUnresolvedPaymentExceptions(): number {
    const row = this.sql
      .prepare<[], { count: number }>(
        `SELECT COUNT(*) AS count FROM payment_exceptions WHERE refund_status != 'REFUNDED'`,
      )
      .get();
    return row?.count ?? 0;
  }

  private getOrderByPaymentRef(paymentRef: string): Order | null {
    const row = this.sql
      .prepare<[string], OrderRow>('SELECT * FROM orders WHERE payment_ref = ?')
      .get(paymentRef);
    return row ? fromRow(row) : null;
  }

  public claimNextPaidOrder(): Order | null {
    let claimedOrderId: string | null = null;
    const claim = this.sql.transaction(() => {
      const now = Date.now();
      const row = this.sql
        .prepare<[number], OrderRow>(
          "SELECT * FROM orders WHERE status = 'PAID' AND payment_ref IS NOT NULL AND next_retry_at <= ? ORDER BY created_at ASC LIMIT 1",
        )
        .get(now);
      if (!row) return;

      const updated = this.sql
        .prepare("UPDATE orders SET status = 'PROCESSING', updated_at = ? WHERE id = ? AND status = 'PAID'")
        .run(now, row.id);
      if (updated.changes !== 1) return;
      claimedOrderId = row.id;
    });

    claim.immediate();
    return claimedOrderId ? this.getOrderById(claimedOrderId) : null;
  }

  public markOrderCompleted(orderId: string, transactionRef: string): void {
    const result = this.sql
      .prepare(
        `UPDATE orders SET status = 'COMPLETED', activation_ref = ?, error_message = NULL, updated_at = ?
         WHERE id = ? AND status = 'PROCESSING'`,
      )
      .run(transactionRef, Date.now(), orderId);
    if (result.changes !== 1) throw new Error(`Could not complete order ${orderId}`);
  }

  public scheduleOrderRetry(orderId: string, retryCount: number, nextRetryAt: number, error: string): void {
    this.sql
      .prepare(
        `UPDATE orders SET status = 'PAID', retry_count = ?, next_retry_at = ?, error_message = ?, updated_at = ?
         WHERE id = ? AND status = 'PROCESSING'`,
      )
      .run(retryCount, nextRetryAt, error.slice(0, 1000), Date.now(), orderId);
  }

  public markOrderFailed(orderId: string, error: string): void {
    this.sql
      .prepare(
        `UPDATE orders SET status = CASE WHEN payment_ref IS NULL THEN 'FAILED' ELSE 'REFUND_REQUIRED' END,
         error_message = ?, updated_at = ?
         WHERE id = ? AND status = 'PROCESSING'`,
      )
      .run(error.slice(0, 1000), Date.now(), orderId);
  }

  public markOrderReconciliationRequired(orderId: string, error: string): void {
    this.sql
      .prepare(
        `UPDATE orders SET status = 'RECONCILIATION_REQUIRED', error_message = ?, updated_at = ?
         WHERE id = ? AND status = 'PROCESSING'`,
      )
      .run(error.slice(0, 1000), Date.now(), orderId);
  }

  public markRefundRequired(orderId: string, error: string): void {
    this.sql
      .prepare(
        `UPDATE orders SET status = 'REFUND_REQUIRED', error_message = ?, updated_at = ?
         WHERE id = ? AND status IN ('FAILED', 'REFUND_REQUIRED')`,
      )
      .run(error.slice(0, 1000), Date.now(), orderId);
  }

  public markOrderRefunded(orderId: string): void {
    this.sql
      .prepare(
        `UPDATE orders SET status = 'REFUNDED', error_message = NULL, updated_at = ?
         WHERE id = ? AND status IN ('FAILED', 'REFUND_REQUIRED')`,
      )
      .run(Date.now(), orderId);
  }

  public expireUndeliveredInvoice(id: string): void {
    this.sql.prepare(
      `UPDATE orders SET status = 'EXPIRED', updated_at = ?
       WHERE id = ? AND status = 'PENDING_PAYMENT' AND checkout_approved_at IS NULL`,
    ).run(Date.now(), id);
  }

  public expireOldOrders(): number {
    const result = this.sql
      .prepare(
        `UPDATE orders SET status = 'EXPIRED', updated_at = ?
         WHERE status = 'PENDING_PAYMENT' AND expires_at <= ?
           AND (checkout_approved_at IS NULL OR checkout_approved_at <= ?)`,
      )
      .run(Date.now(), Date.now(), Date.now() - checkoutWindowMs);
    return result.changes;
  }

  public getStats(): Record<OrderStatus, number> & { total: number } {
    const rows = this.sql
      .prepare<[], { status: OrderStatus; count: number }>('SELECT status, COUNT(*) AS count FROM orders GROUP BY status')
      .all();
    const stats: Record<OrderStatus, number> & { total: number } = {
      PENDING_PAYMENT: 0,
      PAID: 0,
      PROCESSING: 0,
      COMPLETED: 0,
      FAILED: 0,
      REFUND_REQUIRED: 0,
      REFUNDED: 0,
      EXPIRED: 0,
      RECONCILIATION_REQUIRED: 0,
      total: 0,
    };

    for (const row of rows) {
      stats[row.status] = row.count;
      stats.total += row.count;
    }
    return stats;
  }

  public close(): void {
    this.sql.close();
  }
}
