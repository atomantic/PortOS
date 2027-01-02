import { describe, it, expect } from 'vitest';
import { formatLrc, formatSrt, formatVtt, normalizeLyricCues, parseLyricCues } from './timedText.js';

// The lyric importer is a parser with a real input matrix (LRC, SRT, WebVTT,
// plain text) — each case pins a format rule the route test cannot see.
describe('parseLyricCues', () => {
  it('parses LRC: metadata skipped, repeated stamps expanded, gap markers end a line, offset applied', () => {
    const lrc = [
      '[ar:Example Artist]',
      '[ti:Example Song]',
      '[offset:+500]',
      '[00:01.50]First line',
      '[00:04.00][00:20.00]Chorus hook',
      '[00:06.25]',
      '[00:08.000]Word <00:08.50>timed <00:09.00>line',
    ].join('\n');
    const { format, cues } = parseLyricCues(lrc);
    expect(format).toBe('lrc');
    // +500ms offset shows lyrics half a second sooner.
    expect(cues).toEqual([
      { text: 'First line', startSec: 1, endSec: 3.5 },
      { text: 'Chorus hook', startSec: 3.5, endSec: 5.75 },
      { text: 'Word timed line', startSec: 7.5, endSec: 19.5 },
      { text: 'Chorus hook', startSec: 19.5, endSec: null },
    ]);
  });

  it('parses SRT blocks, joining multi-line text and stripping markup', () => {
    const srt = '1\r\n00:00:01,000 --> 00:00:03,500\r\n<i>Hello</i>\r\nthere\r\n\r\n2\r\n00:01:02,250 --> 00:01:04,000\r\n{\\an8}Second\r\n';
    expect(parseLyricCues(srt)).toEqual({
      format: 'srt',
      cues: [
        { text: 'Hello there', startSec: 1, endSec: 3.5 },
        { text: 'Second', startSec: 62.25, endSec: 64 },
      ],
      markers: [],
    });
  });

  it('parses WebVTT short timings and speaker tags', () => {
    const vtt = 'WEBVTT\n\n00:05.000 --> 00:07.500\n<v Singer>Line one\n\n00:08.000 --> 00:09.000\nLine two';
    expect(parseLyricCues(vtt).cues).toEqual([
      { text: 'Line one', startSec: 5, endSec: 7.5 },
      { text: 'Line two', startSec: 8, endSec: 9 },
    ]);
  });

  it('imports plain lyrics as untimed lines, keeping section headers as markers', () => {
    expect(parseLyricCues('[Verse 1]\nWalking home\n\n  under neon  \n[Chorus]\n')).toEqual({
      format: 'text',
      cues: [
        { text: 'Walking home', startSec: null, endSec: null },
        { text: 'under neon', startSec: null, endSec: null },
      ],
      markers: [
        { type: 'section', label: 'Verse 1', kind: 'verse', line: 0 },
        { type: 'section', label: 'Chorus', kind: 'chorus', line: 2 },
      ],
    });
  });

  // The lyric-sheet vocabulary is a real input matrix: each row pins how one
  // header or stage-direction shape becomes structure rather than sung text.
  it('reads section headers and stage directions off a lyric sheet', () => {
    const sheet = [
      '[Intro]',
      '(Spoken, close)',
      'Hello there',
      '[Pre-Chorus]',
      'Up we go [Shouts]',
      '(oh-oh)',
      '[Stop — silence]',
      '[Bridge — stripped groove]',
      '[Whispered spoken]',
      'Quiet now',
      '[Stop-time]',
      '[Final Chorus — full return]',
      '*Handclaps*',
      'Big finish',
      '[Outro — drums cut, spoken]',
    ].join('\n');
    const { cues, markers } = parseLyricCues(sheet);
    expect(cues.map((cue) => cue.text)).toEqual(['Hello there', 'Up we go', '(oh-oh)', 'Quiet now', 'Big finish']);
    expect(markers).toEqual([
      { type: 'section', label: 'Intro', kind: 'intro', line: 0 },
      { type: 'direction', label: 'Spoken, close', kind: 'spoken', line: 0 },
      { type: 'section', label: 'Pre-Chorus', kind: 'pre-chorus', line: 1 },
      { type: 'direction', label: 'Shouts', kind: 'shouted', line: 1 },
      { type: 'direction', label: 'Stop — silence', kind: 'silence', line: 3 },
      { type: 'section', label: 'Bridge', kind: 'bridge', line: 3 },
      { type: 'direction', label: 'stripped groove', kind: 'rhythm', line: 3 },
      { type: 'direction', label: 'Whispered spoken', kind: 'whispered', line: 3 },
      { type: 'direction', label: 'Stop-time', kind: 'hits', line: 4 },
      { type: 'section', label: 'Final Chorus', kind: 'chorus', line: 4 },
      { type: 'direction', label: 'full return', kind: 'note', line: 4 },
      { type: 'direction', label: 'Handclaps', kind: 'rhythm', line: 4 },
      { type: 'section', label: 'Outro', kind: 'outro', line: 5 },
      { type: 'direction', label: 'drums cut, spoken', kind: 'spoken', line: 5 },
    ]);
  });

  it('reads timed section tags as a plain sheet, not as LRC', () => {
    const { format, cues, markers } = parseLyricCues(
      '[0:00 — Intro | spoken]\n\nFirst line.\n\n[0:08 — Chorus | big drop]\n\nSecond line!\n[1:02 - Bridge]\n[1:30 Bridge]\nThird line',
    );
    expect(format).toBe('text');
    expect(cues.map((c) => c.text)).toEqual(['First line.', 'Second line!', 'Third line']);
    expect(markers).toEqual([
      { type: 'section', label: 'Intro', kind: 'intro', line: 0 },
      { type: 'direction', label: 'spoken', kind: 'spoken', line: 0 },
      { type: 'section', label: 'Chorus', kind: 'chorus', line: 1 },
      { type: 'direction', label: 'big drop', kind: 'note', line: 1 },
      { type: 'section', label: 'Bridge', kind: 'bridge', line: 2 },
      { type: 'section', label: 'Bridge', kind: 'bridge', line: 2 },
    ]);
  });

  it('counts a complete stamp as LRC, with hours, even beside a timed tag', () => {
    expect(parseLyricCues('[00:12.50]').format).toBe('lrc');
    const { format, cues } = parseLyricCues('[0:09 — Chorus]\n[1:02:03.500]Late line\n[01:02:50]Early line');
    expect(format).toBe('lrc');
    expect(cues.map((c) => [c.text, c.startSec])).toEqual([['Early line', 62.5], ['Late line', 3723.5]]);
  });

  it('honors an explicit format over detection', () => {
    expect(parseLyricCues('[00:01.00]stamped', 'text').cues).toEqual([
      { text: '[00:01.00]stamped', startSec: null, endSec: null },
    ]);
  });
});

describe('lyric cue voice', () => {
  it('imports `A - hello` as a voiced cue and keeps the voice through normalization', () => {
    const { cues } = parseLyricCues('A - hello', 'text');
    expect(normalizeLyricCues(cues)).toEqual([expect.objectContaining({ text: 'hello', voice: 'A' })]);
  });
});

describe('timed lyric serializers (#23603)', () => {
  const cues = [
    { text: 'First line', startSec: 1.25, endSec: 3.5 },
    { text: 'Second line', startSec: 4, endSec: 6.75 },
    { text: 'Third line', startSec: 6.75, endSec: 9 },
  ];
  const strip = (list) => list.map(({ text, startSec, endSec }) => ({ text, startSec, endSec }));

  it('round-trips LRC, SRT and VTT through parseLyricCues', () => {
    expect(strip(parseLyricCues(formatLrc(cues)).cues)).toEqual(cues);
    expect(strip(parseLyricCues(formatSrt(cues)).cues)).toEqual(cues);
    expect(strip(parseLyricCues(formatVtt(cues)).cues)).toEqual(cues);
  });

  it('puts the right header and separators in each format', () => {
    expect(formatLrc(cues).split('\n')[0]).toBe('[00:01.25]First line');
    expect(formatSrt(cues)).toContain('1\n00:00:01,250 --> 00:00:03,500\nFirst line');
    expect(formatVtt(cues).startsWith('WEBVTT\n\n00:00:01.250 --> 00:00:03.500\nFirst line')).toBe(true);
  });

  it('writes the same SRT bytes for hours and rounding (#28663)', () => {
    const long = 'a long lyric line that is never split into parts however long a subtitle of it gets to be here';
    expect(formatSrt([{ text: long, startSec: 59.9996, endSec: 62 }, { text: 'last', startSec: 3661.0005, endSec: 3663.25 }]))
      .toBe(`1\n00:01:00,000 --> 00:01:02,000\n${long}\n\n2\n01:01:01,001 --> 01:01:03,250\nlast\n`);
  });

  it('returns an empty document for no timed cues', () => {
    const untimed = [{ text: 'No time', startSec: null, endSec: null }];
    expect(formatLrc([])).toBe('');
    expect(formatSrt(untimed)).toBe('');
    expect(formatVtt(undefined)).toBe('WEBVTT\n');
  });

  it('cuts an overlapping line at the next start and fills a missing end', () => {
    const messy = [
      { text: 'B', startSec: 5, endSec: null },
      { text: 'A', startSec: 1, endSec: 8 },
      { text: '  ', startSec: 2, endSec: 3 },
    ];
    expect(strip(parseLyricCues(formatSrt(messy)).cues)).toEqual([
      { text: 'A', startSec: 1, endSec: 5 },
      { text: 'B', startSec: 5, endSec: 8 },
    ]);
  });

  it('writes enhanced word stamps that parse back to the same line', () => {
    const words = [
      { w: 'Hello', startSec: 1, endSec: 1.4, conf: 'matched' },
      { w: 'world', startSec: 1.5, endSec: 2, conf: 'matched' },
    ];
    const lrc = formatLrc([{ text: 'Hello world', startSec: 1, endSec: 2, words }], { enhancedWordTimestamps: true });
    expect(lrc).toContain('[00:01.00]<00:01.00>Hello <00:01.50>world');
    expect(strip(parseLyricCues(lrc).cues)).toEqual([{ text: 'Hello world', startSec: 1, endSec: 2 }]);
  });
});
