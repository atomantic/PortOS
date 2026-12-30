import { describe, it, expect } from 'vitest';
import { isValidTelegramBotToken } from './telegramTokenFormat.js';

describe('isValidTelegramBotToken', () => {
  it.each(['123456:test-token', '1:A_b-9'])('accepts the BotFather shape %j', (token) => {
    expect(isValidTelegramBotToken(token)).toBe(true);
  });

  it.each(['', '123456:', ':abc', 'abc:def', '123456', '123456:a/../b', '123456:a?b', '123456:a#b', '123456:ab cd', ' 123456:abc', null, undefined, 42])('rejects %j', (token) => {
    expect(isValidTelegramBotToken(token)).toBe(false);
  });
});
