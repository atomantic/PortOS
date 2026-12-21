import { describe, expect, it } from 'vitest';
import { filmScript } from './filmScript.js';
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

  it('includes a silent character named in the action once, matched by alias, after the speakers', () => {
    const mara = { id: 'c2', name: 'Mara Voss', aliases: ['MARA'], physicalDescription: 'short, red scarf', referenceSheetImageRef: 'mara-sheet.png' };
    const silent = { heading: 'EXT. PLATFORM', action: 'MARA crosses the platform. Mara pauses.', blocks: [] };
    const out = composeShotPrompt({ ...base, shot: silent, characters: [mara], places: [] });
    expect(out.prompt).toContain('Mara Voss: short, red scarf');
    expect(out.chips.filter((chip) => chip.id === 'char:c2')).toHaveLength(1);
    expect(out.referenceFiles).toEqual(['mara-sheet.png']);
    const both = composeShotPrompt({ ...base, shot: { ...shot, action: 'Aria and Mara talk.' }, characters: [mara, aria] });
    expect(both.chips.filter((chip) => chip.id.startsWith('char:')).map((chip) => chip.id)).toEqual(['char:c1', 'char:c2']);
  });

  it('leaves a shot that names nobody unchanged', () => {
    const quiet = { heading: 'INT. KITCHEN - NIGHT', action: 'A pot boils.', blocks: [] };
    const out = composeShotPrompt({ ...base, shot: quiet });
    expect(out.chips.some((chip) => chip.id.startsWith('char:'))).toBe(false);
    expect(out.referenceFiles).toEqual([]);
  });

  it('leaves a dropped chip out of the prompt and the references', () => {
    const { prompt, chips, referenceFiles } = composeShotPrompt({ ...base, dropped: ['char:c1', 'scene-style'] });
    expect(prompt).not.toContain('Aria Reyes');
    expect(prompt).not.toContain('Film noir');
    expect(referenceFiles).toEqual([]);
    expect(chips.find((chip) => chip.id === 'char:c1').dropped).toBe(true);
  });
});

describe('director notes stay out of the prompt (#24996)', () => {
  it('composes a prompt without a [[note]] line or inline note', () => {
    const [parsed] = filmScript('INT. KITCHEN - NIGHT\n[[SHOT a 4s | Wide]]\nAria stirs a pot [[redo the hands]].\n[[redo, the hands look wrong]]').scenes;
    const { prompt } = composeShotPrompt({ ...base, shot: parsed, text: scriptShotPrompt(parsed) });
    expect(prompt).toContain('Aria stirs a pot.');
    expect(prompt).not.toMatch(/redo|hands/);
  });
});
