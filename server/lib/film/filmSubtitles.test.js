import { describe, expect, it } from 'vitest';
import { filmScript } from './filmScript.js';
import { filmSubtitles } from './filmSubtitles.js';
import { FILM_VOICE_RECORDED, filmVoiceSource } from './filmVoiceLines.js';
import { writersRoomSoundtrackSchema } from '../writersRoomValidation.js';

const scenes = (body) => filmScript(body).scenes;
const blocks = (text) => text.trim().split('\n\n').map((block) => {
  const [number, time, ...rows] = block.split('\n');
  const [startSec, endSec] = time.split(' --> ').map((stamp) => {
    const [h, m, s] = stamp.replace(',', '.').split(':').map(Number);
    return h * 3600 + m * 60 + s;
  });
  return { number: Number(number), startSec, endSec, rows };
});

describe('filmSubtitles (#28663)', () => {
  it('times a film with only recordings by its voice cues, one per line or shared', () => {
    const plan = scenes('[[SHOT A1 10s]]\nME\nHello.\n\n[[SHOT A2 10s]]\nME\nFour\n\nME\nTwelve chars\n\n[[SHOT A3 4s]]\nME\nBye.\n');
    const cue = (id, extra) => ({ id, role: 'voiceover', filename: `${id}.wav`, offsetSec: 0, gain: 1, muted: false, ...extra });
    const { text, estimated } = filmSubtitles(plan, { tracks: [
      cue('one', { anchorShotId: 'A1', offsetSec: 2, durationSec: 3 }),
      // A recording has no anchor shot; it belongs to the shot it starts in.
      cue('two', { offsetSec: 11, durationSec: 8 }),
    ] });
    expect(blocks(text)).toEqual([
      { number: 1, startSec: 2, endSec: 5, rows: ['Hello.'] },
      { number: 2, startSec: 11, endSec: 13, rows: ['Four'] },
      { number: 3, startSec: 13, endSec: 19, rows: ['Twelve chars'] },
      { number: 4, startSec: 20, endSec: 24, rows: ['Bye.'] },
    ]);
    expect(estimated).toBe(1);
  });

  it('times a take that names its script line from where it is placed, not from its shot order', () => {
    const plan = scenes('[[SHOT A1 10s]]\nME\nFirst line.\n\nME\nSecond line.\n');
    const take = (id, text, extra) => ({ id, role: 'voiceover', filename: `${id}.wav`, offsetSec: 0, gain: 1, muted: false, durationSec: 2,
      lines: [{ shotId: 'A1', speaker: 'ME', text, startSec: 0, durationSec: 2 }], ...extra });
    const { text, estimated } = filmSubtitles(plan, { tracks: [
      take('b', 'Second line.', { anchorShotId: 'A1', offsetSec: 1 }),
      // A single take on the Dialogue track has a line and no `source`.
      take('d', 'First line.', { role: 'dialogue', id: undefined, offsetSec: 6 }),
    ] });
    expect(blocks(text)).toEqual([
      { number: 1, startSec: 1, endSec: 3, rows: ['Second line.'] },
      { number: 2, startSec: 6, endSec: 8, rows: ['First line.'] },
    ]);
    expect(estimated).toBe(0);
  });

  it('splits a 599 character line over 45 seconds into ordered parts of at most two rows that end with it', () => {
    const long = `${'The lighthouse keeper counted the ships, one by one, and wrote each name down. '.repeat(8).slice(0, 598)}.`;
    expect(long).toHaveLength(599);
    const track = { role: 'dialogue', source: 'abc', offsetSec: 0, lines: [{ shotId: 'A1', speaker: 'ME', text: long, startSec: 1, durationSec: 45 }] };
    const out = blocks(filmSubtitles(scenes(`[[SHOT A1 60s]]\nME\n${long}\n`), { tracks: [track], current: true }).text);
    expect(out.length).toBeGreaterThan(6);
    expect(out.every(({ rows }) => rows.length <= 2 && rows.every((row) => row.length <= 42))).toBe(true);
    expect(out.map(({ rows }) => rows.join(' ')).join(' ')).toBe(long);
    expect(out[0].startSec).toBe(1);
    expect(out.at(-1).endSec).toBe(46);
    out.slice(1).forEach((block, index) => expect(block.startSec).toBe(out[index].endSec));
    expect(out.every(({ startSec, endSec }) => endSec - startSec >= 0.899)).toBe(true);
  });

  it('leaves a stored time that no longer starts in its shot once the track is out of date', () => {
    const plan = scenes('[[SHOT A1 4s]]\nME\nHello.\n');
    const track = { role: 'dialogue', source: 'abc', offsetSec: 0, lines: [{ shotId: 'A1', speaker: 'ME', text: 'Hello.', startSec: 9, durationSec: 1 }] };
    expect(filmSubtitles(plan, { tracks: [track], current: true }).estimated).toBe(0);
    expect(filmSubtitles(plan, { tracks: [track] }).estimated).toBe(1);
  });

  it('stores Recorded as a value the saved voices accept and leaves those lines out of the signature', () => {
    const voices = { ME: FILM_VOICE_RECORDED };
    expect(writersRoomSoundtrackSchema.parse({ baseRevision: null, tracks: [], voices }).voices).toEqual(voices);
    const body = (mine) => scenes(`[[SHOT A1 4s]]\nME\n${mine}\n\nCAPTAIN\nReady.\n`);
    expect(filmVoiceSource(body('Hello.'), voices)).toBe(filmVoiceSource(body('Goodbye.'), voices));
  });
});
