import { describe, it, expect } from 'vitest';
import { previewMusicCodePrompt } from './musicCode.js';

describe('musicCode Strudel prompt', () => {
  it('lists the five local palette names alongside synths while still forbidding samples() and URLs', () => {
    const { sentPrompt } = previewMusicCodePrompt({
      language: 'strudel',
      description: 'energetic electro groove',
    });

    for (const sound of ['"bd"', '"sd"', '"hh"', '"oh"', '"pluck"', '"sbd"', '"sawtooth"', '"white"']) {
      expect(sentPrompt).toContain(sound);
    }
    expect(sentPrompt).toContain('s("piano")');
    expect(sentPrompt).toContain('samples(...)');
    expect(sentPrompt).toMatch(/URLs.*fail/i);
    expect(sentPrompt).toContain('Never load or fetch anything');
  });

  it('leaves Tone.js and SuperCollider prompts unaffected by the Strudel palette', () => {
    const tone = previewMusicCodePrompt({ language: 'tonejs', description: 'ambient pad' }).sentPrompt;
    const sc = previewMusicCodePrompt({ language: 'supercollider', description: 'ambient pad' }).sentPrompt;
    expect(tone).not.toContain('portos-palette');
    expect(sc).not.toContain('portos-palette');
  });
});
