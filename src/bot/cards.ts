import { GrammyError, type Api, type InlineKeyboard } from 'grammy';
import type { AppDatabase } from '../db/database.js';
import { logger } from '../utils/logger.js';
import { messages } from './messages.js';
import { orderCard, receiptKeyboard } from './screens.js';

export async function editCard(api: Api, chat: number, id: number, text: string, keyboard: InlineKeyboard) {
  try {
    await api.editMessageText(chat, id, text, { parse_mode: 'HTML', reply_markup: keyboard });
    return true;
  } catch (error) {
    if (!(error instanceof GrammyError) || error.error_code !== 400) throw error;
    if (/message is not modified/i.test(error.description)) return true;
    if (/message (can't be edited|to edit not found)|MESSAGE_ID_INVALID/i.test(error.description)) return false;
    throw error;
  }
}

// A fast worker can finish while Telegram is still delivering the payment
// acknowledgement. Wait for its message ID only when publishing the result.
export function orderNotices(api: Api, database: AppDatabase, botId: number) {
  const pending = new Map<string, Promise<number | undefined>>();
  function paid(orderId: string, buyer: number, text: string, keyboard: InlineKeyboard) {
    const key = `${buyer}:${orderId}`;
    const delivery = api.sendMessage(buyer, text, { parse_mode: 'HTML', reply_markup: keyboard })
      .then(({ message_id }) => {
        try {
          if (database.saveReceiptMessage(botId, orderId, buyer, message_id)) pending.delete(key);
        } catch (error) {
          logger.warn({ orderId, error }, 'Не удалось сохранить номер сообщения об оплате');
        }
        return message_id;
      })
      .catch(() => {
        pending.delete(key);
        logger.warn({ orderId }, 'Не удалось доставить уведомление о принятой оплате');
        return undefined;
      });
    pending.set(key, delivery);
    return delivery;
  }
  async function finish(order: { id: string; buyerTgId: number }, text: string, keyboard: InlineKeyboard) {
    const key = `${order.buyerTgId}:${order.id}`;
    const id = await pending.get(key) ?? database.receiptMessage(botId, order.id, order.buyerTgId);
    pending.delete(key);
    if (!id || !await editCard(api, order.buyerTgId, id, text, keyboard)) {
      await api.sendMessage(order.buyerTgId, text, { parse_mode: 'HTML', reply_markup: keyboard });
    }
    if (id) database.clearReceiptMessage(botId, order.id, id);
  }

  async function publish({ id }: { id: string }) {
    const order = database.getOrderById(id);
    if (!order) return;
    const t = messages[database.getLanguage(order.buyerTgId)];
    switch (order.status) {
      case 'COMPLETED':
      case 'RECONCILIATION_REQUIRED':
        return finish(order, orderCard(t, order), receiptKeyboard(t, order.activationRef ?? undefined));
      case 'FAILED':
        return finish(order, t.failed(id), receiptKeyboard(t));
      case 'REFUNDED':
        return finish(order, t.refunded(id), receiptKeyboard(t));
      case 'REFUND_REQUIRED':
        return finish(order, t.refundFailed(id), receiptKeyboard(t));
    }
  }

  // Only restore the Telegram message. Never replay a transfer or refund.
  async function recover() {
    for (const order of database.receiptsToRecover(botId)) {
      try {
        await publish(order);
      } catch (notificationError) {
        logger.warn({ orderId: order.id, notificationError }, 'Не удалось обновить квитанцию после перезапуска');
      }
    }
  }
  return { paid, finish, publish, recover };
}
