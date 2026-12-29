import { InlineKeyboard, Keyboard } from 'grammy';
import { isConfirmingPayment, type BuyerSummary, type Order, type OrderStatus } from '../db/database.js';
import { code, type Messages, type Style } from './messages.js';

export function homeScreen(t: Messages, ready: boolean, amount: string, price: number, style: Style = 'classic') {
  const keyboard = new InlineKeyboard();
  if (ready) {
    if (style === 'compact') {
      keyboard.text(t.me, 'activation:self').primary().text(t.other, 'activation:friend').primary();
    } else {
      keyboard.text(t.self, 'activation:self').success().row().text(t.friend, 'activation:friend');
      if (style === 'classic') keyboard.primary();
    }
    keyboard.row().text(t.profileButton, 'menu:profile').text(t.help, 'menu:help');
  } else keyboard.text(t.ordersButton, 'menu:orders');
  const text = ready ? t.offer(t.gram(amount), price) : `${t.title}\n\n${t.unavailable}`;
  return { text, keyboard };
}

export function profileScreen(t: Messages, user: { id: number; first_name: string; username?: string },
  summary: BuyerSummary, style: Style = 'classic') {
  const name = code(user.username ? '@' + user.username : user.first_name.replace(/\s+/gu, ' ').trim());
  const header = `${t.profileTitle} · ${name}\nTelegram ID   ${code(user.id)}`;
  const { completed, active, spentStars, total } = summary;
  const spent = `${t.spent}   <b>${spentStars} ⭐</b>`;
  const stats = t.profile(completed, active);
  const keyboard = new InlineKeyboard();
  let body: string;
  if (style === 'compact') {
    body = `${stats}\n${spent}`;
    keyboard.text(`${t.ordersButton} · ${total}`, 'menu:orders').row()
      .text(t.help, 'menu:help').text(t.menuButton, 'menu:home');
  } else if (style === 'color') {
    body = `<blockquote>${spent}\n${stats}</blockquote>`;
    keyboard.text(`${t.ordersButton} · ${total}`, 'menu:orders').primary().row()
      .copyText(t.copyId, String(user.id)).text(t.help, 'menu:help').row()
      .text(t.menuButton, 'menu:home');
  } else {
    body = [
      `✅ ${t.completed}   <b>${completed}</b>`,
      `🕓 ${t.active}   <b>${active}</b>`,
      `💳 ${spent}`,
    ].join('\n');
    keyboard.text(`${t.history} · ${total}`, 'menu:orders').primary().copyText(t.copyId, String(user.id)).row()
      .text(t.help, 'menu:help').text(t.menuButton, 'menu:home');
  }
  return { text: header + '\n\n' + body, keyboard };
}

export function guideScreen(t: Messages) {
  const keyboard = new InlineKeyboard().text(t.ordersButton, 'menu:orders').row()
    .text(t.profileButton, 'menu:profile').text(t.menuButton, 'menu:home');
  return { text: t.guide, keyboard };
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

export function orderCard(t: Messages, order: Order, context: 'receipt' | 'history' = 'receipt') {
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
  if (context === 'receipt' && order.status === 'COMPLETED') lines.push(`\n${t.transferThanks}`);
  return lines.filter(Boolean).join('\n');
}

export function receiptKeyboard(t: Messages, hash?: string) {
  const keyboard = new InlineKeyboard();
  if (hash && hash.length <= 256) keyboard.copyText(t.copyHash, hash).primary().row();
  return keyboard.text(t.ordersButton, 'receipt:orders').text(t.menuButton, 'receipt:home');
}

export function historyScreen(
  t: Messages, order: Order | undefined, page: number,
  summary: BuyerSummary, style: Style = 'classic',
) {
  const keyboard = new InlineKeyboard();
  const lines = [t.recentOrders];
  if (order) {
    const created = new Date(order.createdAt).toISOString().slice(0, 16).replace('T', ' ');
    if (style !== 'compact') lines.push(t.profile(summary.completed, summary.active));
    lines.push('', orderCard(t, order, 'history'), '',
      `<i>${created} UTC   ·   ${page + 1} / ${summary.total}</i>`);
    if (order.activationRef && order.activationRef.length <= 256) {
      keyboard.copyText(t.copyHash, order.activationRef).primary().row();
    }
    if (page > 0) keyboard.text(t.newer, `orders:${page - 1}`);
    keyboard.text(t.refresh, `refresh:${page}`);
    if (page + 1 < summary.total) keyboard.text(t.older, `orders:${page + 1}`);
    keyboard.row();
  } else {
    lines.push('', t.noOrders);
  }
  keyboard.text(t.profileButton, 'menu:profile').text(t.menuButton, 'menu:home');
  return { text: lines.join('\n'), keyboard };
}
