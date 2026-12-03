import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { stableJson } from '../test/pdfStructure.js';

import { STANDARD_FONTS, createWinAnsiTextPreparation, encodeWinAnsi, prepareWinAnsiText, standardFont } from './pdfStandardFonts.js';

// The snapshot below was recorded from @cantoo/pdf-lib before this module
// replaced it (#20675); matching it proves line breaks and centering did not move.
const measurer = (face) => standardFont(face).widthOfTextAtSize;

const FACES = ['Helvetica', 'Helvetica-Bold', 'Times-Roman', 'Times-Bold', 'Courier', 'Courier-Bold'];
const SIZES = [8, 11, 24];
const SAMPLES = [
  '',
  ' ',
  'The quick brown fox jumps over the lazy dog.',
  'AV AW AY Av Aw Ay F, F. LT LV LW LY Ly P, P. T, T- T. T: T; Ta Tc Te To Tr Ts Tu Tw Ty',
  'V, V- V. V: V; Va Ve Vo Vu W, W. Wa We Wo Y, Y- Y. Y: Y; Ya Ye Yo Yu r, r. v, v. w, w. y, y.',
  '“Quoted” ‘single’ — em – en … • € ™ ‰ œ Œ š Ž ƒ ˆ ˜ ‹ › „ ‚ † ‡',
  'Ça été déjà vu: naïve façade, smörgåsbord, Ærøskøbing, ¿qué? ¡olé! ß µ ¶ § © ® ° ± ² ³ ¹ ¼ ½ ¾ × ÷ ÿ',
  'a\u00a0b\u00adc',
  // Unencodable code points measure as "?": controls, the undefined C1 slots,
  // astral and CJK characters, a combining accent and a lone surrogate.
  'tab\there\nnew\u0000line\u007f\u0081\u009d 😀 日本 → é \ud800',
];

// Every character WinAnsiEncoding encodes, except U+0178 (Ÿ): the library
// measured it with lowercase ydieresis, which the owned table corrects.
const WIN_ANSI_CHARS = [...new TextDecoder('windows-1252').decode(Uint8Array.from({ length: 224 }, (_, i) => i + 32))]
  .filter((ch) => {
    const cp = ch.codePointAt(0);
    return !(cp >= 0x7f && cp <= 0x9f) && cp !== 0x178;
  });

describe('standard-font text widths', () => {
  it('reproduces the recorded widths, kerning included, for all six faces', async () => {
    expect(STANDARD_FONTS).toEqual(FACES);
    const recorded = {};
    for (const face of FACES) {
      const width = measurer(face);
      const all = [];
      for (const a of WIN_ANSI_CHARS) {
        all.push(width(a, 1000));
        for (const b of WIN_ANSI_CHARS) all.push(width(a + b, 1000));
      }
      recorded[face] = {
        glyphsAndPairsSha256: createHash('sha256').update(all.join(',')).digest('hex'),
        // One line per sample: its widths at each of SIZES, exact to the last bit.
        samples: Object.fromEntries(SAMPLES.map((text) => [text, SIZES.map((size) => width(text, size)).join(' ')])),
      };
    }
    expect(WIN_ANSI_CHARS).toHaveLength(217);
    await expect(stableJson(recorded)).toMatchFileSnapshot('./__snapshots__/pdfStandardFonts.widths.json');
  });
});

describe('WinAnsi encoding', () => {
  it('maps Latin-1 to itself and the cp1252 extras to 0x80–0x9F', () => {
    expect([...encodeWinAnsi('Aé€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ\u00a0ÿ')]).toEqual([
      0x41, 0xe9, 0x80, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89, 0x8a, 0x8b, 0x8c, 0x8e,
      0x91, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98, 0x99, 0x9a, 0x9b, 0x9c, 0x9e, 0x9f, 0xa0, 0xff,
    ]);
  });

  it('turns each unencodable code point into one "?"', () => {
    expect(Buffer.from(encodeWinAnsi('a\tb\u0000\u007f\u0081\u009d😀日\ud800é')).toString('latin1')).toBe('a?b???????e?');
  });
});

describe('standard-font metrics', () => {
  it('measures U+0178 with the Ydieresis glyph that code 0x9F draws', () => {
    // The library's table pointed 0x9F at lowercase ydieresis (500 units) while
    // readers draw the capital, 667 units wide and kerned like Y.
    const helvetica = standardFont('Helvetica');
    expect(helvetica.widthOfTextAtSize('Ÿ', 1000)).toBe(667);
    expect(helvetica.widthOfTextAtSize('ŸA', 1000)).toBe(helvetica.widthOfTextAtSize('YA', 1000));
  });

  it('refuses faces outside the six it carries metrics for', () => {
    expect(() => standardFont('Times-Italic')).toThrow(/Unknown standard font "Times-Italic"/);
    expect(() => standardFont('toString')).toThrow(/Unknown standard font/);
  });
});

describe('prepareWinAnsiText', () => {
  it('leaves existing WinAnsi bytes intact', () => {
    const source = WIN_ANSI_CHARS.join('');
    const result = prepareWinAnsiText(source);
    expect(encodeWinAnsi(result.text)).toEqual(encodeWinAnsi(source));
    expect(result.substitutions.size).toBe(0);
  });

  it('normalizes accents, removes zero-width characters and counts deliberate approximations', () => {
    const result = prepareWinAnsiText("cafe\u0301 a\u200Bb\u200Cc\u200Dd\u2060e\uFEFFf →← ′″ ≤≥≠×");
    expect(result.text).toBe(`café abcdef -><- '" <=>=!=×`);
    expect([...result.substitutions]).toEqual([
      ['→', 1], ['←', 1], ['′', 1], ['″', 1], ['≤', 1], ['≥', 1], ['≠', 1],
    ]);
  });

  it('caps examples while counting every substitution across text blocks', () => {
    const { prepare, summarize } = createWinAnsiTextPreparation();
    expect(prepare('一二三四五六七八九十百')).toBe('???????????');
    expect(prepare('一百')).toBe('??');
    expect(summarize()).toEqual({
      total: 13,
      characters: [...'一二三四五六七八九十'].map((character) => ({ character, count: character === '一' ? 2 : 1 })),
    });
  });
});
