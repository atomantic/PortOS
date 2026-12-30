// Telegram BotFather token shape (`<numeric bot id>:<secret>`) for every Telegram credential boundary.

// Leaf module: the client, bridge, config schema and credential writer share this one definition.
const TELEGRAM_BOT_TOKEN_REGEX = /^\d+:[A-Za-z0-9_-]+$/;

export const isValidTelegramBotToken = (token) => typeof token === 'string' && TELEGRAM_BOT_TOKEN_REGEX.test(token);
