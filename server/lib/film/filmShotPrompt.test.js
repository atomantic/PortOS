import { describe, expect, it } from 'vitest';
import { composeShotPrompt, scriptShotPrompt, shotSpeakers } from './filmShotPrompt.js';

const shot = {
  heading: 'INT. KITCHEN - NIGHT', direction: 'Wide on the stove', action: 'Aria stirs a pot.',
  blocks: [{ name: 'ARIA (V.O.)', text: 'Hello.' }, { text: 'Steam rises.' }],
};
const aria = { id: 'c1', name: 'Aria Reyes', aliases: ['Aria'], physicalDescription: 'tall, grey coat', referenceSheetImageRef: 'aria-sheet.png' };
const kitchen = { id: 'p1', name: 'Kitchen', slugline: 'INT. KITCHEN - NIGHT', description: 'a narrow galley' };
const base = { title: 'Nora', shot, text: 'A pot on the stove', worldStyle: 'Film noir', characters: [aria], places: [kitchen] };

describe('film shot prompt', () => {
  it('starts from the script wording and strips speaker notes', () => {
    expect(scriptShotPrompt(shot)).toBe('INT. KITCHEN - NIGHT\nWide on the stove\nAria stirs a pot.');
    expect(shotSpeakers(shot)).toEqual(['ARIA']);
  });

  it('composes style, place and cast around the director text with reference sheets', () => {
    const { prompt, additions, chips, referenceFiles, references } = composeShotPrompt(base);
    expect(prompt).toContain('Film noir.');
    expect(prompt).toContain('a narrow galley');
    expect(prompt).toContain('Aria Reyes: tall, grey coat');
    expect(prompt.endsWith('A pot on the stove')).toBe(true);
    expect(chips.map((chip) => chip.id)).toEqual(expect.arrayContaining(['scene-style', 'scene-setting', 'char:c1']));
    expect(referenceFiles).toEqual(['aria-sheet.png']);
    expect(references).toEqual([{ name: 'Aria Reyes', filename: 'aria-sheet.png' }]);
    // The additions are the labelled parts of the prompt itself, as the batch sends them.
    expect(additions.map((addition) => addition.id)).toEqual(expect.arrayContaining(['scene-style', 'scene-featuring']));
  });

  it('leaves a dropped chip out of the prompt and the references', () => {
    const { prompt, chips, referenceFiles } = composeShotPrompt({ ...base, dropped: ['char:c1', 'scene-style'] });
    expect(prompt).not.toContain('Aria Reyes');
    expect(prompt).not.toContain('Film noir');
    expect(referenceFiles).toEqual([]);
    expect(chips.find((chip) => chip.id === 'char:c1').dropped).toBe(true);
  });
});
