# Gram Wallet Activator

The bot accepts Telegram Stars and deploys a recipient's mainnet WalletTg contract from a dedicated TON V4R2 wallet. The live provider is opt-in.

## Тестирование на ПК без BotHost

После `npm ci` доступны два независимых режима. В каждом заказы и тестовые переводы хранятся в памяти до остановки процесса. Реальные счета Stars и отправка GRAM отключены. Для выбора получателя доступны локальные имена `@anna_lavrina` и `@oleg_ermolin`, числовой ID и кнопка выбора контакта.

- `npm run dev:local` запускает [локальный чат](http://127.0.0.1:4173/) без Telegram. Изменения TypeScript перезапускают сервер. Откройте меню заново после перезапуска.
- `npm run dev:tg` запускает отдельного бота Telegram на вашем ПК. Создайте его через `/newbot` в [BotFather](https://t.me/BotFather). В корне проекта сохраните в `.env.dev` строку `DEV_BOT_TOKEN=` с выданным токеном после знака равенства. Файл исключён из Git. Для обычного `/start` добавьте строку `DEV_OWNER_USERNAME=` со своим именем пользователя Telegram без @. Также можно открыть личную ссылку из консоли. Первый вход привязывает текущий сеанс к одному аккаунту. Для остановки нажмите Ctrl+C.

Сравните [три оформления](http://127.0.0.1:4173/styles) при запущенном `npm run dev:local`. Переключение доступно только в браузере. В Telegram используется «Классика». Главное сообщение с суммой и ценой одинаковое во всех вариантах.

- **Классика** показывает статистику по строкам и четыре кнопки в профиле. Это стандартный вариант.
- **Компакт** показывает кнопки «Себе» и «Другу» в одном ряду.
- **Акцент** выделяет расходы в профиле и даёт истории отдельную широкую кнопку.

Все варианты используют обычные эмодзи в тексте сообщений и кнопок. В обоих локальных режимах кнопка «Оплатить» запускает имитацию оплаты без списания Stars. Суммы в профиле и хеши в истории формируются локально.

## Запуск с рабочим токеном

Не запускайте этот режим с токеном, который уже используется на хостинге.

Use Node.js 20.19+ (20.x), 22.12+ (22.x), or 24.x with npm.

```bash
npm ci
cp .env.example .env
# Set BOT_TOKEN and ADMIN_IDS
npm run dev
```

Useful commands:

```bash
npm run typecheck
npm test
npm run check
npm run build
npm run start
```

Send `/start` in a private chat. The bot follows the Telegram language (English, Русский, or 简体中文) and defaults to English. It saves the language in SQLite for order notifications. After approving a checkout, the bot blocks other payment attempts on that invoice for 15 minutes while waiting for confirmation.

## Настройки Node.js-хостинга

Для перечисленных в панели образов используйте **Node 20 Debian Slim** (20.19+). В проекте и Telegram-клиенте используется один нативный драйвер `better-sqlite3`, закреплённый на версии с готовой сборкой для Linux x64 и Node 20.

| Поле панели | Значение |
| --- | --- |
| Установка | `npm ci` |
| Команда запуска | `npm start` |
| Файл запуска (если панель выбирает файл) | `index.js` в корне проекта |
| Сборка | Для `npm start` отдельная сборка не требуется. Для запуска JavaScript выполните `npm ci --include=dev`, затем `npm run build` и запускайте `node dist/index.js`. |
| Проверка доступности | `GET /healthz` на порту из `PORT` (по умолчанию 8080) |
| Хранилище | Постоянный том для SQLite и журнала. Укажите в `DB_PATH` путь к файлу на этом томе, например `/app/data/activator.db`. |
| Число экземпляров | 1 постоянно работающий процесс с исходящими соединениями к Telegram и TON Center |

Передайте значения из существующего `.env` через секреты панели. Сохраните существующие `MTPROTO_SESSION` и настройки кошелька. При переносе остановите старого бота и скопируйте каталог базы вместе с имеющимися файлами `-wal` и `-shm` на постоянный том. Направьте `DB_PATH` на перенесённый файл. На хостинг загружайте исходники и `package-lock.json`; зависимости устанавливайте на самом хостинге.

## Подключение активации

1. В существующем `.env` укажите `BOT_TOKEN` от BotFather, `TG_API_ID` и `TG_API_HASH` своего Telegram-приложения. Получить параметры приложения можно в [Telegram](https://my.telegram.org/apps).
2. Выполните локально `npm run telegram-session`. Войдите под обычным Telegram-аккаунтом с доступом к Gram Wallet. Команда сохранит строку сессии mtcute в `MTPROTO_SESSION`.
   Если код входа не приходит, остановите команду сочетанием Ctrl+C и выполните `npm run telegram-session -- --qr`. Отсканируйте код через раздел «Устройства» в Telegram на телефоне.
3. В `TON_SENDER_ADDRESS` укажите адрес отдельного развёрнутого кошелька TON V4R2 в mainnet. В `TON_SENDER_MNEMONIC` укажите стандартную TON-фразу этого кошелька в двойных кавычках. Адрес должен совпадать с адресом, вычисленным из фразы. Поддерживайте баланс для переводов и комиссии.
4. Установите `ACTIVATION_PROVIDER=ton`. По умолчанию `ACTIVATION_AMOUNT_GRAM=0.1` задаёт сумму перевода, а `PRICE_STARS=40` — цену заказа. Провайдер проверяет запас на комиссию в 0.05 GRAM. Для повышения лимитов запросов можно заполнить `TONCENTER_API_KEY` ключом mainnet.
5. Перезапустите бота. В Docker выполните `docker compose up -d --build`. Адрес `http://localhost:8080/readyz` вернёт HTTP 200 после проверки Telegram и баланса кошелька.

Для выставления счёта Telegram должен вернуть адрес и ключ именно для ID получателя. При первом обращении к незнакомому получателю может понадобиться его публичный username и доступ бота к личному чату. Бот сверяет адрес с вычисленным WalletTg StateInit, сохраняет его вместе с заказом и повторяет проверку перед отправкой. [Схема Telegram Desktop](https://github.com/telegramdesktop/tdesktop/blob/dev/Telegram/SourceFiles/mtproto/scheme/api.tl) · [WalletTg в документации TON](https://docs.ton.org/contracts/standard/wallets/telegram/integrate)

Хеш в завершённом заказе относится к транзакции получателя. После неопределённого результата заказ получает статус `RECONCILIATION_REQUIRED`. Для сверки используйте запись `activation_submissions`, адреса, seqno и комментарий `Activation <номер заказа>`. Сначала проверьте транзакции обоих кошельков. Повторная отправка для такого заказа заблокирована.

После оплаты бот сохраняет номер сообщения со статусом в таблице SQLite `pending_receipts`. При перезапуске с той же базой он обновляет незавершённые квитанции по сохранённому статусу заказа. Восстановление квитанций не запускает повторные переводы или возвраты. После доставки результата бот удаляет запись из `pending_receipts`. В профиле счётчик «В обработке» включает переводы на сверке и возвраты, которые ещё требуют проверки.

В рабочем режиме бот проверяет провайдера каждые пять минут. При первом временном сбое бот повторяет проверку через 10 секунд, пока действителен предыдущий успешный результат (до шести минут с момента проверки). При повторном сбое, проблемах с балансом или ключом бот приостанавливает оплату и повторяет проверку каждые 30 секунд. Перед отправкой бот заново проверяет кошелёк и его seqno.

При временных ошибках сети, HTTP 408, 429 и 5xx бот делает до трёх попыток чтения из TON Center с общей паузой между запросами. При потере ответа на отправку бот проверяет историю получателя. Для нового перевода бот сохраняет сумму GRAM при создании счёта. Для старых заказов без сохранённой суммы до первой отправки используется `ACTIVATION_AMOUNT_GRAM`.

## Журнал переводов

Для просмотра заказов откройте `transactions.log` рядом с базой SQLite. Каждая строка показывает время UTC+3, номер заказа и событие. При подтверждении перевода указаны сумма в GRAM и хеш. Для поиска всех этапов одного заказа используйте его номер.

```powershell
Get-Content -LiteralPath .\data\transactions.log -Encoding UTF8 -Tail 30 -Wait
```

Бот пишет JSON-строки в консоль и в `activation.log` рядом с базой SQLite. При стандартном пути базы откройте в отдельном окне PowerShell:

```powershell
Get-Content -LiteralPath .\data\activation.log -Tail 50 -Wait
```

Для просмотра одного заказа замените номер в команде:

```powershell
Select-String -LiteralPath .\data\activation.log -SimpleMatch 'НОМЕР_ЗАКАЗА'
```

В Docker вывод доступен через `docker compose logs -f gram-activator`. Уровень `LOG_LEVEL=info` включает этапы отправки. Запись о приёме запроса TON Center означает, что RPC ответил успешно. Подтверждённый перевод содержит `transactionRef` транзакции получателя. Если проверка завершилась по тайм-ауту, журнал показывает количество запросов и ошибок чтения. Заказ переходит в `RECONCILIATION_REQUIRED` для сверки.

## Журнал обращений пользователей

В `requests.log` рядом с базой каждая JSON-строка содержит время UTC+3, `updateId`, действие `action` и псевдоним `visitor`. По одному `visitor` можно связать события пользователя между перезапусками. При смене токена бота псевдонимы меняются. Записи включают команды, кнопки, сообщения и события оплаты. Текст сообщений и реквизиты платежа в этот журнал не попадают. Первый наблюдаемый шаг — отправка команды или другое действие в боте. Telegram не сообщает боту о простом просмотре его профиля.

```powershell
Get-Content -LiteralPath .\data\requests.log -Tail 30 -Wait
```

Для подсчёта посетителей за весь период журнала в PowerShell:

```powershell
Get-Content -LiteralPath .\data\requests.log | ForEach-Object { ($_ | ConvertFrom-Json).visitor } | Sort-Object -Unique | Measure-Object
```

В Docker с настройками проекта: `docker compose exec gram-activator tail -n 30 -f /app/data/requests.log`.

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
