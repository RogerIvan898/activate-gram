import { createHmac } from 'node:crypto';
import type { Context, NextFunction } from 'grammy';
import { env } from '../config/env.js';
import { requestLogger } from '../utils/logger.js';

const buttons = new Set([
  'menu:home', 'menu:orders', 'menu:profile', 'menu:help', 'activation:self', 'activation:friend',
  'receipt:home', 'receipt:orders',
]);

function requestAction(ctx: Context): string | undefined {
  if (ctx.preCheckoutQuery) return 'pre_checkout';
  if (ctx.callbackQuery) {
    const data = ctx.callbackQuery.data;
    const action = data?.match(/^(orders|refresh):\d{1,9}$|^(cancel|change):[A-F0-9]{20}$/);
    if (action) return action[1] ?? action[2];
    return data && buttons.has(data) ? data : 'other_button';
  }
  if (ctx.message?.successful_payment) return 'successful_payment';
  if (ctx.message) {
    const command = ctx.message.text?.match(/^\/(start|status|profile|help|paysupport|admin)(?:@\w+)?(?:\s|$)/i);
    return command ? '/' + command[1]!.toLowerCase() : 'message';
  }
  return undefined;
}

export function logUserRequest(ctx: Context, next: NextFunction) {
  const action = requestAction(ctx);
  if (action && ctx.from && !ctx.from.is_bot) {
    const visitor = createHmac('sha256', env.BOT_TOKEN).update('visitor:' + ctx.from.id).digest('hex').slice(0, 24);
    requestLogger.info({ updateId: ctx.update.update_id, visitor, action });
  }
  return next();
}
