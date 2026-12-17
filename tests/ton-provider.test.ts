import { expect, test, vi } from 'vitest';
import { Address, comment, toNano } from '@ton/core';
import { keyPairFromSeed } from '@ton/crypto';
import { Blockchain } from '@ton/sandbox';
import { WalletContractV4 } from '@ton/ton';
import { tl } from '@mtcute/node';
import { AxiosError } from 'axios';
import { WalletTg } from '../src/activation/wallet-tg.js';
import { AppDatabase } from '../src/db/database.js';
import { confirmsActivation, recipientInit, TonActivationProvider } from '../src/activation/ton-provider.js';

test('health retries a brief network failure only after successful verification and fails closed on repeated or permanent errors', async () => {
  const db = new AppDatabase(':memory:');
  const keys = keyPairFromSeed(Buffer.alloc(32, 1));
  const wallet = WalletContractV4.create({ workchain: 0, publicKey: keys.publicKey });
  const state = { state: 'active', code: wallet.init.code.toBoc(), balance: toNano('1'), lastTransaction: null };
  const getContractState = vi.fn(async () => state);
  const lookup = vi.fn(async () => ({ address: wallet.address, key: keys.publicKey }));
  const provider = new TonActivationProvider(db, {
    getContractState, getSeqno: async () => 1, send: async () => { throw new Error('Unexpected broadcast'); },
    getTransactions: async () => [],
  }, wallet, keys.secretKey, toNano('0.1'), lookup);
  const timeout = async () => { throw new tl.RpcError(400, 'TIMEOUT'); };
  const ok = async () => {};
  try {
    await provider.refresh(timeout);
    expect(provider.ready).toBe(false);
    expect(await provider.refresh(ok)).toBe(300_000);
    expect(await provider.refresh(timeout)).toBe(10_000);
    expect(provider.ready).toBe(true);
    await provider.refresh(timeout);
    expect(provider.ready).toBe(false);
    await provider.refresh(ok);
    getContractState.mockRejectedValueOnce(new AxiosError('DNS', 'EAI_AGAIN'));
    expect(await provider.refresh(ok)).toBe(10_000);
    expect(provider.ready).toBe(true);
    await provider.refresh(ok);
    getContractState.mockResolvedValueOnce({ ...state, balance: 0n });
    await provider.refresh(ok);
    expect(provider.ready).toBe(false);
    expect(provider.readinessReason).toMatch(/Insufficient/);
    await provider.refresh(ok);
    lookup.mockRejectedValueOnce(new tl.RpcError(400, 'WALLET_UNAVAILABLE'));
    await expect(provider.inspectTarget(42)).resolves.toMatchObject({ canActivate: false, alreadyActive: false });
    expect(lookup).toHaveBeenCalledTimes(1);
    lookup.mockRejectedValueOnce(new tl.RpcError(400, 'TIMEOUT'));
    await expect(provider.inspectTarget(42)).resolves.toMatchObject({ alreadyActive: true });
    expect(lookup).toHaveBeenCalledTimes(3);
    expect(provider.ready).toBe(true);
  } finally {
    db.close();
  }
});

test.each(['V4R2', 'WalletTg'])('%s deploys WalletTg, confirms its transaction and handles a lost send acknowledgement exactly once', async version => {
  const blockchain = await Blockchain.create();
  const treasury = await blockchain.treasury('funding');
  const keys = keyPairFromSeed(Buffer.alloc(32, 1));
  const wallet = version === 'WalletTg' ? new WalletTg(keys.publicKey, keys.publicKey)
    : WalletContractV4.create({ workchain: 0, publicKey: keys.publicKey });
  const sender = blockchain.openContract(wallet);
  const getSeqno = vi.fn(() => sender.getSeqno());
  await treasury.send({ to: wallet.address, value: toNano('1'), bounce: false,
    ...(version === 'V4R2' ? { init: wallet.init } : {}) });
  const key = Buffer.alloc(32, 7);
  const address = Address.parse('0:83572c7fa680be9ff2906c35db9aed9f350897f1a07506fbc7154fdef083f5b0');
  expect(() => recipientInit(keys.publicKey, address)).toThrow('does not match');
  let sends = 0;
  const db = new AppDatabase(':memory:');
  try {
    const amount = toNano('0.1');
    const provider = new TonActivationProvider(db, {
      getContractState: async target => {
        const account = await blockchain.getContract(target);
        const state = account.accountState;
        return {
          state: !state || state.type === 'uninit' ? 'uninitialized' : state.type,
          code: state?.type === 'active' ? state.state.code?.toBoc() ?? null : null,
          balance: account.balance,
          lastTransaction: account.lastTransactionHash ? { hash: account.lastTransactionHash.toString(16) } : null,
        };
      },
      getSeqno,
      send: async transfer => {
        sends++;
        await blockchain.sendMessage(transfer);
        throw new Error('RPC response lost');
      },
      getTransactions: (target, opts) => blockchain.getTransactions(target, opts),
    }, wallet, keys.secretKey, amount, async id => id === 42 ? { address, key } : undefined);
    await provider.refresh(async () => {});
    expect(provider.ready).toBe(true);
    await provider.refresh(async () => {});
    expect(getSeqno).toHaveBeenCalledTimes(version === 'V4R2' ? 1 : 0);
    expect(await provider.inspectTarget(42)).toMatchObject({ canActivate: true, alreadyActive: false });
    expect(await provider.inspectTarget(43)).toMatchObject({ canActivate: false });
    const order = { id: 'abc123', targetTgId: 42, buyerTgId: 1, expectedStars: 50, expiresAt: Date.now() + 60000, maxPendingOrders: 3 };
    db.createPendingOrder({ ...order, targetAddress: address.toRawString() });
    db.createPendingOrder({ ...order, id: 'changed', targetAddress: wallet.address.toRawString() });
    await expect(provider.activate({ orderId: 'changed', idempotencyKey: 'changed', targetUserId: 42 })).rejects.toThrow('changed since checkout');
    const request = { targetUserId: 42, orderId: order.id, idempotencyKey: order.id };
    const result = await provider.activate(request);
    const [tx] = await blockchain.getTransactions(address, { limit: 1 });
    if (!tx) throw new Error('No recipient transaction');
    expect(result.transactionRef).toBe(tx.hash().toString('hex'));
    expect(confirmsActivation(tx, wallet.address, address, amount, comment('wrong order'))).toBe(false);
    expect(confirmsActivation(tx, wallet.address, address, amount + 1n, comment('Activation ' + order.id))).toBe(false);
    expect(await provider.activate(request)).toEqual(result);
    expect(sends).toBe(1);
    getSeqno.mockClear();
    await provider.refresh(async () => {});
    await provider.refresh(async () => {});
    expect(getSeqno).toHaveBeenCalledTimes(1);
    expect(await provider.inspectTarget(42)).toMatchObject({ canActivate: false, alreadyActive: true });
    db.createPendingOrder({ ...order, id: 'topup', targetAddress: address.toRawString(), amountGram: '0.12' });
    const topUp = { targetUserId: 42, orderId: 'topup', idempotencyKey: 'topup' };
    const receipt = await provider.activate(topUp);
    expect(db.submission('topup')?.amount).toBe(toNano('0.12').toString());
    expect(getSeqno).toHaveBeenCalledTimes(2);
    expect(receipt.transactionRef).not.toBe(result.transactionRef);
    expect(await provider.activate(topUp)).toEqual(receipt);
    expect(sends).toBe(2);
    await provider.refresh(async () => { throw new Error('revoked session'); });
    expect(provider.ready).toBe(false);
  } finally {
    db.close();
  }
}, 10_000);
