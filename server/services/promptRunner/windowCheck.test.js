import { beforeEach, describe, expect, it, vi } from 'vitest';

const windowFor = vi.hoisted(() => ({ value: 4096 }));

vi.mock('./localBudget.js', () => ({ withObservedContextWindowsLazy: async (provider) => (provider.real ? provider : { ...provider, contextWindow: windowFor.value }) }));
vi.mock('../stageRunner.js', () => ({ effectiveContextWindow: () => windowFor.value }));

const { assertTextFitsKnownWindow, assertTextFitsWindow } = await import('./windowCheck.js');

const provider = { id: 'p1' };

describe('windowCheck', () => {
  beforeEach(() => {
    windowFor.value = 4096;
  });

  it('refuses an over-window text with a coded 422 naming the character count', async () => {
    const text = 'x'.repeat(200_000);
    for (const check of [assertTextFitsKnownWindow, assertTextFitsWindow]) {
      const err = await check(provider, 'm1', text, 'Ask prompt').catch((e) => e);
      expect(err.status).toBe(422);
      expect(err.code).toBe('PIPELINE_CONTENT_OVER_WINDOW');
      expect(err.message).toMatch(/^Ask prompt is 200000 characters, over the \d+-character budget for p1\/m1/);
    }
  });

  it('returns a text that fits unchanged', async () => {
    expect(await assertTextFitsKnownWindow(provider, 'm1', 'hello', 'x')).toBe('hello');
    expect(await assertTextFitsWindow(provider, 'm1', 'hello', 'x')).toBe('hello');
  });

  it('overheadTokens shrinks the budget', async () => {
    const text = 'x'.repeat(5_000);
    expect(await assertTextFitsWindow(provider, 'm1', text, 'x')).toBe(text);
    await expect(assertTextFitsWindow(provider, 'm1', text, 'x', { overheadTokens: 3_000 })).rejects.toMatchObject({ status: 422 });
  });

  it('an unknown window sends the text as written for the known check, but the fallback applies to the general one', async () => {
    windowFor.value = undefined;
    const text = 'x'.repeat(2_000_000);
    expect(await assertTextFitsKnownWindow(provider, 'm1', text, 'x')).toBe(text);
    await expect(assertTextFitsWindow(provider, 'm1', text, 'x')).rejects.toMatchObject({ status: 422 });
  });
});

describe('assertTextFitsKnownWindow with the real known-window rule', () => {
  const huge = 'x'.repeat(600_000);
  it.each([['cli'], ['api']])('sends a %s provider with no declared window unchanged', async (type) => {
    expect(await assertTextFitsKnownWindow({ id: 'p2', type, real: true }, 'unknown-model', huge, 'Ask prompt')).toBe(huge);
  });

  it('still refuses a provider with a declared window', async () => {
    const err = await assertTextFitsKnownWindow({ id: 'p3', type: 'cli', contextWindow: 8192, real: true }, 'm', huge, 'Ask prompt').catch((e) => e);
    expect(err).toMatchObject({ status: 422, code: 'PIPELINE_CONTENT_OVER_WINDOW' });
    expect(err.message).toMatch(/^Ask prompt is 600000 characters/);
  });
});
