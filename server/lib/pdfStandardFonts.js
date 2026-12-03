/**
 * WinAnsi text encoding and Adobe AFM widths plus kerning for the six standard PDF faces the exports draw with (Helvetica, Times, Courier; regular, bold).
 *
 * These faces are named, never embedded: every conforming PDF reader supplies
 * them, so a font is a short dictionary naming the face and
 * `/WinAnsiEncoding`, and text is shown as single-byte WinAnsi codes. Advance
 * widths and kerning pairs come from Adobe's Core14 AFM files, vendored in
 * `pdfStandardFontMetrics.json` together with Adobe's notice and a note of
 * what PortOS changed.
 *
 * Measuring reproduces @cantoo/pdf-lib, which these exports used until #20675,
 * so print layout did not move: each glyph's advance plus its kerning toward
 * the next glyph, summed in 1/1000 em, then multiplied by `size / 1000`.
 * A code point WinAnsi cannot encode (C0 controls, DEL, the five unassigned
 * C1 slots, anything beyond Latin-1 and the cp1252 extras) is measured and
 * drawn as "?", as before. One deliberate difference: U+0178 (Ÿ) measures as
 * the Ydieresis glyph that code 0x9F draws, where the library's table used
 * lowercase ydieresis.
 */

import { readFileSync } from 'node:fs';

export const STANDARD_FONTS = Object.freeze(['Helvetica', 'Helvetica-Bold', 'Times-Roman', 'Times-Bold', 'Courier', 'Courier-Bold']);

// Glyph name of each WinAnsi code 0x20–0xFF in order ('-' = unassigned).
const WIN_ANSI_GLYPHS = [
  'space exclam quotedbl numbersign dollar percent ampersand quotesingle parenleft parenright asterisk plus comma hyphen period slash',
  'zero one two three four five six seven eight nine colon semicolon less equal greater question',
  'at A B C D E F G H I J K L M N O P Q R S T U V W X Y Z bracketleft backslash bracketright asciicircum underscore',
  'grave a b c d e f g h i j k l m n o p q r s t u v w x y z braceleft bar braceright asciitilde -',
  'Euro - quotesinglbase florin quotedblbase ellipsis dagger daggerdbl circumflex perthousand Scaron guilsinglleft OE - Zcaron -',
  '- quoteleft quoteright quotedblleft quotedblright bullet endash emdash tilde trademark scaron guilsinglright oe - zcaron Ydieresis',
  'space exclamdown cent sterling currency yen brokenbar section dieresis copyright ordfeminine guillemotleft logicalnot hyphen registered macron',
  'degree plusminus twosuperior threesuperior acute mu paragraph periodcentered cedilla onesuperior ordmasculine guillemotright onequarter onehalf threequarters questiondown',
  'Agrave Aacute Acircumflex Atilde Adieresis Aring AE Ccedilla Egrave Eacute Ecircumflex Edieresis Igrave Iacute Icircumflex Idieresis',
  'Eth Ntilde Ograve Oacute Ocircumflex Otilde Odieresis multiply Oslash Ugrave Uacute Ucircumflex Udieresis Yacute Thorn germandbls',
  'agrave aacute acircumflex atilde adieresis aring ae ccedilla egrave eacute ecircumflex edieresis igrave iacute icircumflex idieresis',
  'eth ntilde ograve oacute ocircumflex otilde odieresis divide oslash ugrave uacute ucircumflex udieresis yacute thorn ydieresis',
].join(' ').split(' ');

// cp1252's assignments for codes 0x80–0x9F (0 = unassigned); every other code is its own code point.
const CP1252_HIGH = [
  0x20ac, 0, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0, 0x017d, 0,
  0, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0, 0x017e, 0x0178,
];

const QUESTION_MARK = 0x3f;
const CODE_FOR_CODE_POINT = new Map();
WIN_ANSI_GLYPHS.forEach((glyph, i) => {
  const code = i + 0x20;
  if (glyph !== '-') CODE_FOR_CODE_POINT.set(code >= 0x80 && code < 0xa0 ? CP1252_HIGH[code - 0x80] : code, code);
});

const winAnsiCode = (ch) => CODE_FOR_CODE_POINT.get(ch.codePointAt(0)) ?? QUESTION_MARK;

/** WinAnsi codes for `text`, one per code point; anything WinAnsi cannot encode becomes "?". */
export function encodeWinAnsi(text) {
  const codes = [];
  for (const ch of String(text)) codes.push(winAnsiCode(ch));
  return Uint8Array.from(codes);
}

const WIN_ANSI_SUBSTITUTES = new Map(Object.entries({
  '‑': '-', '‒': '-', '−': '-',
  '→': '->', '←': '<-', '↔': '<->', '⇒': '=>', '⇐': '<=', '⇔': '<=>',
  '′': "'", '″': '"', '‴': "'''", '‵': "'", '‶': '"',
  '≤': '<=', '≥': '>=', '≠': '!=', '₂': '2',
  'Ł': 'L', 'ł': 'l', 'Đ': 'D', 'đ': 'd', 'Ħ': 'H', 'ħ': 'h',
  'ı': 'i', 'Ŋ': 'N', 'ŋ': 'n', 'Ŧ': 'T', 'ŧ': 't', 'Ə': 'E', 'ə': 'e',
}));
const TYPOGRAPHIC_SPACE = /[\u2000-\u200A\u202F\u205F]/u;
const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]|\p{Variation_Selector}/u;
// Keep the controls pdfWriter handles as layout, including for direct draws.
const TEXT_LAYOUT_CONTROL = /[\b\t\n\v\f\r\u0085\u2028\u2029]/u;
const isEncodable = (ch) => CODE_FOR_CODE_POINT.has(ch.codePointAt(0));

function substituteWinAnsi(ch) {
  if (TYPOGRAPHIC_SPACE.test(ch)) return ' ';
  const mapped = WIN_ANSI_SUBSTITUTES.get(ch);
  if (mapped) return mapped;
  if (/^\p{L}$/u.test(ch)) {
    const base = ch.normalize('NFD').replace(/\p{M}/gu, '');
    if (/^\p{L}$/u.test(base) && isEncodable(base)) return base;
  }
  return '?';
}

/** Prepare rendered PDF text and count each changed code point after NFC normalization. */
export function prepareWinAnsiText(text) {
  let prepared = '';
  const substitutions = new Map();
  for (const ch of String(text).normalize('NFC')) {
    if (ZERO_WIDTH.test(ch)) continue;
    if (isEncodable(ch) || TEXT_LAYOUT_CONTROL.test(ch)) {
      prepared += ch;
      continue;
    }
    prepared += substituteWinAnsi(ch);
    substitutions.set(ch, (substitutions.get(ch) ?? 0) + 1);
  }
  return { text: prepared, substitutions };
}

/** Collect substitutions for one export, with a bounded set of examples for the download. */
export function createWinAnsiTextPreparation() {
  let total = 0;
  const examples = new Map();
  return {
    prepare(raw) {
      const { text, substitutions } = prepareWinAnsiText(raw);
      for (const [character, count] of substitutions) {
        total += count;
        if (examples.size < 10 || examples.has(character)) {
          examples.set(character, (examples.get(character) ?? 0) + count);
        }
      }
      return text;
    },
    summarize() {
      return { total, characters: Array.from(examples, ([character, count]) => ({ character, count })) };
    },
  };
}

let vendoredMetrics = null;
const fontCache = new Map();

function buildFont(name) {
  // Read, not `import … with { type: 'json' }` — the repo avoids JSON import
  // attributes (see promptSystemStages.js). Parsed once, on first measure.
  vendoredMetrics ??= JSON.parse(readFileSync(new URL('./pdfStandardFontMetrics.json', import.meta.url), 'utf8'));
  const { widths, kerning } = vendoredMetrics.fonts[name];
  const advance = new Uint16Array(256);
  const codesOfGlyph = new Map(); // space and hyphen each sit at two codes
  WIN_ANSI_GLYPHS.forEach((glyph, i) => {
    if (glyph === '-') return;
    advance[i + 0x20] = widths[glyph];
    codesOfGlyph.set(glyph, [...(codesOfGlyph.get(glyph) ?? []), i + 0x20]);
  });
  const kern = new Map();
  for (const [left, rights] of Object.entries(kerning)) {
    for (const [right, amount] of Object.entries(rights)) {
      for (const a of codesOfGlyph.get(left)) for (const b of codesOfGlyph.get(right)) kern.set((a << 8) | b, amount);
    }
  }
  const widthOfTextAtSize = (text, size) => {
    let units = 0;
    let previous = -1;
    for (const ch of String(text)) {
      const code = winAnsiCode(ch);
      if (previous >= 0) units += kern.get((previous << 8) | code) ?? 0;
      units += advance[code];
      previous = code;
    }
    return units * (size / 1000);
  };
  return Object.freeze({ name, widthOfTextAtSize });
}

/** `{ name, widthOfTextAtSize(text, size) }` for one of STANDARD_FONTS; throws for any other name. */
export function standardFont(name) {
  if (!STANDARD_FONTS.includes(name)) {
    throw new Error(`Unknown standard font "${name}" — expected one of ${STANDARD_FONTS.join(', ')}`);
  }
  if (!fontCache.has(name)) fontCache.set(name, buildFont(name));
  return fontCache.get(name);
}
