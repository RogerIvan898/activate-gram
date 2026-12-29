import { setTimeout as sleep } from 'node:timers/promises';
import { Address, beginCell, Cell, comment, contractAddress, external, internal, SendMode, storeMessage, toNano, type Transaction } from '@ton/core';
import { isTransientTonError, tonCenterTransport } from './toncenter-transport.js';
import { WalletTg, walletTgInit } from './wallet-tg.js';
import { mnemonicToPrivateKey } from '@ton/crypto';
import { TonClient, WalletContractV4 } from '@ton/ton';
import { MtPeerNotFoundError, MtTimeoutError, TelegramClient, tl } from '@mtcute/node';
import { Api, GrammyError } from 'grammy';
import { env } from '../config/env.js';
import type { AppDatabase } from '../db/database.js';
import { ActivationError, type ActivationProvider, type ActivationTarget } from './provider.js';
import { logger } from '../utils/logger.js';

// Mainnet WalletTg trampoline and initial storage layout from the TON WalletTg integration guide.
const feeReserve = toNano('0.05');
const healthIntervalMs = 5 * 60_000;
const healthRetryMs = 30_000;

function isTelegramTimeout(error: unknown): boolean {
  return error instanceof MtTimeoutError || (tl.RpcError.is(error) && error.text === 'TIMEOUT');
}

export function recipientInit(key: Uint8Array, address: Address) {
  if (key.length !== 32) throw new Error('Invalid WalletTg public key');
  const init = walletTgInit(key);
  if (!contractAddress(0, init).equals(address)) throw new Error('WalletTg address does not match StateInit');
  return init;
}

export function confirmsActivation(tx: Transaction, sender: Address, target: Address, amount: bigint, body: Cell): boolean {
  const msg = tx.inMessage;
  const phase = tx.description;
  return !!msg && msg.info.type === 'internal' && !msg.info.bounced && msg.info.src.equals(sender)
    && msg.info.dest.equals(target) && msg.info.value.coins === amount && msg.body.equals(body)
    && tx.endStatus === 'active' && phase.type === 'generic' && !phase.aborted && !phase.destroyed
    && phase.computePhase.type === 'vm' && phase.computePhase.success && (phase.actionPhase?.success ?? true);
}

type Lookup = (id: number) => Promise<{ address: Address; key: Uint8Array } | undefined>;

interface Chain {
  getContractState(address: Address): Promise<{
    state: string; code: Buffer | null; balance: bigint; lastTransaction: { hash: string } | null;
  }>;
  getTransactions(address: Address, options: { limit: number }): Promise<Transaction[]>;
  getSeqno(): Promise<number>;
  send(message: Cell): Promise<void>;
}

export class TonActivationProvider implements ActivationProvider {
  private healthyUntil = 0;
  private retryingHealthCheck = false;
  private lastSenderCheck?: { hash: string; seqno: number };
  private healthStatus = 'Checking Telegram session and sender wallet';
  public get readinessReason(): string {
    if (!this.ready && this.healthyUntil > 0) return 'Sender wallet health check expired';
    return this.healthStatus;
  }
  public get ready(): boolean { return Date.now() < this.healthyUntil; }

  canCheckout(orderId: string): boolean {
    return this.ready && !!this.db.targetAddress(orderId);
  }

  readonly resolveUsername?: (username: string) => Promise<number | undefined>;

  constructor(
    private readonly db: AppDatabase, private readonly rpc: Chain,
    private readonly wallet: WalletContractV4 | WalletTg, private readonly signingKey: Buffer,
    private readonly amount: bigint, private readonly lookup: Lookup,
    resolveUsername?: (username: string) => Promise<number | undefined>,
  ) {
    if (resolveUsername) this.resolveUsername = resolveUsername;
  }

  private async checkSender(background: boolean, amount = this.amount) {
    const state = await this.rpc.getContractState(this.wallet.address);
    // The TON SDK attaches this wallet's verified StateInit to its first external message.
    const firstSend = this.wallet instanceof WalletTg && state.state === 'uninitialized';
    if (firstSend && this.wallet instanceof WalletTg && !this.wallet.anchor.equals(this.wallet.publicKey)) {
      throw new Error('WalletTg signing key mismatch');
    }
    if (!firstSend && (state.state !== 'active' || !state.code || !Cell.fromBoc(state.code)[0]?.equals(this.wallet.init.code))) {
      throw new Error('Sender wallet must be active with matching contract code');
    }
    if (state.balance < amount + feeReserve) throw new Error('Insufficient sender balance including fees');
    const hash = state.lastTransaction?.hash;
    const cached = this.lastSenderCheck;
    let seqno = 0;
    if (!firstSend) {
      if (background && cached && cached.hash === hash) {
        seqno = cached.seqno;
      } else {
        seqno = await this.rpc.getSeqno();
        if (hash) this.lastSenderCheck = { hash, seqno };
      }
    }
    if (this.db.reservedSeqno(this.wallet.address.toRawString(), seqno)) throw new Error('Sender has an unresolved submission');
    return { seqno, deploySender: firstSend };
  }

  async refresh(probeTelegram: () => Promise<void>): Promise<number> {
    const previousReason = this.readinessReason;
    let stage = 'telegram_probe';
    try {
      await probeTelegram();
      stage = 'sender_check';
      await this.checkSender(true);
      this.healthyUntil = Date.now() + healthIntervalMs + 60_000;
      this.retryingHealthCheck = false;
      this.healthStatus = 'Ready';
      if (previousReason !== this.readinessReason) logger.info('Провайдер готов, очередь переводов доступна');
      return healthIntervalMs;
    } catch (error) {
      // One transient failure can use the previous check, but never extend its expiry.
      if (this.ready && !this.retryingHealthCheck && (isTelegramTimeout(error) || isTransientTonError(error))) {
        this.retryingHealthCheck = true;
        this.healthStatus = 'Retrying provider health check';
        logger.warn({ stage, error }, 'Временная ошибка проверки провайдера, повтор через 10 секунд');
        return 10_000;
      }
      this.healthyUntil = 0;
      this.healthStatus = error instanceof Error && ['Insufficient sender balance including fees', 'Sender wallet must be active with matching contract code', 'WalletTg signing key mismatch', 'Sender has an unresolved submission'].includes(error.message)
        ? error.message : 'Could not verify MTProto wallet access or TON Center availability';
      if (previousReason !== this.readinessReason) {
        logger.warn({ stage, reason: this.readinessReason, error }, 'Провайдер недоступен, выдача заказов приостановлена');
      }
      return healthRetryMs;
    }
  }

  private async recipient(id: number) {
    const record = await this.lookup(id).catch(async error => {
      if (!isTelegramTimeout(error)) throw error;
      await sleep(500);
      return this.lookup(id);
    }).catch(error => {
      if (tl.RpcError.is(error) && error.text === 'WALLET_UNAVAILABLE') {
        logger.info({ stage: 'recipient_lookup' }, 'Telegram сообщил, что кошелёк получателя недоступен');
        return undefined;
      }
      throw error;
    });
    if (!record) return;
    const state = (await this.rpc.getContractState(record.address)).state;
    if (state !== 'uninitialized') return { address: record.address, state };
    return { address: record.address, state, init: recipientInit(record.key, record.address) };
  }

  async inspectTarget(userId: number): Promise<ActivationTarget> {
    try {
      const target = await this.recipient(userId);
      return {
        userId, username: null, alreadyActive: target?.state === 'active', canActivate: !!target?.init,
        ...(target ? { address: target.address.toRawString() } : {}),
      };
    } catch (error) {
      logger.warn({ stage: 'recipient_lookup', error }, 'Не удалось проверить кошелёк получателя');
      throw new ActivationError('Could not verify the recipient wallet', 'retryable', 'not_sent');
    }
  }

  async activate(input: { targetUserId: number; orderId: string; idempotencyKey: string }) {
    const { orderId, targetUserId, idempotencyKey } = input;
    if (orderId !== idempotencyKey) throw new Error('Invalid idempotency key');
    const body = comment('Activation ' + orderId);
    let attempt = this.db.submission(orderId);
    let stage = 'recipient_lookup';
    if (!attempt) {
      try {
        logger.info({ orderId, stage }, 'Проверка кошелька получателя перед отправкой');
        const target = await this.recipient(targetUserId);
        const quotedAmount = this.db.getOrderById(orderId)?.amountGram;
        const amount = quotedAmount ? toNano(quotedAmount) : this.amount;
        if (!target || (!target.init && target.state !== 'active') || target.address.toRawString() !== this.db.targetAddress(orderId)) {
          throw new ActivationError('Wallet unavailable or changed since checkout', 'permanent', 'not_sent');
        }
        stage = 'sender_check';
        logger.info({ orderId, stage, amountNano: amount.toString() }, 'Проверка баланса и seqno отправителя');
        const { seqno, deploySender } = await this.checkSender(false, amount);
        stage = 'prepare_transfer';
        const transfer = await this.wallet.createTransfer({
          seqno, secretKey: this.signingKey, sendMode: this.wallet instanceof WalletTg
            ? SendMode.PAY_GAS_SEPARATELY | SendMode.IGNORE_ERRORS : SendMode.PAY_GAS_SEPARATELY,
          timeout: Math.floor(Date.now() / 1000) + 60,
          messages: [internal({ to: target.address, value: amount, bounce: true, ...(target.init ? { init: target.init } : {}), body })],
        });
        const address = target.address.toRawString();
        const source = this.wallet.address.toRawString();
        // Sender state was checked above. After reserving seqno, only sendBoc goes on the wire.
        const externalMessage = external({ to: this.wallet.address, ...(deploySender ? { init: this.wallet.init } : {}), body: transfer });
        const message = beginCell().store(storeMessage(externalMessage, { forceRef: true })).endCell();
        if (this.db.reserveSubmission(orderId, source, seqno, address, amount)) {
          // From this durable boundary onward the order may already be on chain.
          attempt = { sender: source, address, amount: amount.toString() };
          const fields = {
            orderId, seqno, amountNano: attempt.amount, stage: 'submit',
            transferKind: target.init ? 'activation' : 'top_up', senderAddress: source, recipientAddress: address,
          };
          logger.info(fields, 'Попытка отправки перевода через TON Center');
          try {
            await this.rpc.send(message);
            logger.info(fields, 'TON Center принял запрос на отправку');
          } catch (error) {
            logger.warn({ ...fields, error }, 'Отправка вернула ошибку; проверяем получателя без повторной отправки');
          }
        } else {
          attempt = this.db.submission(orderId);
          if (!attempt) throw new ActivationError('Recipient or sender seqno already reserved', 'retryable', 'not_sent');
        }
      } catch (error) {
        logger.warn({ orderId, stage, error }, 'Не удалось подготовить перевод');
        attempt = this.db.submission(orderId);
        if (!attempt) {
          if (error instanceof ActivationError) throw error;
          throw new ActivationError('Unable to prepare the transfer', 'retryable', 'not_sent');
        }
      }
    }
    const destination = Address.parse(attempt.address);
    const source = Address.parse(attempt.sender);
    const started = Date.now();
    const deadline = started + 90_000;
    let polls = 0;
    let readErrors = 0;
    let nextProgress = started + 15_000;
    logger.info({ orderId, stage: 'confirm' }, 'Ожидание транзакции получателя');
    do {
      polls++;
      try {
        const transactions = await this.rpc.getTransactions(destination, { limit: 20 });
        const confirmed = transactions.find(tx => confirmsActivation(tx, source, destination, BigInt(attempt.amount), body));
        if (confirmed) {
          const transactionRef = confirmed.hash().toString('hex');
          logger.info({ orderId, transactionRef, amountNano: attempt.amount, polls, readErrors, elapsedMs: Date.now() - started }, 'Перевод подтверждён у получателя');
          return { transactionRef };
        }
      } catch (error) {
        readErrors++;
        if (readErrors === 1 || Date.now() >= nextProgress) {
          logger.warn({ orderId, stage: 'confirm', polls, readErrors, error }, 'Ошибка чтения истории получателя');
        }
      }
      if (Date.now() >= nextProgress) {
        logger.info({ orderId, stage: 'confirm', polls, readErrors, elapsedMs: Date.now() - started }, 'Подтверждения пока нет');
        nextProgress = Date.now() + 15_000;
      }
      await sleep(3000);
    } while (Date.now() < deadline);
    logger.warn({ orderId, stage: 'confirm', polls, readErrors, elapsedMs: Date.now() - started }, 'Истекло время проверки транзакции');
    throw new ActivationError('Recipient transaction has not been confirmed', 'permanent', 'unknown');
  }
}

export class SenderConfigurationError extends Error {}

export async function connectTonProvider(db: AppDatabase) {
  if (env.TON_NETWORK !== 'mainnet') throw new Error('This WalletTg provider requires TON_NETWORK=mainnet');
  const { TG_API_ID, TG_API_HASH, MTPROTO_SESSION, TON_SENDER_MNEMONIC, TON_SENDER_ADDRESS } = env;
  if (!TG_API_ID || !/^[1-9]\d*$/.test(TG_API_ID) || !TG_API_HASH || !/^[a-f\d]{32}$/i.test(TG_API_HASH)
    || !MTPROTO_SESSION || !TON_SENDER_MNEMONIC || !TON_SENDER_ADDRESS) {
    throw new Error('TON provider requires TG_API_ID, TG_API_HASH, MTPROTO_SESSION, TON_SENDER_MNEMONIC and TON_SENDER_ADDRESS');
  }
  const amount = toNano(env.ACTIVATION_AMOUNT_GRAM);
  if (amount <= 0n) throw new Error('ACTIVATION_AMOUNT_GRAM must be positive');
  const words = TON_SENDER_MNEMONIC.trim().split(/\s+/);
  let keys = await mnemonicToPrivateKey(words);
  let wallet: WalletContractV4 | WalletTg = WalletContractV4.create({ workchain: 0, publicKey: keys.publicKey });
  let configuredAddress: Address;
  try { configuredAddress = Address.parse(TON_SENDER_ADDRESS); }
  catch { throw new SenderConfigurationError('Некорректный TON_SENDER_ADDRESS'); }
  if (!wallet.address.equals(configuredAddress)) {
    const tg = WalletTg.fromWords(words);
    if (!tg?.wallet.address.equals(configuredAddress)) throw new SenderConfigurationError('Sender address and mnemonic do not match (V4R2 / WalletTg)');
    ({ wallet, keys } = tg);
  }
  const rpc = new TonClient({ endpoint: 'https://toncenter.com/api/v2/jsonRPC', timeout: 10_000, httpAdapter: tonCenterTransport(),
    ...(env.TONCENTER_API_KEY ? { apiKey: env.TONCENTER_API_KEY } : {}) });
  const mt = new TelegramClient({ apiId: Number(TG_API_ID), apiHash: TG_API_HASH, storage: ':memory:', disableUpdates: true });
  const api = new Api(env.BOT_TOKEN);
  await mt.importSession(MTPROTO_SESSION);
  const lookup: Lookup = async id => {
    // An MTProto user session may need a public username to obtain the access hash for an unfamiliar peer.
    const peer = await mt.resolveUser(id).catch(async error => {
      if (!(error instanceof MtPeerNotFoundError)) throw error;
      const chat = await api.getChat(id).catch(error => {
        if (error instanceof GrammyError && error.error_code === 400 && /chat not found/i.test(error.description)) return undefined;
        throw error;
      });
      if (chat?.type !== 'private' || chat.id !== id || !chat.username) return undefined;
      return mt.resolveUser(chat.username, true);
    });
    if (!peer || (peer._ === 'inputUser' && peer.userId !== id)) return;
    const result = await mt.call({ _: 'wallet.getUserAddresses', id: [peer], addresses: [], force: true }, { timeout: 10_000 });
    const match = result.addresses.find(row => row.userId === id);
    return match && { address: Address.parse(match.address), key: match.publicKey };
  };
  const sender = rpc.open(wallet);
  const chain: Chain = {
    getContractState: address => rpc.getContractState(address),
    getTransactions: (address, options) => rpc.getTransactions(address, options),
    // V4's getSeqno would fetch the contract state a second time after checkSender.
    getSeqno: async () => wallet instanceof WalletTg
      ? sender.getSeqno()
      : (await rpc.runMethod(wallet.address, 'seqno')).stack.readNumber(),
    send: message => rpc.sendFile(message.toBoc()),
  };
  const resolveUsername = async (username: string) => {
    try {
      // Bypass cached aliases. The wallet lookup and all later transfers use the resolved numeric ID.
      const peer = await mt.resolvePeer(`@${username}`, true);
      if (peer._ !== 'inputPeerUser') return;
      const user = await mt.getUser(peer);
      if (user.id !== peer.userId || user.isDeleted || user.isBot) return;
      return user.id;
    } catch (error) {
      if (error instanceof MtPeerNotFoundError) return;
      throw error;
    }
  };
  const provider = new TonActivationProvider(db, chain, wallet, keys.secretKey, amount, lookup, resolveUsername);
  const probe = async () => {
    await mt.call({ _: 'wallet.getUserAddresses', id: [{ _: 'inputUserSelf' }], addresses: [] }, { timeout: 10_000 });
  };
  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  const refresh = async () => {
    const delayMs = await provider.refresh(probe);
    if (!stopped) timer = setTimeout(() => void refresh(), delayMs);
  };
  void refresh();
  return { provider, close: async () => { stopped = true; clearTimeout(timer); await mt.destroy(); } };
}
