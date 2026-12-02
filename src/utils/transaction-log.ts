import { fromNano } from '@ton/core';

const clock = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Europe/Moscow', dateStyle: 'short', timeStyle: 'medium',
});

// Pino supplies serialized records here, after error serialization and redaction.
export function transactionLine(line: string): string {
  const event = JSON.parse(line);
  if (!event.orderId) return '';
  const fields = [clock.format(new Date(event.time)) + ' МСК', 'Заказ ' + event.orderId];
  if (event.level >= 50) fields.push('ОШИБКА');
  else if (event.level >= 40) fields.push('ВНИМАНИЕ');
  fields.push(event.msg);
  if (event.stars != null) fields.push(event.stars + ' ⭐');
  if (typeof event.amountNano === 'string' && /^\d+$/.test(event.amountNano)) {
    fields.push(fromNano(event.amountNano).replace('.', ',') + ' GRAM');
  }
  if (event.targetTgId) fields.push('получатель ' + event.targetTgId);
  if (event.retryCount) fields.push('повтор №' + event.retryCount);
  if (event.backoffMs) fields.push('через ' + event.backoffMs / 1000 + ' с');
  if (event.transactionRef) fields.push('хеш ' + event.transactionRef);
  const error = event.error ?? event.refundError ?? event.notificationError;
  if (error?.message) fields.push(error.message);
  return fields.join(' | ').replace(/[\r\n\u0000-\u001f]/g, ' ') + '\n';
}
