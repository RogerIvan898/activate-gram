import { InlineKeyboard, Keyboard } from 'grammy';
import { isConfirmingPayment, type Order, type OrderStatus } from '../db/database.js';
import { code, type Messages } from './messages.js';

export function homeScreen(t: Messages, ready: boolean, amount: string, price: number) {
  const keyboard = new InlineKeyboard();
  if (ready) {
    keyboard.text(t.self(price), 'activation:self').success().row()
      .text(t.friend(price), 'activation:friend').primary().row();
  }
  keyboard.text(t.ordersButton, 'menu:orders');
  const body = ready ? t.offer(t.gram(amount), price) : t.unavailable;
  return { text: `${t.title}\n\n${body}`, keyboard };
}

export function contactKeyboard(t: Messages, requestId: number) {
  return new Keyboard()
    .requestUsers(t.chooseContact, requestId, { user_is_bot: false, max_quantity: 1, request_username: true })
    .primary().row().text(t.menuButton).resized().oneTime().placeholder(t.inputHint);
}

export function invoiceKeyboard(t: Messages, order: Order) {
  return new InlineKeyboard().pay(t.pay(order.expectedStars)).success().row()
    .text(t.change, `change:${order.id}`).text(t.cancel, `cancel:${order.id}`);
}

const icons: Record<OrderStatus, string> = {
  PENDING_PAYMENT: '🕘', PAID: '⏳', PROCESSING: '⏳', COMPLETED: '✅',
  FAILED: '⚠️', REFUND_REQUIRED: '🔎', REFUNDED: '↩️', EXPIRED: '⚪',
  RECONCILIATION_REQUIRED: '🔎',
};

export function orderCard(t: Messages, order: Order) {
  const status = order.errorMessage === 'CANCELLED_BY_BUYER' ? t.cancelled
    : isConfirmingPayment(order) ? t.confirming : t.status[order.status];
  const amounts = [
    order.amountGram && t.gram(order.amountGram),
    (order.paymentRef || ['PENDING_PAYMENT', 'EXPIRED'].includes(order.status)) && `${order.expectedStars} ⭐`,
  ].filter(Boolean).join('   ·   ');
  const lines = [
    `${icons[order.status]} <b>${status}</b>`,
    amounts && `<blockquote><b>${amounts}</b></blockquote>`,
    `${t.recipient} ${order.targetTgId}`,
    `${t.orderLabel} ${code(order.id)}`,
  ];
  if (order.status === 'RECONCILIATION_REQUIRED') lines.push(`\n${t.reviewHint}`);
  if (order.activationRef) lines.push(`\n${t.hash}`, code(order.activationRef));
  return lines.filter(Boolean).join('\n');
}

export function receiptKeyboard(t: Messages, hash?: string) {
  const keyboard = new InlineKeyboard();
  if (hash && hash.length <= 256) keyboard.copyText(t.copyHash, hash).primary().row();
  return keyboard.text(t.ordersButton, 'menu:orders').text(t.menuButton, 'menu:home');
}

export function historyScreen(
  t: Messages, order: Order | undefined, page: number,
  summary: { total: number; completed: number; active: number }, supportUsername: string,
) {
  const keyboard = new InlineKeyboard();
  const lines = [t.recentOrders];
  if (order) {
    const created = new Date(order.createdAt).toISOString().slice(0, 16).replace('T', ' ');
    lines.push(t.profile(summary.completed, summary.active), '', orderCard(t, order), '',
      `<i>${created} UTC   ·   ${page + 1} / ${summary.total}</i>`);
    if (order.activationRef && order.activationRef.length <= 256) {
      keyboard.copyText(t.copyHash, order.activationRef).primary().row();
    }
    if (['RECONCILIATION_REQUIRED', 'FAILED', 'REFUND_REQUIRED'].includes(order.status)) {
      keyboard.url(t.contact, `https://t.me/${supportUsername}`).row();
    }
    if (page > 0) keyboard.text(t.newer, `orders:${page - 1}`);
    keyboard.text(t.refresh, `refresh:${page}`);
    if (page + 1 < summary.total) keyboard.text(t.older, `orders:${page + 1}`);
    keyboard.row();
  } else {
    lines.push('', t.noOrders);
  }
  keyboard.text(t.menuButton, 'menu:home').text(t.help, 'menu:help');
  return { text: lines.join('\n'), keyboard };
}
