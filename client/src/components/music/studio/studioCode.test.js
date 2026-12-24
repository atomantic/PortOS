// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { findStudioSections, studioColor, studioLineSections, studioSectionColors, studioTextColor, tokenizeStudioCode } from './studioCode';
import { blend, contrastRatio, hslToRgb, parseTriple } from '../../../lib/chipContrast.js';
import { THEMES } from '../../../themes/portosThemes.js';

const SONG = `// drums first
const kick = sound("kick*4").gain(0.8);

const bass = note("c2 e2")
  .sound("sawtooth") /* a
  const fake = 1
  */ .lpf(400);
const text = \`
const inside = 2
\`;
export default song({ bpm: 120 }, { kick, bass });
`;

const types = (line) => line.map((token) => `${token.type}:${token.text}`);

it('reads on every theme when a track name or its notes take the lane color', () => {
  for (const [id, { colors }] of Object.entries(THEMES)) {
    for (let index = 0; index < 24; index += 1) {
      const [, h, s, l, share] = studioTextColor(studioColor(index)).match(/hsl\((\d+) (\d+)% (\d+)%\) (\d+)%, rgb\(var\(--port-text\)\)/).map(Number);
      const lane = hslToRgb({ h, s: s / 100, l: l / 100 });
      const line = blend(lane, parseTriple(colors['--port-bg']), 0.12); // The wash behind a track's lines.
      const text = blend(lane, parseTriple(colors['--port-text']), share / 100);
      expect(contrastRatio(text, line), `${id}, track ${index + 1}`).toBeGreaterThanOrEqual(4.5);
    }
  }
});

describe('tokenizeStudioCode', () => {
  it('splits code into comments, strings, numbers, keywords, calls, methods and names per line', () => {
    const { lines } = tokenizeStudioCode('const kick = sound("kick*4").gain(0.8); // four');
    expect(types(lines[0])).toEqual([
      'keyword:const', 'text: ', 'name:kick', 'text: = ', 'call:sound', 'text:(', 'string:"kick*4"',
      'text:).', 'method:gain', 'text:(', 'number:0.8', 'text:); ', 'comment:// four',
    ]);
  });

  it('keeps one entry per source line through block comments, template strings and unclosed quotes', () => {
    const { lines, codeStart } = tokenizeStudioCode(SONG);
    expect(lines).toHaveLength(SONG.split('\n').length);
    expect(codeStart.map(Boolean)).toEqual([true, true, true, true, true, false, false, true, false, false, true, true]);
    expect(tokenizeStudioCode('a = "open\nb = 2').lines[1].map((token) => token.type)).toContain('number');
    expect(tokenizeStudioCode('').lines).toEqual([[]]);
  });

  it('reads SuperCollider names without swallowing the sigils', () => {
    const { lines } = tokenizeStudioCode('~bass = SynthDef(\\bass, { arg freq; });');
    expect(types(lines[0]).slice(0, 4)).toEqual(['name:~bass', 'text: = ', 'call:SynthDef', 'text:(']);
    expect(types(lines[0])).toContain('name:\\bass');
  });
});

describe('findStudioSections', () => {
  it('finds top-level declarations, ignores look-alikes inside comments and strings, and ends at the export', () => {
    const sections = findStudioSections(SONG);
    expect(sections.map(({ name, startLine, endLine }) => [name, startLine, endLine])).toEqual([
      ['kick', 1, 1],
      ['bass', 3, 6],
      ['text', 7, 9],
    ]);
  });

  it('gives a section the color of the lane with its name, and leaves declarations that are not lanes uncolored', () => {
    const sections = findStudioSections(SONG, ['bass', 'kick']);
    const colors = studioSectionColors(sections);
    expect(colors.get('bass')).toBe(studioColor(0));
    expect(colors.get('kick')).toBe(studioColor(1));
    expect(colors.has('text')).toBe(false);
    expect(sections.map((section) => section.lane)).toEqual([1, 0]);
    const byLine = studioLineSections(sections, SONG.split('\n').length);
    expect(byLine.map((section) => section?.name ?? null)).toEqual([
      null, 'kick', null, 'bass', 'bass', 'bass', 'bass', null, null, null, null, null,
    ]);
  });

  it('colors every section in source order while no lanes are known', () => {
    const sections = findStudioSections(SONG);
    expect(sections.map((section) => section.color)).toEqual([studioColor(0), studioColor(1), studioColor(2)]);
    expect(sections.every((section) => section.lane === -1)).toBe(true);
  });

  it('reads SuperCollider definitions and pattern labels as sections', () => {
    const code = 'SynthDef(\\pad, {\n  Out.ar(0, SinOsc.ar);\n}).add;\n~lead = Pbind();\ndrums: s("bd sd")\n';
    expect(findStudioSections(code).map((section) => section.name)).toEqual(['pad', 'lead', 'drums']);
    expect(findStudioSections('')).toEqual([]);
  });
});
