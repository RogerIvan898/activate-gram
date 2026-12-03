import { fromNano } from '@ton/core';

const clock = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Etc/GMT-3', dateStyle: 'short', timeStyle: 'medium',
});

const stages: Record<string, string> = {
  recipient_lookup: 'проверка получателя',
  sender_check: 'проверка отправителя',
  prepare_transfer: 'подготовка перевода',
  submit: 'отправка в TON',
  confirm: 'подтверждение в TON',
};

// Pino supplies serialized records here, after error serialization and redaction.
export function transactionLine(line: string): string {
  const event = JSON.parse(line);
  if (!event.orderId) return '';
  const fields = [clock.format(new Date(event.time)) + ' UTC+3', 'Заказ ' + event.orderId];
  if (event.level >= 50) fields.push('ОШИБКА');
  else if (event.level >= 40) fields.push('ВНИМАНИЕ');
  fields.push(event.msg);
  if (event.stage && Object.hasOwn(stages, event.stage)) fields.push('этап: ' + stages[event.stage]);
  if (event.transferKind === 'activation') fields.push('активация кошелька');
  if (event.transferKind === 'top_up') fields.push('пополнение активного кошелька');
  if (event.stars != null) fields.push(event.stars + ' ⭐');
  if (typeof event.amountNano === 'string' && /^\d+$/.test(event.amountNano)) {
    fields.push(fromNano(event.amountNano).replace('.', ',') + ' GRAM');
  }
  if (event.targetTgId) fields.push('получатель ' + event.targetTgId);
  if (event.senderAddress) fields.push('адрес отправителя ' + event.senderAddress);
  if (event.recipientAddress) fields.push('адрес получателя ' + event.recipientAddress);
  if (event.seqno != null) fields.push('seqno ' + event.seqno);
  if (event.polls != null) fields.push('проверок ' + event.polls);
  if (event.readErrors != null) fields.push('ошибок чтения ' + event.readErrors);
  if (event.elapsedMs != null) fields.push('ожидание ' + (event.elapsedMs / 1000).toFixed(2).replace('.', ',') + ' с');
  if (event.retryCount) fields.push('повтор №' + event.retryCount);
  if (event.backoffMs) fields.push('через ' + event.backoffMs / 1000 + ' с');
  if (event.transactionRef) fields.push('хеш ' + event.transactionRef);
  const error = event.error ?? event.refundError ?? event.notificationError;
  if (error?.httpStatus != null) fields.push('HTTP ' + error.httpStatus);
  if (error?.telegramCode != null) fields.push('Telegram ' + error.telegramCode);
  if (error?.message) fields.push(error.message);
  return fields.join(' | ').replace(/[\r\n\u0000-\u001f]/g, ' ') + '\n';
}
