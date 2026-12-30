/**
 * Telegram bot config + test schemas.
 */

import { z } from './schema/index.js';
import { isValidTelegramBotToken, TELEGRAM_BOT_TOKEN_HINT } from './telegramTokenFormat.js';

export const telegramConfigSchema = z.object({
  token: z.string().trim()
    .refine((value) => value === '' || isValidTelegramBotToken(value), { message: TELEGRAM_BOT_TOKEN_HINT })
    .optional().default(''),
  chatId: z.string().optional().default('')
});

export const telegramTestSchema = z.object({
  message: z.string().optional()
});

export const telegramMethodSchema = z.object({
  method: z.enum(['manual', 'mcp-bridge'])
});

// PUT /api/telegram/forward-types — the set of notification types forwarded to
// Telegram. An array of type-name strings (empty array clears all forwarding).
export const telegramForwardTypesSchema = z.object({
  forwardTypes: z.array(z.string())
});
