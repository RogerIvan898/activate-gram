# Gram Wallet Activator

The bot accepts Telegram Stars and deploys a recipient's mainnet WalletTg contract from a dedicated TON V4R2 wallet. The live provider is opt-in.

## Run locally

```bash
bun install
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

Send `/start` to choose English, Русский, or 简体中文 (Simplified Chinese). The bot saves each user's choice in SQLite for commands, checkout, and order notifications. Send `/start` again to change it.

## Подключение активации

1. В существующем `.env` укажите `BOT_TOKEN` от BotFather, `TG_API_ID` и `TG_API_HASH` своего Telegram-приложения. Получить параметры приложения можно в [Telegram](https://my.telegram.org/apps).
2. Выполните локально `bun run telegram-session`. Войдите под обычным Telegram-аккаунтом с доступом к Gram Wallet. Команда сохранит строку сессии mtcute в `MTPROTO_SESSION`.
   Если код входа не приходит, остановите команду сочетанием Ctrl+C и выполните `bun run telegram-session --qr`. Отсканируйте код через раздел «Устройства» в Telegram на телефоне.
3. В `TON_SENDER_ADDRESS` укажите адрес отдельного развёрнутого кошелька TON V4R2 в mainnet. В `TON_SENDER_MNEMONIC` укажите стандартную TON-фразу этого кошелька в двойных кавычках. Адрес должен совпадать с адресом, вычисленным из фразы. Поддерживайте баланс для переводов и комиссии.
4. Установите `ACTIVATION_PROVIDER=ton`. По умолчанию `ACTIVATION_AMOUNT_GRAM=0.1` задаёт сумму перевода, а `PRICE_STARS=40` — цену заказа. Провайдер проверяет запас на комиссию в 0.05 GRAM. Для повышения лимитов запросов можно заполнить `TONCENTER_API_KEY` ключом mainnet.
5. Перезапустите бота. В Docker выполните `docker compose up -d --build`. Адрес `http://localhost:8080/readyz` вернёт HTTP 200 после проверки Telegram и баланса кошелька.

Для выставления счёта Telegram должен вернуть адрес и ключ именно для ID получателя. При первом обращении к незнакомому получателю может понадобиться его публичный username и доступ бота к личному чату. Бот сверяет адрес с вычисленным WalletTg StateInit, сохраняет его вместе с заказом и повторяет проверку перед отправкой. [Схема Telegram Desktop](https://github.com/telegramdesktop/tdesktop/blob/dev/Telegram/SourceFiles/mtproto/scheme/api.tl) · [WalletTg в документации TON](https://docs.ton.org/contracts/standard/wallets/telegram/integrate)

Хеш в завершённом заказе относится к транзакции получателя. После неопределённого результата заказ получает статус `RECONCILIATION_REQUIRED`. Для сверки используйте запись `activation_submissions`, адреса, seqno и комментарий `Activation <номер заказа>`. Сначала проверьте транзакции обоих кошельков. Повторная отправка для такого заказа заблокирована.

## Журнал переводов

Бот пишет JSON-строки в консоль и в `activation.log` рядом с базой SQLite. При стандартном пути базы откройте в отдельном окне PowerShell:

```powershell
Get-Content -LiteralPath .\data\activation.log -Tail 50 -Wait
```

Для просмотра одного заказа замените номер в команде:

```powershell
Select-String -LiteralPath .\data\activation.log -SimpleMatch 'НОМЕР_ЗАКАЗА'
```

В Docker вывод доступен через `docker compose logs -f gram-activator`. Уровень `LOG_LEVEL=info` включает этапы отправки. Запись о приёме запроса TON Center означает, что RPC ответил успешно. Подтверждённый перевод содержит `transactionRef` транзакции получателя. Если проверка завершилась по тайм-ауту, журнал показывает количество запросов и ошибок чтения. Заказ переходит в `RECONCILIATION_REQUIRED` для сверки.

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
