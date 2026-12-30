import { describe, expect, it } from 'vitest';
import { CAPTION_CUE_MAX_CHARS, CAPTION_MAX_CUES, parseCaptionFile, usableCaptionCues } from './captionCues.js';

const srt = (text) => parseCaptionFile(text, 'talk.srt');
const vtt = (text) => parseCaptionFile(text, 'talk.VTT');
const one = (text) => `1\n00:00:01,000 --> 00:00:02,500\n${text}\n`;

describe('parseCaptionFile', () => {
  it('reads SRT with a BOM, CRLF, comma or dot decimals and markup, in time order', () => {
    const file = '\uFEFF2\r\n00:01:00.500 --> 00:01:02,000 X1:10 Y1:20\r\n{\\an8}<i>second</i>\r\n\r\n\r\n1\r\n01:00:00,000 --> 01:00:01,000\r\nlast\r\n\r\n3\r\n00:00:01,000 --> 00:00:02,500\r\n<font color="red">first</font>\r\nline &amp; more\r\n';
    expect(srt(file).cues).toEqual([
      { start: 1, end: 2.5, text: 'first line & more' },
      { start: 60.5, end: 62, text: 'second' },
      { start: 3600, end: 3601, text: 'last' },
    ]);
  });

  it('reads VTT with optional hours, cue settings and skips NOTE, STYLE and REGION blocks', () => {
    const file = [
      'WEBVTT - talk\nKind: captions', 'NOTE\nnot spoken', 'STYLE\n::cue { color: red }', 'REGION\nid:a',
      'intro\n00:01.000 --> 00:02.000 align:start position:0%\n<v Ana><00:00:01.200>hello</v>',
      '01:00:03.000 --> 01:00:04.000\nagain', '00:05.000 --> 00:06.000',
    ].join('\n\n');
    expect(vtt(file).cues).toEqual([{ start: 1, end: 2, text: 'hello' }, { start: 3603, end: 3604, text: 'again' }]);
  });

  it('returns markup and script as plain text without tags', () => {
    expect(srt(one('<script>alert(1)</script> <img src=x onerror=alert(2)> safe')).cues[0].text).toBe('alert(1) safe');
  });

  it.each([
    ['talk.txt', one('a'), /Choose a \.srt or \.vtt/],
    ['talk.srt', ' \n\n', /empty/],
    ['talk.srt', 'a\u0000b', /not UTF-8/],
    ['talk.srt', one('caf\uFFFD'), /not UTF-8/],
    ['talk.srt', 'just some prose', /Line 1: expected a cue/],
    ['talk.srt', '1\n00:00:01 --> 00:00:02\na', /Line 2: this time is not valid.*00:00:01,000/],
    ['talk.srt', '1\n00:99:01,000 --> 00:99:02,000\na', /not valid/],
    ['talk.srt', '1\n00:00:01,000 --> 00:00:02,000 junk\na', /not valid/],
    ['talk.srt', '1\n00:00:05,000 --> 00:00:02,000\na', /end after it starts/],
    ['talk.srt', '1\n00:00:02,000 --> 00:00:02,000\na', /end after it starts/],
    ['talk.srt', `${one('a')}2\n00:00:03,000 --> 00:00:04,000\nb`, /blank line before the next cue/],
    ['talk.srt', `${one('a')}\nstray text`, /Line 5: expected a cue/],
    ['talk.srt', one('<i></i>'), /no caption text/],
    ['talk.srt', one('a'.repeat(CAPTION_CUE_MAX_CHARS + 1)), /more than 5000 characters/],
    ['talk.vtt', one('a'), /start with the line WEBVTT/],
    ['talk.vtt', 'WEBVTT\n00:01.000 --> 00:02.000\na', /blank line between the WEBVTT header/],
  ])('refuses %s content %#', (name, contents, message) => {
    expect(parseCaptionFile(contents, name)).toEqual({ error: expect.stringMatching(message) });
  });

  it('refuses more cues than the limit', () => {
    expect(srt(`${one('a')}\n`.repeat(CAPTION_MAX_CUES + 1)).error).toMatch(/more than 20000 cues/);
  });
});

describe('usableCaptionCues', () => {
  it('keeps valid cues in time order as plain text and counts the rest', () => {
    expect(usableCaptionCues([
      { start: 4, end: 5, text: '<b>later</b>' },
      { start: 0, end: 1, text: 'first' },
      { start: 2, end: 2, text: 'no length' },
      { start: -1, end: 1, text: 'negative' },
      { start: 1, end: Number.NaN, text: 'untimed' },
      { start: 1, end: 2, text: '  ' },
      null,
    ])).toEqual({ cues: [{ start: 0, end: 1, text: 'first' }, { start: 4, end: 5, text: 'later' }], skipped: 5 });
    expect(usableCaptionCues(undefined)).toEqual({ cues: [], skipped: 0 });
  });
});
