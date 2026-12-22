import { describe, expect, it } from 'vitest';
import { filmScript } from '../filmScript.js';
import { studyExcerpt, studyRequest } from './filmSceneStudy.js';
import { generateBodySchema } from '../../video/videoGenValidation.js';

const sample = { scene: 'A door opens.', note: 'Quietly', look: 'Morning', references: [
  { filename: 'door.png', role: 'Door' }, { filename: 'hall.png', role: 'Hall' },
] };

describe('Film studies', () => {
  it('keeps speaker order and omits internal takes and metadata', () => {
    const plan = filmScript('INT. HOUSE - DAY\n\n[[SHOT a 2s | Wide]]\n[[TAKE still.png | Door]]\nShe stops.\n\nEVE\nHello?\n\nShe goes in.');
    const scene = studyExcerpt(plan.scenes);
    expect(scene).toMatch(/She stops\.[\s\S]*EVE\nHello\?[\s\S]*She goes in/);
    expect(scene).not.toContain('still.png');
  });
  it.each([
    ['grok', false, 'Opening frame — Door', '<IMAGE_1> — Hall'],
    ['grok', true, '<IMAGE_1> — Door', '<IMAGE_2> — Hall'],
    ['runway', false, '@Image1 — Door', '@Image2 — Hall'],
  ])('binds %s references in request order with layout %s', (backend, layout, first, second) => {
    const body = generateBodySchema.parse(studyRequest({ ...sample, backend, layout }));
    expect(body.sourceImageFile).toBe('door.png');
    expect(body.referenceImageFiles).toEqual(['hall.png']);
    expect(body.prompt).toContain(first + '\n' + second);
    expect(body.prompt.endsWith(sample.scene)).toBe(true);
    expect(body.grokOpening).toBe(layout ? 'layout' : undefined);
    expect(body.grokDuration ?? body.runwayDuration).toBe(backend === 'grok' ? 15 : 30);
    expect(body.filmShot).toBeUndefined();
  });
  it.each(['grok', 'runway'])('keeps speech audible and script cues off screen in %s studies', backend => {
    const scene = '0s — She looks up.\n\nSECRETARY\nRoom twelve.\n\n2s — A brass number on the classroom door.';
    const { prompt } = studyRequest({ ...sample, backend, scene, coverage: 'timed' });
    expect(prompt).toContain('Dialogue and narration are audio only.');
    expect(prompt).toContain('free of subtitles, captions, titles and text overlays');
    expect(prompt).toContain('Never display script cues or invent signs or props');
    expect(prompt.endsWith(scene)).toBe(true);
  });
  it.each(['story', 'timed', 'angles'])('stages a clear passage for %s coverage without adding doors to unrelated scenes', coverage => {
    const base = { ...sample, coverage, references: [], scene: 'He walks up the steps.' };
    const { prompt } = studyRequest(base);
    expect(prompt).toContain('physically clear route');
    expect(prompt).not.toContain('jambs');
    for (const extra of [{ scene: 'He crosses the threshold.' }, { note: 'Follow him through the double doors.' }, { references: sample.references }]) {
      expect(studyRequest({ ...base, ...extra }).prompt).toContain('Pass between the jambs, clear of any center post.');
    }
  });
  it('requires real references to use the flexible Grok opening', () => {
    const body = studyRequest({ ...sample, layout: true });
    expect(generateBodySchema.safeParse({ ...body, referenceImageFiles: undefined }).success).toBe(false);
    expect(() => studyRequest({ ...sample, layout: true, references: Array(8).fill(sample.references[0]) })).toThrow(/seven/);
    expect(() => studyRequest({ ...sample, scene: 'a'.repeat(15000) })).toThrow(/15,000/);
  });
});
