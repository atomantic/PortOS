import { describe, expect, it, vi } from 'vitest';

const runPromptThroughProvider = vi.hoisted(() => vi.fn(async () => ({ text: 'note("c3")' })));
vi.mock('./promptRunner.js', () => ({
  assertProvider: () => {},
  resolveProviderAndModel: async () => ({ provider: { id: 'prov' }, selectedModel: 'm' }),
  runPromptThroughProvider,
}));

const { previewMusicCodePrompt, writeMusicCode } = await import('./musicCode.js');
const { CREATIVE_LATITUDE_ADDITION, withCreativeLatitude } = await import('../lib/creativeLatitude.js');

describe('music code prompt', () => {
  // Catches the preview omitting the creative-latitude clause the hub stamps onto the sent prompt (#21498).
  it('previews the same prompt it sends, with the creative-latitude chip', async () => {
    const brief = { language: 'strudel', lyrics: 'a slow tide' };
    const preview = previewMusicCodePrompt(brief);
    await writeMusicCode({ providerId: 'prov', ...brief });
    const sent = runPromptThroughProvider.mock.calls[0][0].prompt;
    expect(sent).toBe(preview.sentPrompt);
    expect(withCreativeLatitude(sent)).toBe(sent);
    expect(preview.promptAdditions).toContainEqual(CREATIVE_LATITUDE_ADDITION);
  });
});
