import { Api } from 'grammy';
import { env } from '../src/config/env.js';

const api = new Api(env.BOT_TOKEN);
const amount = env.ACTIVATION_AMOUNT_GRAM;
const price = env.PRICE_STARS;
const english = `💎 Activate or top up a Gram Wallet with ${amount} GRAM for ${price} ⭐.

Choose your own wallet or a friend. You can select a contact, enter an @username or send a numeric Telegram ID.

Check the recipient before paying. Find the transfer status and transaction hash in “Transfer history”.

This bot is independent of Telegram.`;
const descriptions = {
  '': english,
  en: english,
  ru: `💎 Активация и пополнение Gram Wallet
${amount.replace('.', ',')} GRAM за ${price} ⭐

Переведите GRAM себе или другу. Можно выбрать контакт, ввести @username или числовой Telegram ID.

Перед оплатой сверьте получателя. Статус и хеш подтверждённого перевода появятся в разделе «История переводов».

Это неофициальный бот. Он не связан с Telegram.`,
  zh: `💎 支付 ${price} ⭐，即可转入 ${amount} GRAM，激活 Gram 钱包或为其充值。

1. 点击「开始」。
2. 选择「给自己」或选择联系人，也可以输入 @用户名 或 Telegram 数字 ID。
3. 核对收款人并支付 ${price} ⭐。

机器人会转入 GRAM，并在链上确认后发送交易哈希。你可以在「转账记录」中查看进度。

本机器人为非官方服务，与 Telegram 无关。`,
};

const shortEnglish = `Activate a wallet with ${amount} GRAM for ${price} Telegram Stars.`;
const about = {
  '': shortEnglish,
  en: shortEnglish,
  ru: `Активируйте кошелёк переводом ${amount.replace('.', ',')} GRAM за ${price} ⭐.`,
  zh: `支付 ${price} ⭐，即可通过 ${amount} GRAM 转账激活钱包。`,
};

const commands = {
  en: ['Wallet menu', 'Profile', 'Transfer history', 'How it works'],
  ru: ['Меню кошелька', 'Профиль', 'История переводов', 'Как это работает'],
  zh: ['钱包菜单', '个人资料', '转账记录', '使用说明'],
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
    const labels = commands[language_code || 'en'];
    await api.setMyCommands(['start', 'profile', 'status', 'help'].map((command, i) => ({
      command, description: labels[i]!,
    })), { ...options, scope: { type: 'all_private_chats' } });
    console.log(`Описание и команды обновлены (${language_code || 'по умолчанию'})`);
  } catch {
    console.error(`Не удалось обновить описание (${language_code || 'по умолчанию'}). Проверьте подключение и BOT_TOKEN, затем повторите команду.`);
    process.exitCode = 1;
    break;
  }
}
