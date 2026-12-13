import { describe, expect, it } from 'vitest';
import { assertTextFitsKnownWindow } from './windowCheck.js';

// Real stageRunner and providerStatus: an unknown window is not the 128k planning default.
describe('assertTextFitsKnownWindow with no mocks', () => {
  const text = 'abcd'.repeat(150_000); // 600k chars, ~150k tokens by chars/4
  it.each([['cli'], ['api']])('returns a text above 128k tokens unchanged for an undeclared %s provider', async (type) => {
    expect(await assertTextFitsKnownWindow({ id: 'p', type }, 'unknown-model', text, 'Ask prompt')).toBe(text);
  });
});
