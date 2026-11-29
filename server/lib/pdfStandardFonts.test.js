import { describe, it, expect } from 'vitest';
import { createHash } from 'node:crypto';
import { stableJson } from '../test/pdfStructure.js';

// Measures through @cantoo/pdf-lib, the library the owned writer replaces, so
// the snapshot below is that library's own output (#20675).
const { PDFDocument, StandardFonts } = await import('@cantoo/pdf-lib');
const doc = await PDFDocument.create();
const LIBRARY_FACES = {
  Helvetica: StandardFonts.Helvetica,
  'Helvetica-Bold': StandardFonts.HelveticaBold,
  'Times-Roman': StandardFonts.TimesRoman,
  'Times-Bold': StandardFonts.TimesRomanBold,
  Courier: StandardFonts.Courier,
  'Courier-Bold': StandardFonts.CourierBold,
};
const measurer = async (face) => {
  const font = await doc.embedFont(LIBRARY_FACES[face]);
  return (text, size) => font.widthOfTextAtSize(text, size);
};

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
  'a b­c',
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
    const recorded = {};
    for (const face of FACES) {
      const width = await measurer(face);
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
