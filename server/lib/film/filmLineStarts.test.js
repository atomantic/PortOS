// Spoken lines keep their film time when shots are merged or a cut moves (#28660).
import { describe, expect, it } from 'vitest';
import { filmScript, filmSpokenLines, mergeFilmShot, moveFilmShotCut, setFilmLineStart, splitFilmShot } from './filmScript.js';
import { composeShotPrompt, scriptShotPrompt } from './filmShotPrompt.js';
import { filmSubtitles } from './filmSubtitles.js';
import { FILM_VOICE_RECORDED, filmVoicedLines, filmVoiceLinesStatus, filmVoiceSource, tieTakeToScriptLine } from './filmVoiceLines.js';
import { applyFilmShotEdits } from './shotEdits.js';
import { studyExcerpt } from './study/filmSceneStudy.js';

const FILM = 'INT. HALL - DAY\n\n[[SHOT wide 8s]]\nRain falls.\n\n[[SHOT close 5s]]\nANNA\nIt is time.\n\n[[SHOT tail 4s]]\nBEN\nLet us go.\n';
const VOICES = { ANNA: 'piper:alpha', BEN: 'piper:beta' };
const scenes = (body) => filmScript(body).scenes;
const starts = (body) => filmSpokenLines(scenes(body)).map(({ speaker, atSec }) => [speaker, atSec]);
const current = (body, stem, voices = VOICES) => filmVoiceLinesStatus({ source: stem }, scenes(body), voices);
const edit = (body, edits) => applyFilmShotEdits({ body, shots: {}, tracks: [], previz: null }, edits).version.body;
const cued = (start, { shot = 'close 5s', line = 'It is time.' } = {}) => scenes(`[[SHOT wide 8s]]\nRain.\n\n[[SHOT ${shot}]]\nANNA\n(at ${start})\n${line}\n`);

describe('a spoken line keeps its film time', () => {
  it.each([
    ['merging wide and close', [{ op: 'merge', shotId: 'wide', side: 'next' }]],
    ['merging close and wide, keeping close', [{ op: 'merge', shotId: 'close', side: 'previous' }]],
    ['merging close and tail', [{ op: 'merge', shotId: 'close', side: 'next' }]],
    ['merging all three', [{ op: 'merge', shotId: 'wide', side: 'next' }, { op: 'merge', shotId: 'wide', side: 'next' }]],
    ['moving the cut before close 2 s earlier', [{ op: 'move-cut', shotId: 'close', edge: 'start', atSec: 6 }]],
    ['moving the cut before close 2 s later', [{ op: 'move-cut', shotId: 'close', edge: 'start', atSec: 10 }]],
    ['moving a cut and then merging over it', [{ op: 'move-cut', shotId: 'close', edge: 'end', atSec: 11.25 }, { op: 'merge', shotId: 'tail', side: 'previous' }]],
  ])('after %s', (_name, edits) => {
    const before = filmVoiceSource(scenes(FILM), VOICES);
    const after = edit(FILM, edits);
    expect(after).not.toBe(FILM);
    expect(starts(after)).toEqual([['ANNA', 8], ['BEN', 13]]);
    expect(current(after, before)).toBe('current');
  });

  it('writes the note under the speaker of the first line that moved', () => {
    expect(mergeFilmShot(FILM, 'wide', 'next').body).toContain('[[SHOT wide 13s]]\nRain falls.\n\nANNA\n(at +8s)\nIt is time.\n');
    expect(moveFilmShotCut(FILM, 'close', 'start', 9.5)).toContain('ANNA\n(at -1.5s)\nIt is time.\n\n[[SHOT tail 4s]]\nBEN\nLet us go.');
  });

  it('gives the script back exactly when the cut moves back, with CRLF, indents and trailing spaces', () => {
    for (const body of [FILM, FILM.replaceAll('\n', '\r\n'), FILM.replace('ANNA\n', '  ANNA  \n'), FILM.replace('ANNA\n', 'ANNA\n(at -0.5s)\n')]) {
      for (const atSec of [6, 9.5, 8.001]) {
        const there = moveFilmShotCut(body, 'close', 'start', atSec);
        expect(starts(there)).toEqual(starts(body));
        expect(moveFilmShotCut(there, 'close', 'start', 8)).toBe(body);
      }
    }
  });

  it('moves every line with a start of its own, and one that lands on 0 keeps it unless it leads its shot', () => {
    const body = '[[SHOT a 4s]]\nANNA\nOne.\n\n[[SHOT b 6s]]\nANNA\nTwo.\n\nBEN\n(at +2s)\nThree.\n\nANNA\nFour.\n';
    const moved = moveFilmShotCut(body, 'b', 'start', 6);
    expect(moved).toContain('ANNA\n(at -2s)\nTwo.\n\nBEN\n(at +0s)\nThree.\n\nANNA\nFour.');
    expect(starts(moved)).toEqual([['ANNA', 0], ['ANNA', 4], ['BEN', 6], ['ANNA', null]]);
    expect(moveFilmShotCut(moved, 'b', 'start', 4)).toBe(body);
    expect(starts(mergeFilmShot(body, 'a', 'next').body)).toEqual(starts(body));
  });

  it('keeps a first note that comes to 0 while a second one stands under the same name, which would count instead', () => {
    const two = FILM.replace('ANNA\n', 'ANNA\n(at +1s)\n(at +3s)\n');
    const moved = moveFilmShotCut(two, 'close', 'start', 9);
    expect(moved).toContain('ANNA\n(at +0s)\n(at +3s)\nIt is time.');
    expect(starts(moved)).toEqual(starts(two));
    expect(moveFilmShotCut(moved, 'close', 'start', 8)).toBe(two);
    expect(setFilmLineStart(two, 'close', 0, null)).toBe(FILM);
  });

  it('holds a line that would start before the film at 0, and finds its place again when the cut moves back', () => {
    const early = FILM.replace('ANNA\n', 'ANNA\n(at -9s)\n');
    expect(starts(early)[0]).toEqual(['ANNA', 0]);
    expect(moveFilmShotCut(moveFilmShotCut(early, 'close', 'start', 3), 'close', 'start', 8)).toBe(early);
  });

  it('leaves the lines of a split shot where they were', () => {
    const split = splitFilmShot(moveFilmShotCut(FILM, 'close', 'start', 6), 'close', 9).body;
    expect(starts(split)).toEqual(starts(FILM));
    expect(current(split, filmVoiceSource(scenes(FILM), VOICES))).toBe('current');
  });

  it('keeps the line after a recorded one in place through a merge', () => {
    const voices = { ...VOICES, ANNA: FILM_VOICE_RECORDED };
    const body = FILM.replace('It is time.\n', 'It is time.\n\nBEN\nNow?\n');
    const voiced = (text) => filmVoicedLines(scenes(text), voices).map(({ text: words, atSec }) => [words, atSec]);
    expect(voiced(body)).toEqual([['Now?', 8], ['Let us go.', 13]]);
    const merged = mergeFilmShot(body, 'wide', 'next').body;
    expect(voiced(merged)).toEqual(voiced(body));
    expect(current(merged, filmVoiceSource(scenes(body), voices), voices)).toBe('current');
  });
});

describe('setFilmLineStart', () => {
  it('writes, changes and takes away one line\'s start', () => {
    const shot = '[[SHOT a 9s]]\nANNA\nOne.\n\nBEN\nTwo.\n';
    const second = setFilmLineStart(shot, 'a', 1, 2.5);
    expect(second).toBe('[[SHOT a 9s]]\nANNA\nOne.\n\nBEN\n(at +2.5s)\nTwo.\n');
    expect(setFilmLineStart(second, 'a', 1, 0)).toContain('BEN\n(at +0s)\nTwo.');
    expect(setFilmLineStart(second, 'a', 1, null)).toBe(shot);
    expect(setFilmLineStart(setFilmLineStart(shot, 'a', 0, -1), 'a', 0, 0)).toBe(shot);
  });

  it('refuses a line, shot or start that is not there', () => {
    expect(setFilmLineStart(FILM, 'wide', 0, 1)).toBeNull();
    expect(setFilmLineStart(FILM, 'gone', 0, 1)).toBeNull();
    expect(setFilmLineStart(FILM, 'close', 0, 3601)).toBeNull();
    expect(setFilmLineStart(FILM, 'close', 0, NaN)).toBeNull();
  });
});

describe('the start note', () => {
  it('is timing: not spoken, not a subtitle and in no prompt, while other bracketed lines stay as they were', () => {
    const [, shot] = scenes('[[SHOT wide 8s]]\nRain.\n\n[[SHOT close 5s]]\nANNA\n(quietly)\n(at -0.5s)\n(at the door)\nIt is time.\n');
    expect(filmSpokenLines([shot])).toMatchObject([{ speaker: 'ANNA', text: 'It is time.', atSec: 7.5 }]);
    expect(shot.dialogue).toEqual([{ name: 'ANNA', text: '(quietly)\n(at the door)\nIt is time.' }]);
    expect(tieTakeToScriptLine({}, shot, 'It is time.').lines[0].text).toBe('It is time.');
    const prompts = [scriptShotPrompt(shot), composeShotPrompt({ title: 'Hall', shot, text: scriptShotPrompt(shot), characters: [], places: [] }).prompt, studyExcerpt([shot])];
    for (const text of [...prompts, filmSubtitles([shot]).text]) expect(text).not.toMatch(/0\.5s|\(at [+-]/);
    expect(studyExcerpt([shot])).toContain('(at the door)');
  });

  it.each([['(at +1,5s)', 1.5], ['(at .5s)', 0.5], ['(at -,25 s)', -0.25], ['(at \u22121.5s)', -1.5], ['(at \u20130.5s)', -0.5], ['(AT 2S)', 2]])('reads %s and writes the normal form when it changes', (note, sec) => {
    const body = FILM.replace('ANNA\n', `ANNA\n${note}\n`);
    expect(starts(body)[0]).toEqual(['ANNA', 8 + sec]);
    expect(scenes(body)[1].dialogue[0].text).toBe('It is time.');
    expect(setFilmLineStart(body, 'close', 0, sec)).toBe(FILM.replace('ANNA\n', `ANNA\n(at ${sec < 0 ? '-' : '+'}${Math.abs(sec)}s)\n`));
  });

  it.each(['(at 1.5)', '(at + 1s)', '(at 1.2345s)', '(at 1.s)', '(at 1:05s)', '(at \u20141s)', 'at +1s'])('leaves %s as a direction or words, not a start', (note) => {
    const body = FILM.replace('ANNA\n', `ANNA\n${note}\n`);
    expect(starts(body)[0]).toEqual(['ANNA', 8]);
    expect(scenes(body)[1].dialogue[0].text).toBe(`${note}\nIt is time.`);
  });

  it('is read beside a director\'s note on its line, and stays an action line without a speaker', () => {
    const body = '[[SHOT a 9s]]\n(at +2s)\nRain.\n\nANNA\n(at +1s) [[NOTE (slower)]]\nHello.\n';
    expect(scenes(body)[0].action).toBe('(at +2s)\nRain.');
    expect(starts(body)).toEqual([['ANNA', 1]]);
    expect(setFilmLineStart(body, 'a', 0, 3)).toContain('ANNA\n(at +3s) [[NOTE (slower)]]\nHello.');
  });
});

describe('subtitles of a line with a start of its own', () => {
  const first = (text) => text.split('\n')[1];

  it('start there when no audio times the line, also before the shot or past its end', () => {
    expect(first(filmSubtitles(cued('-0.5s')).text)).toBe('00:00:07,500 --> 00:00:13,000');
    expect(first(filmSubtitles(cued('+6s')).text)).toBe('00:00:14,000 --> 00:00:14,900');
  });

  it('share a merged shot around the start that was kept', () => {
    const merged = mergeFilmShot('[[SHOT a 4s]]\nANNA\nOne two.\n\n[[SHOT b 6s]]\nBEN\nThree four.\n', 'a', 'next').body;
    const { text, estimated } = filmSubtitles(scenes(merged));
    expect(text).toContain('00:00:00,000 --> 00:00:04,000\nANNA: One two.');
    expect(text).toContain('00:00:04,000 --> 00:00:10,000\nBEN: Three four.');
    expect(estimated).toBe(2);
  });

  it('ends an estimated line where a line of the next shot starts, after the cut moved later', () => {
    const body = '[[SHOT wide 8s]]\nBEN\nWe waited here all night.\n\n[[SHOT close 5s]]\nANNA\nIt is time.\n';
    const before = filmSubtitles(scenes(body)).text;
    expect(before.match(/.* --> .*/g)).toEqual(['00:00:00,000 --> 00:00:08,000', '00:00:08,000 --> 00:00:13,000']);
    expect(filmSubtitles(scenes(moveFilmShotCut(body, 'close', 'start', 9.5))).text).toBe(before);
  });

  const read = (id, anchorShotId, anchorAtSec, offsetSec, durationSec = 2) => ({
    id, role: 'voiceover', filename: `${id}.wav`, label: 'Read', offsetSec, gain: 1, muted: false, anchorShotId, anchorAtSec, durationSec,
  });
  const merged = (version, edits) => applyFilmShotEdits({ shots: {}, previz: null, ...version }, edits).version;
  const spans = ({ body, tracks }) => {
    const { text, estimated } = filmSubtitles(scenes(body), { tracks });
    return [text.match(/.* --> .*/g), estimated];
  };

  it('stay with a recording that begins just before its line, after a merge', () => {
    const body = '[[SHOT a 6s]]\nADA\nOne two three.\n\n[[SHOT b 5s]]\nBEN\n(at +0.5s)\nFour five.\n\n[[SHOT c 4s]]\nCY\n(at +0.3s)\nSix.\n';
    const film = { body, tracks: [read('ada', 'a', 0, 0.5), read('ben', 'b', 6, 0.4), read('cy', 'c', 11, 0.1)] };
    expect(spans(film)).toEqual([['00:00:00,500 --> 00:00:02,500', '00:00:06,400 --> 00:00:08,400', '00:00:11,100 --> 00:00:13,100'], 0]);
    expect(spans(merged(film, [{ op: 'merge', shotId: 'a', side: 'next' }]))).toEqual(spans(film));
    expect(spans(merged(film, [{ op: 'merge', shotId: 'a', side: 'next' }, { op: 'merge', shotId: 'a', side: 'next' }]))).toEqual(spans(film));
  });

  it('leave a recording with its own line when it only ends near the next one, or that one has its own', () => {
    const body = '[[SHOT a 9s]]\nADA\nOne two three.\n\nBEN\n(at +6.5s)\nFour five.\n';
    // Ada's second take begins just before Ben's line, and Ben has his own recording.
    expect(spans({ body, tracks: [read('ada', 'a', 0, 0.5), read('again', 'a', 0, 6.2, 0.2), read('ben', 'a', 0, 6.6)] }))
      .toEqual([['00:00:00,500 --> 00:00:06,400', '00:00:06,600 --> 00:00:08,600'], 0]);
    // Too early to be Ben's.
    expect(spans({ body, tracks: [read('ada', 'a', 0, 5.9, 0.5)] })).toEqual([['00:00:05,900 --> 00:00:06,400', '00:00:06,500 --> 00:00:09,000'], 1]);
  });

  // Ada reads her line in two takes, Ben has one recording without a known length and Cy has none yet.
  const recorded = {
    body: '[[SHOT a 6s]]\nADA\nOne two three.\n\n[[SHOT b 5s]]\nBEN\nFour five.\n\n[[SHOT c 4s]]\nCY\nSix.\n', shots: {}, previz: null,
    tracks: [['a', 0, 0.5, 1], ['a', 0, 3, 1], ['b', 6, 0.25]].map(([anchorShotId, anchorAtSec, offsetSec, durationSec], index) => ({
      id: `cue-${index}`, role: 'voiceover', filename: `${index}.wav`, label: 'Read', offsetSec, gain: 1, muted: false, anchorShotId, anchorAtSec, ...(durationSec ? { durationSec } : {}),
    })),
  };
  it.each([
    ['a merge', [{ op: 'merge', shotId: 'a', side: 'next' }]],
    ['a merge of all three', [{ op: 'merge', shotId: 'b', side: 'next' }, { op: 'merge', shotId: 'b', side: 'previous' }]],
    ['a cut moved earlier', [{ op: 'move-cut', shotId: 'b', edge: 'start', atSec: 4.5 }]],
    ['a cut moved past the next line', [{ op: 'move-cut', shotId: 'b', edge: 'start', atSec: 8 }]],
  ])('stay with the recordings after %s', (_name, edits) => {
    const times = ({ body, tracks }) => filmSubtitles(scenes(body), { tracks }).text.match(/.* --> .*/g);
    expect(times(recorded)).toEqual(['00:00:00,500 --> 00:00:04,000', '00:00:06,250 --> 00:00:11,000', '00:00:11,000 --> 00:00:15,000']);
    expect(times(applyFilmShotEdits(recorded, edits).version)).toEqual(times(recorded));
  });

  it('come from the rendered stem after a merge, which made the line part of another shot', () => {
    const stem = { role: 'dialogue', source: 'abc', offsetSec: 0, lines: [{ shotId: 'close', speaker: 'ANNA', text: 'It is time.', startSec: 8, durationSec: 1.5 }] };
    for (const isCurrent of [true, false]) {
      const { text, estimated } = filmSubtitles(scenes(mergeFilmShot(FILM, 'wide', 'next').body), { tracks: [stem], current: isCurrent });
      expect(text).toContain('00:00:08,000 --> 00:00:09,500\nIt is time.');
      expect(estimated).toBe(1);
    }
  });
});
