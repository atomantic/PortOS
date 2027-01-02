import { describe, expect, it } from 'vitest';
import { runErrorWords } from './runErrorWords.js';

describe('runErrorWords', () => {
  it('words a run timeout and an unavailable provider, and keeps any other text', () => {
    expect(runErrorWords('CLI run timed out after 900000ms')).toBe('It took longer than 15 minutes and was stopped.');
    expect(runErrorWords('Provider codex is unavailable (usage-limit) and fallback is disabled'))
      .toBe('codex is not available right now (usage limit). Choose another one or try again later.');
    expect(runErrorWords('The agent did not answer in the expected format.')).toBe('The agent did not answer in the expected format.');
  });
});
