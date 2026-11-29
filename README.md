# Gram Wallet Activator — reviewed Bun baseline

**Status: runnable Bun bot and payment/fulfillment framework; live WalletTg activation is intentionally disabled until a real provider is verified.**

The original implementation contains an unverified MTProto fulfillment path. This project intentionally fails closed: the default `UnconfiguredActivationProvider` reports `ready = false`, so users cannot be charged until a verified activation provider is implemented and tested.

## Stack

- Bun 1.3.14+
- TypeScript, strict mode
- grammY 1.46.0
- Bun native SQLite (`bun:sqlite`)
- Zod 4
- Pino

No Node.js runtime, `better-sqlite3`, `tsx`, `@mtcute/node`, mnemonic phrase, or TON payment watcher is included. The default DB filename is intentionally different from the one in the supplied Node.js version.

## Run locally

```bash
bun install
# Bun creates bun.lock on first install; commit it so Docker can use frozen installs
cp .env.example .env
# Set BOT_TOKEN and ADMIN_IDS
bun run dev
```

Useful commands:

```bash
bun run typecheck
bun test
bun run check
bun run build
bun run start
```

The bot starts in safe mode and explains why activation is unavailable. It does not create invoices and cannot collect payment while the provider is unconfigured. `/readyz` returns HTTP 503 until a verified provider is wired in. `/healthz` reports process liveness.

## Before enabling checkout

Implement `ActivationProvider` in `src/activation/provider.ts` and replace `UnconfiguredActivationProvider` in `src/index.ts` only after all of the following are true:

1. The recipient address and its deployment `StateInit` are obtained through a documented, supported Telegram wallet integration.
2. The outgoing transfer is submitted through a supported wallet flow, not an invented MTProto method.
3. Repeated `activate()` calls with the same `idempotencyKey` cannot send a second transfer.
4. The provider verifies the actual destination transaction on-chain and returns a real transaction hash/reference.
5. A test suite covers uninitialised recipient wallets, already-active wallets, timeouts with unknown outcomes, duplicate callbacks, expired requests, and process restart during submission.
6. Operational monitoring alerts on `RECONCILIATION_REQUIRED`, `REFUND_REQUIRED`, and provider readiness failures.

`activate()` must distinguish errors where a transfer is definitely not sent from errors where the result is unknown. Unknown outcomes are not retried automatically.

## Payment policy

This baseline includes Telegram Stars only. Telegram's Bot Platform Developer Terms require purchases of digital goods and services inside Telegram bots to be executed exclusively in Telegram Stars (`XTR`). The proposed TON/GRAM payment option is therefore omitted from this bot checkout.

## Database and recovery semantics

- The pending-order cap is checked inside a SQLite immediate transaction.
- Stars checkout checks buyer ID, currency, amount, order status and expiry.
- Successful payment checks the same values and requires an approved pre-checkout query.
- Telegram charge IDs are unique.
- A process restart moves interrupted `PROCESSING` orders to `RECONCILIATION_REQUIRED`; it does not blindly put them back into the execution queue.
- A permanent fulfillment error triggers a Stars refund. If refunding fails, the order is marked `REFUND_REQUIRED` and requires admin action.

## Docker

```bash
docker compose up --build -d
```

The health check targets `/healthz`. `/readyz` remains 503 until a real activation provider is configured.

## Review

See [REVIEW.md](./REVIEW.md) for the findings against the supplied source code and references.
