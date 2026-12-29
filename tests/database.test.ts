import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { AppDatabase } from '../src/db/database.js';
import { UnconfiguredActivationProvider } from '../src/activation/provider.js';
import { FulfillmentWorker } from '../src/worker/fulfillment-worker.js';

let database: AppDatabase;

beforeEach(() => {
  database = new AppDatabase(':memory:');
});

afterEach(() => {
  database.close();
});

function createOrder(expiresAt = Date.now() + 60_000): string {
  const id = crypto.randomUUID();
  database.createPendingOrder({
    id,
    buyerTgId: 1001,
    targetTgId: 2002,
    expectedStars: 50,
    expiresAt,
    maxPendingOrders: 3,
  });
  return id;
}

describe('Stars payment state transitions', () => {
  test('profile spend follows confirmed charges and subtracts successful refunds only for the buyer', () => {
    const id = createOrder();
    const payment = { orderId: id, buyerTgId: 1001, currency: 'XTR', totalAmount: 50, chargeId: 'one' };
    expect(database.getBuyerSummary(1001)).toEqual({ total: 1, completed: 0, active: 0, spentStars: 0 });
    expect(database.approveCheckout(payment)).toBe('approved');
    expect(database.getBuyerSummary(1001).spentStars).toBe(0);
    expect(database.confirmStarsPayment(payment)).toBe('paid');
    expect(database.confirmStarsPayment(payment)).toBe('duplicate');
    expect(database.getBuyerSummary(1001)).toEqual({ total: 1, completed: 0, active: 1, spentStars: 50 });
    expect(database.getBuyerSummary(2002)).toEqual({ total: 0, completed: 0, active: 0, spentStars: 0 });
    expect(database.claimNextPaidOrder()?.id).toBe(id);
    database.markOrderFailed(id, 'wallet unavailable');
    expect(database.getBuyerSummary(1001).spentStars).toBe(50);
    expect(database.getBuyerSummary(1001).active).toBe(1);
    database.markOrderRefunded(id);
    expect(database.getBuyerSummary(1001)).toEqual({ total: 1, completed: 0, active: 0, spentStars: 0 });
  });

  test('receipt recovery survives restart and only selects the original bot and buyer', () => {
    const path = join(tmpdir(), `activator-receipts-${crypto.randomUUID()}.sqlite`);
    const first = new AppDatabase(path);
    const payment = { orderId: 'receipt', buyerTgId: 1001, currency: 'XTR', totalAmount: 40, chargeId: 'one' };
    try {
      first.createPendingOrder({ id: payment.orderId, buyerTgId: 1001, targetTgId: 2002, expectedStars: 40,
        expiresAt: Date.now() + 60_000, maxPendingOrders: 3 });
      expect(first.saveReceiptMessage(42, 'receipt', 1001, 81)).toBe(false);
      expect(first.approveCheckout(payment)).toBe('approved');
      expect(first.confirmStarsPayment(payment)).toBe('paid');
      expect(first.saveReceiptMessage(42, 'receipt', 2002, 81)).toBe(false);
      expect(first.saveReceiptMessage(42, 'receipt', 1001, 82)).toBe(true);
      expect(first.receiptsToRecover(42)).toEqual([]);
      expect(first.claimNextPaidOrder()?.id).toBe('receipt');
    } finally {
      first.close();
    }
    const reopened = new AppDatabase(path);
    try {
      expect(reopened.getOrderById('receipt')?.status).toBe('RECONCILIATION_REQUIRED');
      expect(reopened.claimNextPaidOrder()).toBeNull();
      expect(reopened.receiptsToRecover(43)).toEqual([]);
      expect(reopened.receiptMessage(42, 'receipt', 2002)).toBeUndefined();
      expect(reopened.receiptMessage(43, 'receipt', 1001)).toBeUndefined();
      expect(reopened.receiptMessage(42, 'receipt', 1001)).toBe(82);
      reopened.clearReceiptMessage(42, 'receipt', 81);
      expect(reopened.receiptsToRecover(42)).toEqual([{ id: 'receipt' }]);
      reopened.clearReceiptMessage(42, 'receipt', 82);
      expect(reopened.receiptsToRecover(42)).toEqual([]);
    } finally {
      reopened.close();
      unlinkSync(path);
    }
  });

  test('opening a pre-quote database preserves existing invoices and saves new amounts across restarts', () => {
    const path = join(tmpdir(), `activator-quote-${crypto.randomUUID()}.sqlite`);
    const input = {
      id: 'legacy', buyerTgId: 1001, targetTgId: 2002, expectedStars: 40,
      expiresAt: Date.now() + 60_000, maxPendingOrders: 3,
    };
    const initial = new AppDatabase(path);
    try {
      initial.createPendingOrder(input);
    } finally {
      initial.close();
    }
    const legacy = new Database(path);
    try {
      legacy.exec('ALTER TABLE orders DROP COLUMN amount_gram');
      legacy.exec('ALTER TABLE orders DROP COLUMN checkout_query_id');
    } finally {
      legacy.close();
    }
    const checkout = { orderId: input.id, buyerTgId: input.buyerTgId, currency: 'XTR', totalAmount: 40, queryId: 'first' };
    const migrated = new AppDatabase(path);
    try {
      expect(migrated.getOrderById('legacy')).toMatchObject({ expectedStars: 40, amountGram: null });
      expect(migrated.approveCheckout(checkout)).toBe('approved');
      migrated.createPendingOrder({ ...input, id: 'quoted', amountGram: '0.2' });
      expect(() => migrated.createPendingOrder({ ...input, id: 'duplicate', amountGram: '0.2' })).toThrow('RECENT_INVOICE');
    } finally {
      migrated.close();
    }
    const reopened = new AppDatabase(path);
    try {
      expect(reopened.getOrderById('quoted')?.amountGram).toBe('0.2');
      expect(reopened.approveCheckout(checkout)).toBe('approved');
      expect(reopened.approveCheckout({ ...checkout, queryId: 'second' })).toBe('in_progress');
    } finally {
      reopened.close();
      unlinkSync(path);
    }
  });

  test('rejects a checkout with the wrong amount', () => {
    const orderId = createOrder();
    expect(database.approveCheckout({
      orderId,
      buyerTgId: 1001,
      currency: 'XTR',
      totalAmount: 49,
    })).toBe('wrong_amount');
  });

  test('rejects a checkout from another buyer', () => {
    const orderId = createOrder();
    expect(database.approveCheckout({
      orderId,
      buyerTgId: 9999,
      currency: 'XTR',
      totalAmount: 50,
    })).toBe('wrong_buyer');
  });

  test('does not accept successful_payment without an approved checkout', () => {
    const orderId = createOrder();
    expect(database.confirmStarsPayment({
      orderId,
      buyerTgId: 1001,
      currency: 'XTR',
      totalAmount: 50,
      chargeId: 'charge-1',
    })).toBe('not_approved');
  });

  test('accepts one exact payment and treats a repeated update as duplicate', () => {
    const orderId = createOrder();
    expect(database.approveCheckout({
      orderId,
      buyerTgId: 1001,
      currency: 'XTR',
      totalAmount: 50,
    })).toBe('approved');

    const payment = {
      orderId,
      buyerTgId: 1001,
      currency: 'XTR',
      totalAmount: 50,
      chargeId: 'charge-unique',
    };
    expect(database.confirmStarsPayment(payment)).toBe('paid');
    expect(database.confirmStarsPayment(payment)).toBe('duplicate');
    expect(database.getOrderById(orderId)?.status).toBe('PAID');
  });

  test('a refunded payment cannot later fulfill the order after checkout approval', () => {
    const orderId = createOrder();
    const payment = { orderId, buyerTgId: 1001, currency: 'XTR', totalAmount: 50, chargeId: 'early' };
    expect(database.confirmStarsPayment(payment)).toBe('not_approved');
    expect(database.recordPaymentException({ ...payment, invoicePayload: orderId, reason: 'not_approved' })).toBe(true);
    database.markPaymentExceptionRefunded(payment.chargeId);
    expect(database.approveCheckout(payment)).toBe('approved');
    expect(database.confirmStarsPayment(payment)).toBe('duplicate');
    expect(database.claimNextPaidOrder()).toBeNull();
    expect(database.confirmStarsPayment({ ...payment, chargeId: 'new' })).toBe('paid');
    expect(database.claimNextPaidOrder()?.id).toBe(orderId);
    database.markOrderFailed(orderId, 'wallet unavailable');
    expect(database.getOrderById(orderId)?.status).toBe('REFUND_REQUIRED');
    database.markOrderRefunded(orderId);
    expect(database.getOrderById(orderId)?.status).toBe('REFUNDED');
  });

  test('does not allow checkout after expiry', () => {
    const orderId = createOrder(Date.now() - 1_000);
    expect(database.approveCheckout({
      orderId,
      buyerTgId: 1001,
      currency: 'XTR',
      totalAmount: 50,
    })).toBe('expired');
  });


  test('claims a paid order exactly once and completes only a processing order', () => {
    const orderId = createOrder();
    expect(database.approveCheckout({
      orderId,
      buyerTgId: 1001,
      currency: 'XTR',
      totalAmount: 50,
    })).toBe('approved');
    expect(database.confirmStarsPayment({
      orderId,
      buyerTgId: 1001,
      currency: 'XTR',
      totalAmount: 50,
      chargeId: 'charge-worker',
    })).toBe('paid');

    const claimed = database.claimNextPaidOrder();
    expect(claimed?.id).toBe(orderId);
    expect(claimed?.status).toBe('PROCESSING');
    expect(database.claimNextPaidOrder()).toBeNull();

    database.markOrderCompleted(orderId, 'chain-tx-reference');
    expect(database.getOrderById(orderId)?.status).toBe('COMPLETED');
    expect(database.getOrderById(orderId)?.activationRef).toBe('chain-tx-reference');
  });

  test('does not accept an invalid Stars currency', () => {
    const orderId = createOrder();
    expect(database.approveCheckout({
      orderId,
      buyerTgId: 1001,
      currency: 'TON',
      totalAmount: 50,
    })).toBe('wrong_currency');
  });

  test('expires pending orders after their TTL', () => {
    const orderId = createOrder(Date.now() - 1_000);
    expect(database.expireOldOrders()).toBe(1);
    expect(database.getOrderById(orderId)?.status).toBe('EXPIRED');
  });

  test('invoice expiry continues while transfers are unavailable', async () => {
    const id = createOrder(Date.now() - 1_000);
    const unexpected = async () => { throw new Error('Unexpected transfer notification'); };
    const worker = new FulfillmentWorker(database, new UnconfiguredActivationProvider(), {
      onCompleted: unexpected, onFailed: unexpected, onReviewRequired: unexpected,
    });
    worker.start();
    try {
      expect(database.getOrderById(id)?.status).toBe('EXPIRED');
      expect(database.approveCheckout({ orderId: id, buyerTgId: 1001, currency: 'XTR', totalAmount: 50 })).toBe('expired');
    } finally {
      await worker.stop();
    }
  });

  test('enforces pending order limit atomically', () => {
    createOrder();
    createOrder();
    createOrder();
    expect(() => database.createPendingOrder({
      id: crypto.randomUUID(),
      buyerTgId: 1001,
      targetTgId: 2002,
      expectedStars: 50,
      expiresAt: Date.now() + 60_000,
      maxPendingOrders: 3,
    })).toThrow('PENDING_ORDER_LIMIT');
  });
});
