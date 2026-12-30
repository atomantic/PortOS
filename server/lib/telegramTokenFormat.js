// Telegram BotFather token shape (`<numeric bot id>:<secret>`) for every Telegram credential boundary.

// Leaf module: the client, bridge, config schema and credential writer share this one definition.
const TELEGRAM_BOT_TOKEN_REGEX = /^\d+:[A-Za-z0-9_-]+$/;

export const isValidTelegramBotToken = (token) => typeof token === 'string' && TELEGRAM_BOT_TOKEN_REGEX.test(token);

/** Shown when a token is refused. Never put the refused value in a message or log. */
export const TELEGRAM_BOT_TOKEN_HINT = 'Enter the bot token from BotFather, for example 123456789:ABC...';
