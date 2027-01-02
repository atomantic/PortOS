import { describe, expect, it } from 'vitest';
import { LYRICS_MAX } from '../../lib/trackLimits.js';
import { carryHandWork, correctSheetLine } from './trackLyricSheet.js';

const cues = (...texts) => texts.map((text, i) => ({ id: `c${i}`, text, startSec: i, endSec: i + 1 }));

describe('correctSheetLine', () => {
  it.each([
    ['only the edited copy of a repeated line', '[Chorus]\nstay, stay\n\n[Verse]\ngo now\n[Chorus]\nstay, stay', ['stay, stay', 'go now', 'stay, stay'], 2, 'stay, sway',
      '[Chorus]\nstay, stay\n\n[Verse]\ngo now\n[Chorus]\nstay, sway'],
    ['a duet line without its singer name', 'Alice: hold me\r\nBen: let go', ['hold me', 'let go'], 0, 'hold on', 'Alice: hold on\r\nBen: let go'],
    ['a line with a direction inside', 'I [whispered] love you so', ['I love you so'], 0, 'I loved you so', 'I [whispered] loved you so'],
    ['an added last word', 'oh\noh no', ['oh', 'oh no'], 1, 'oh no no', 'oh\noh no no'],
    ['an added first word', 'hold on', ['hold on'], 0, 'just hold on', 'just hold on'],
    ['a removed middle word', 'I really [shouted] love you', ['I really love you'], 0, 'I love you', 'I [shouted] love you'],
    ['a removed last word', 'hold on now\nbye', ['hold on now', 'bye'], 0, 'hold on', 'hold on\nbye'],
    ['punctuation alone', 'hello friend', ['hello friend'], 0, 'hello, friend', 'hello, friend'],
    ['an LRC line', '[00:01.00]nylon sky\n[00:03.00]bye', ['nylon sky', 'bye'], 0, 'neon sky', '[00:01.00]neon sky\n[00:03.00]bye'],
    ['a word that replaces text with $ signs', 'pay me', ['pay me'], 0, 'pay $& me', 'pay $& me'],
  ])('changes %s', (_name, sheet, texts, index, text, expected) => {
    expect(correctSheetLine(sheet, cues(...texts), index, text)).toBe(expected);
  });

  it('leaves a sheet that no longer holds the old line alone', () => {
    const sheet = 'hello friend\na rewritten line\nbye';
    expect(correctSheetLine(sheet, cues('hello friend', 'the old line', 'bye'), 1, 'the older line')).toBe(sheet);
  });

  it.each([
    [2, '[00:10.00]stay here\r\n[00:50.00]stay near\r\n[00:20.00]bye'],
    [0, '[00:10.00]stay near\r\n[00:50.00]stay here\r\n[00:20.00]bye'],
  ])('splits an LRC line that serves two times and changes only line %i', (index, expected) => {
    const sheet = '[00:10.00][00:50.00]stay here\r\n[00:20.00]bye';
    expect(correctSheetLine(sheet, cues('stay here', 'bye', 'stay here'), index, 'stay near')).toBe(expected);
  });

  it.each([['[Chorus]'], ['Alice: hello'], ['[00:02.00]hello']])('refuses %s as a sung line', (text) => {
    expect(() => correctSheetLine('hello\nbye', cues('hello', 'bye'), 0, text)).toThrow(expect.objectContaining({ status: 422 }));
  });

  it('refuses a correction past the lyrics limit instead of cutting the end off', () => {
    const sheet = `hello\n${'la '.repeat(LYRICS_MAX / 3 - 3)}`.padEnd(LYRICS_MAX, '\n');
    const lines = sheet.trim().split('\n').map((line) => line.trim());
    expect(() => correctSheetLine(sheet, cues(...lines), 0, 'hello there')).toThrow(expect.objectContaining({ code: 'LYRIC_LINE_NOT_WRITABLE' }));
  });
});

describe('carryHandWork', () => {
  const manual = (w, startSec) => ({ w, startSec, endSec: startSec + 0.5, conf: 'manual' });
  const sheet = (...texts) => texts.map((text, i) => ({ id: `new${i}`, text, startSec: null, endSec: null }));

  it('follows lines that moved and carries nothing a machine timed', () => {
    const stored = [{ id: 'a', text: 'one', startSec: 1, endSec: 2, words: [{ w: 'one', startSec: 1, endSec: 2, conf: 'matched' }] }, { id: 'b', text: 'two', startSec: 3, endSec: 4, startSet: true }];
    expect(carryHandWork(sheet('brand new', 'one', 'two'), stored)).toEqual([
      { id: 'new0', text: 'brand new', startSec: null, endSec: null },
      { id: 'a', text: 'one', startSec: null, endSec: null },
      { id: 'b', text: 'two', startSec: 3, endSec: null, startSet: true },
    ]);
  });

  it('carries hand-set words, and the line times when every word is set', () => {
    const words = [manual('two', 3), manual('steps', 4)];
    expect(carryHandWork(sheet('two steps'), [{ id: 'b', text: 'two steps', startSec: 3, endSec: 5, words }]))
      .toEqual([{ id: 'b', text: 'two steps', startSec: 3, endSec: 5, words }]);
    const mixed = [manual('two', 3), { ...manual('steps', 4), conf: 'matched' }];
    expect(carryHandWork(sheet('two steps'), [{ id: 'b', text: 'two steps', startSec: 3, endSec: 5, words: mixed }])[0])
      .toMatchObject({ startSec: null, words: mixed });
  });

  it('returns the sheet when nothing is stored', () => {
    const lines = sheet('one');
    expect(carryHandWork(lines, undefined)).toBe(lines);
  });
});
