import { describe, it, expect, vi, beforeEach } from 'vitest';

const ai = vi.hoisted(() => ({ runPromptThroughProvider: vi.fn() }));
vi.mock('./promptRunner.js', () => ({
  resolveProviderAndModel: vi.fn(async () => ({ provider: { id: 'fake', type: 'api' }, selectedModel: 'm' })),
  assertProvider: vi.fn(),
  runPromptThroughProvider: ai.runPromptThroughProvider,
}));

import { generateRound, deriveRoundParts } from './roundsAI.js';

const BASE_SCORE = ['clef: treble', 'key: G', 'time: 4/4', 'tempo: 68', '', '| [G] B4q.(miss) A4e(the) B4q.(train) A4e(I\'m) |'].join('\n');

beforeEach(() => {
  ai.runPromptThroughProvider.mockReset();
});

describe('deriveRoundParts sent prompt', () => {
  it('sends an 8,000-character base score to the provider whole and returns the sent text', async () => {
    ai.runPromptThroughProvider.mockResolvedValue({
      text: JSON.stringify({ parts: [{ id: 'bass', score: 'clef: bass\n| C3w |' }] }),
      model: 'm',
    });
    const longScore = `${BASE_SCORE}\n${'| C4q D4q E4q F4q |'.repeat(500)}`.slice(0, 8000);
    expect(longScore).toHaveLength(8000);
    const out = await deriveRoundParts({ song: { id: 's', key: 'G major', score: longScore }, effort: 'high' });
    const { prompt: sent, effort } = ai.runPromptThroughProvider.mock.calls[0][0];
    expect(effort).toBe('high');
    expect(sent).toContain(longScore);
    expect(out.sentPrompt).toBe(sent);
    expect(out.promptAdditions.map((a) => a.id)).toEqual(
      expect.arrayContaining(['arranger-instructions', 'parts-to-write', 'voicing-rules', 'creative-latitude']),
    );
    for (const a of out.promptAdditions) expect(sent).toContain(a.text);
  });
});

describe('generateRound sent prompt', () => {
  it('returns the exact prompt the runner received, with labelled additions', async () => {
    ai.runPromptThroughProvider.mockResolvedValue({ text: JSON.stringify({ title: 'T', notation: 'C - G' }), model: 'm' });
    const out = await generateRound({
      brief: 'a travelling lament', mood: 'spacious',
      existingRound: { title: 'Draft', sections: [{ label: 'Verse 1', lyrics: 'la la' }] },
    });
    const sent = ai.runPromptThroughProvider.mock.calls[0][0].prompt;
    expect(out.sentPrompt).toBe(sent);
    expect(sent).toContain('Brief: a travelling lament');
    expect(sent).toContain('Mood / feel: spacious');
    expect(out.promptAdditions.map((a) => a.id)).toEqual([
      'arranger-instructions', 'existing-draft', 'vocabulary', 'output-contract', 'creative-latitude',
    ]);
    for (const a of out.promptAdditions) expect(sent).toContain(a.text);
  });

  it('omits the existing-draft addition when there is no draft', async () => {
    ai.runPromptThroughProvider.mockResolvedValue({ text: JSON.stringify({ title: 'T', notation: 'C - G' }), model: 'm' });
    const out = await generateRound({ brief: 'x' });
    expect(out.promptAdditions.map((a) => a.id)).not.toContain('existing-draft');
  });
});

describe('generateRound answer', () => {
  it('leaves out what the answer did not hold, so applying it cannot clear lyrics', async () => {
    ai.runPromptThroughProvider.mockResolvedValue({ text: JSON.stringify({ notes: 'Slow down', sections: null, layers: [] }), model: 'm' });
    const { song } = await generateRound({ title: 'x' });
    expect(song).toEqual({ notes: 'Slow down', layers: [] });
  });
});
