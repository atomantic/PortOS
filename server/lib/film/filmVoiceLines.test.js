import { describe, expect, it } from 'vitest';
import { filmScript, mergeFilmShot, splitFilmShot } from './filmScript.js';
import { filmCastVoices, filmChangedLines, filmVoiceMap, filmVoiceLinesStatus, filmVoiceSource, filmVoiceTakes, lengthenFilmShot, tieTakeToScriptLine } from './filmVoiceLines.js';
import { writersRoomSoundtrackSchema } from '../writersRoomValidation.js';

const script = (line = 'Hello there.') => `INT. HALL - DAY

[[SHOT A1 4s | Wide]]
[[TAKE hall.mp4 | First]]
Dust falls.

ME
${line}

[[SHOT A2 6.5s]]
CAPTAIN
(quietly)
Ready.
`;
const voices = { ME: 'piper:alpha', CAPTAIN: 'piper:beta' };
const source = (body, v = voices) => filmVoiceSource(filmScript(body).scenes, v);

describe('filmVoiceTakes', () => {
  it('keeps each read with its line, also after an identical line is added earlier or the line changes shot', () => {
    const line = (shotId, text = 'Yes.') => ({ shotId, speaker: 'ME', text });
    const stored = [{ ...line('b'), take: 2 }, { ...line('c', 'No.'), take: 1 }];
    expect(filmVoiceTakes([line('a'), line('b'), line('d', 'No.')], stored)).toEqual([0, 2, 1]);
  });
});

describe('filmVoiceSource', () => {
  it('changes with a spoken line, a voice or a shot start, not with takes or prose', () => {
    const base = source(script());
    expect(source(script('Goodbye.'))).not.toBe(base);
    expect(source(script(), { ...voices, ME: 'piper:beta' })).not.toBe(base);
    expect(source(script().replace('4s | Wide', '5s | Wide'))).not.toBe(base);
    expect(source(script().replace('Dust falls.', 'Smoke rises.').replace('First', 'Second'))).toBe(base);
  });

  it('does not change with a shot id or a cut that leaves the lines where they are (#28660)', () => {
    expect(source(script().replace('SHOT A1', 'SHOT hall'))).toBe(source(script()));
    const withTail = `${script()}\n[[SHOT A3 3s]]\nThe credits roll.\n`;
    expect(source(withTail.replace('A2 6.5s', 'A2 5.5s').replace('A3 3s', 'A3 4s'))).toBe(source(withTail));
  });

  it('reports a track without a signature as unknown, never stale', () => {
    const status = (track, body = script(), v = voices) => filmVoiceLinesStatus(track, filmScript(body).scenes, v);
    const current = source(script());
    expect(status({ role: 'dialogue' })).toBe('unknown');
    expect(status(undefined)).toBe('unknown');
    expect(status({ source: current })).toBe('current');
    expect(status({ source: current }, script('Goodbye.'))).toBe('stale');
    expect(status({ source: current }, script(), null)).toBe('unknown');
  });

  describe('when the film gets longer or shorter at its end (#28660)', () => {
    const film = (tailSec) => `${script()}\n[[SHOT A3 ${tailSec}s]]\nThe credits roll.\n`;
    // `script()` runs 10.5 s and its last line starts at 4 s; the film these stems were rendered for runs 13.5 s.
    const stem = (lineSec, extra) => ({ source: source(film(3)), durationSec: 13.5, lines: [{ startSec: 0, durationSec: 1 }, { startSec: 4, durationSec: lineSec }], ...extra });
    const status = (track, body) => filmVoiceLinesStatus(track, filmScript(body).scenes, voices);

    it('keeps lines that were heard to their end current', () => {
      for (const lineSec of [2, 9.5, 9.54]) {
        for (const body of [film(3), film(1), film(20), script(), `${film(3)}\n[[SHOT A4 5s]]\nBlack.\n`]) expect(status(stem(lineSec), body)).toBe('current');
      }
    });

    it('is out of date once the film is longer than a stem that cut its last line off, and not before', () => {
      const cut = stem(9.8);
      for (const body of [film(3), film(1), script()]) expect(status(cut, body)).toBe('current');
      for (const body of [film(3.1), film(20), `${film(3)}\n[[SHOT A4 5s]]\nBlack.\n`]) expect(status(cut, body)).toBe('stale');
      // Without a stored length nothing says where the stem ends.
      expect(status(stem(9.8, { durationSec: undefined }), film(20))).toBe('current');
    });
  });

  it('keeps a track from before line starts current until a line moves, gets a start or changes (#28660)', () => {
    // What PortOS stored for `script()` and these voices before the signature changed.
    const stem = { source: '1e59e6399043d5' };
    const status = (body) => filmVoiceLinesStatus(stem, filmScript(body).scenes, voices);
    expect(status(script())).toBe('current');
    expect(status(script().replace('Dust falls.', 'Smoke rises.'))).toBe('current');
    expect(status(script('Goodbye.'))).toBe('stale');
    expect(status(script().replace('4s | Wide', '5s | Wide'))).toBe('stale');
    expect(status(script().replace('ME\n', 'ME\n(at +1s)\n'))).toBe('stale');
    expect(status(script().replace('(quietly)', '(quietly)\n(at -1s)'))).toBe('stale');
  });
});

describe('filmCastVoices (#28662)', () => {
  const cast = (voiceId) => [{ name: 'Reyes', aliases: ['The Captain'], voiceId }];
  const signed = (own, characters) => source(script(), filmVoiceMap(filmCastVoices(['ME', 'CAPTAIN'], own, characters)));

  it('takes the cast voice by alias, until the film chooses one, and again once that is cleared', () => {
    const of = (own) => filmCastVoices(['CAPTAIN'], own, cast('piper:beta')).CAPTAIN;
    expect(of({})).toMatchObject({ voice: 'piper:beta', fromCast: true });
    expect(of({ CAPTAIN: 'piper:alpha' })).toMatchObject({ voice: 'piper:alpha', fromCast: false, cast: { voice: 'piper:beta' } });
    expect(of({ CAPTAIN: '' })).toMatchObject({ voice: 'piper:beta', fromCast: true });
  });

  it('signs the same voices alike wherever they came from, and goes stale only for speakers on the cast voice', () => {
    const own = { ME: 'piper:alpha' };
    const rendered = signed(own, cast('piper:beta'));
    expect(rendered).toBe(source(script()));
    expect(signed(own, cast('piper:gamma'))).not.toBe(rendered);
    expect(signed(voices, cast('piper:gamma'))).toBe(rendered);
    expect(signed(own, [{ ...cast('piper:beta')[0], studioVoice: { profileId: 'voice-a', profileRevision: 2 } }])).not.toBe(rendered);
  });
});

describe('lengthenFilmShot', () => {
  it('changes only that shot length', () => {
    const next = lengthenFilmShot(script(), 'A2', 1.2);
    expect(next).toBe(script().replace('[[SHOT A2 6.5s]]', '[[SHOT A2 7.7s]]'));
  });

  it('refuses a provisional shot or a length past the limit', () => {
    expect(lengthenFilmShot('INT. HALL\nME\nHi.', 'auto-1', 1)).toBeNull();
    expect(lengthenFilmShot('[[SHOT A1 3600s]]\nx', 'A1', 1)).toBeNull();
  });
});

describe('dialogue track schema', () => {
  it('accepts a signature and lines and a track without either', () => {
    const track = { role: 'dialogue', filename: 'film-dialogue-1.wav', label: 'Voice lines', offsetSec: 0, gain: 1, muted: true };
    const lines = [{ shotId: 'A1', speaker: 'ME', text: 'Hello.', startSec: 0, durationSec: 1 }];
    const parsed = writersRoomSoundtrackSchema.parse({ baseRevision: null, tracks: [{ ...track, source: 'abc123', lines }] });
    expect(parsed.tracks[0]).toMatchObject({ source: 'abc123', lines });
    expect(writersRoomSoundtrackSchema.parse({ baseRevision: null, tracks: [track] }).tracks[0].source).toBeUndefined();
  });
});

describe('spoken script lines on takes (#28664)', () => {
  const scenes = (body) => filmScript(body).scenes;
  const take = { filename: 'read.wav', durationSec: 2 };
  const spokenAt = (body, shotId, text) => tieTakeToScriptLine(take, scenes(body).find((shot) => shot.sceneId === shotId), text);
  const cue = (extra) => ({ role: 'voiceover', id: 'v1', anchorShotId: 'A1', ...extra });

  it('stores the line only when the spoken text is one of the shot\'s lines, in a shape the soundtrack accepts', () => {
    const tied = spokenAt(script(), 'A1', '  Hello   there. ');
    expect(tied.lines).toEqual([{ shotId: 'A1', speaker: 'ME', text: 'Hello there.', startSec: 0, durationSec: 2 }]);
    expect(writersRoomSoundtrackSchema.safeParse({ baseRevision: null, tracks: [cue(tied)] }).success).toBe(true);
    expect(spokenAt(script(), 'A1', 'Hello there, friend.')).toBe(take);
  });

  it('flags a changed line until the script says it again, and never a hand-edited or older cue', () => {
    const tracks = [cue(spokenAt(script(), 'A1', 'Hello there.'))];
    expect(filmChangedLines(scenes(script('Goodbye there.')), tracks)).toEqual([expect.objectContaining({ line: 0, text: 'Goodbye there.', speaker: 'ME' })]);
    expect(filmChangedLines(scenes(script()), tracks)).toEqual([]);
    expect(filmChangedLines(scenes(script('Goodbye.')), [cue(spokenAt(script(), 'A1', 'Hi.')), cue(take)])).toEqual([]);
  });

  it('does not flag a cue whose shot was split or merged', () => {
    const tracks = [cue(spokenAt(script(), 'A1', 'Hello there.'))];
    const split = splitFilmShot(script(), 'A1', 2).body;
    const merged = mergeFilmShot(script(), 'A1', 'next').body;
    for (const body of [split, merged]) {
      expect(body).not.toBe(script());
      expect(filmChangedLines(scenes(body), tracks)).toEqual([]);
    }
  });
});
