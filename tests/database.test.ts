import { afterEach, beforeEach, describe, expect, test } from 'vitest';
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
