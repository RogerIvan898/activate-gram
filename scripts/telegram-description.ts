import { Api } from 'grammy';
import { env } from '../src/config/env.js';

const api = new Api(env.BOT_TOKEN);
const amount = env.ACTIVATION_AMOUNT_GRAM;
const price = env.PRICE_STARS;
const english = `This bot is independent of Telegram.

👛 Activate a Gram Wallet with a transfer of ${amount} GRAM.

1. Tap Start and choose your language.
2. Choose “For me” or enter the recipient’s numeric Telegram ID.
3. Check the recipient and pay ${price} ⭐.

The bot will send the GRAM and share the transaction hash once confirmed. Track your transfer in “My orders”.`;
const descriptions = {
  '': english,
  en: english,
  ru: `Это неофициальный бот. Он не связан с Telegram.

👛 Активируйте Gram Wallet переводом ${amount.replace('.', ',')} GRAM.

1. Нажмите «Начать» и выберите язык.
2. Выберите «Себе» или укажите числовой Telegram ID другого получателя.
3. Проверьте получателя и оплатите счёт на ${price} ⭐.

Бот отправит GRAM и пришлёт хеш транзакции после подтверждения. Статус можно посмотреть в разделе «Мои заказы».`,
  zh: `本机器人为非官方服务，与 Telegram 无关。

👛 转入 ${amount} GRAM 即可激活 Gram 钱包。

1. 点击「开始」并选择语言。
2. 选择「给自己」，或输入其他收款人的 Telegram 数字 ID。
3. 核对收款人并支付 ${price} ⭐。

机器人会转入 GRAM，并在链上确认后发送交易哈希。你可以在「我的订单」中查看进度。`,
};

const shortEnglish = `Activate a wallet with ${amount} GRAM for ${price} Telegram Stars.`;
const about = {
  '': shortEnglish,
  en: shortEnglish,
  ru: `Активируйте кошелёк переводом ${amount.replace('.', ',')} GRAM за ${price} ⭐.`,
  zh: `支付 ${price} ⭐，即可通过 ${amount} GRAM 转账激活钱包。`,
};

for (const language_code of ['', 'en', 'ru', 'zh'] as const) {
  try {
    const options = language_code ? { language_code } : {};
    await api.setMyDescription(descriptions[language_code], options);
    const saved = await api.getMyDescription(options);
    if (saved.description !== descriptions[language_code]) throw new Error('Description mismatch');
    await api.setMyShortDescription(about[language_code], options);
    const savedAbout = await api.getMyShortDescription(options);
    if (savedAbout.short_description !== about[language_code]) throw new Error('About mismatch');
    console.log(`Описание обновлено (${language_code || 'по умолчанию'})`);
  } catch {
    console.error(`Не удалось обновить описание (${language_code || 'по умолчанию'}). Проверьте подключение и BOT_TOKEN, затем повторите команду.`);
    process.exitCode = 1;
    break;
  }
}
