import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const SCRIPT = '[[SHOT A1 4s]]\nME\nHello there.\n\nME\nSecond line.\n\n[[SHOT A2 2s]]\nCAPTAIN\nReady.\n';
let body = SCRIPT;
// Nothing touches disk: stat, the mix and the publish copy are mocked below.
const music = '/nonexistent/portos-voice-lines-test';
const saved = vi.hoisted(() => ({ call: null }));
const draft = vi.hoisted(() => ({ value: null }));

vi.mock('../../lib/fileUtils.js', async (original) => ({
  ...(await original()),
  PATHS: { ...(await original()).PATHS, music, audio: music },
  copyFileGuarded: vi.fn(async () => {}),
  ensureDir: vi.fn(async () => {}),
}));
vi.mock('node:fs/promises', async (original) => ({ ...(await original()), stat: vi.fn(async () => ({ isFile: () => true })) }));
vi.mock('./local.js', () => ({
  getWorkWithBody: vi.fn(async () => ({ manifest: { activeDraftVersionId: 'd1', drafts: [draft.value] }, body })),
  saveDraftSoundtrack: vi.fn(async (_w, _d, payload) => { saved.call = payload; return { revision: 'next', tracks: payload.tracks }; }),
}));
const loadWorkCast = vi.hoisted(() => vi.fn(async () => ({ characters: [] })));
vi.mock('./workCast.js', () => ({ loadWorkCast }));
vi.mock('../pipeline/audio.js', () => ({ listAllVoices: vi.fn(async () => [{ id: 'piper:alpha' }, { id: 'piper:beta' }]) }));
vi.mock('../pipeline/projectVoiceOver.js', () => ({
  renderProjectVoices: vi.fn(async (lines) => lines.map((line) => ({ filename: `${line.id}.wav`, durationSec: 1.5 }))),
  unusedVoiceTake: vi.fn(),
}));

const { renderFilmVoiceLines } = await import('./filmVoiceLines.js');
const { filmScript } = await import('../../lib/film/filmScript.js');
const { filmSubtitles } = await import('../../lib/film/filmSubtitles.js');
const { FILM_VOICE_RECORDED, filmVoiceLinesStatus, filmVoiceSource } = await import('../../lib/film/filmVoiceLines.js');
const contentHash = createHash('sha256').update(body).digest('hex');

describe('renderFilmVoiceLines', () => {
  beforeEach(() => {
    saved.call = null;
    draft.value = {
      id: 'd1', contentHash,
      soundtrack: { revision: 'r1', voices: { ME: 'piper:alpha', CAPTAIN: 'piper:beta' }, tracks: [
        { role: 'dialogue', filename: 'old.wav', label: 'Voice lines', offsetSec: 0, gain: 0.4, muted: true },
      ] },
    };
  });

  it('keeps the Dialogue track muted and stores its signature and exact line times', async () => {
    await renderFilmVoiceLines('w1', 'd1', { contentHash, baseRevision: 'r1' });
    const [track] = saved.call.tracks;
    expect(track).toMatchObject({ role: 'dialogue', muted: true, gain: 0.4 });
    expect(track.source).toMatch(/^[a-f0-9]+$/);
    expect(track.lines).toEqual([
      { shotId: 'A1', speaker: 'ME', text: 'Hello there.', startSec: 0, durationSec: 1.5 },
      { shotId: 'A1', speaker: 'ME', text: 'Second line.', startSec: 1.75, durationSec: 1.5 },
      { shotId: 'A2', speaker: 'CAPTAIN', text: 'Ready.', startSec: 4, durationSec: 1.5 },
    ]);
  });

  it('starts a line where its note puts it, and speaks one again after a merge that kept every line in place (#28660)', async () => {
    const { mergeFilmShot } = await import('../../lib/film/filmScript.js');
    const { renderProjectVoices, unusedVoiceTake } = await import('../pipeline/projectVoiceOver.js');
    const render = (text, tracks, respeak) => {
      body = text;
      draft.value = { ...draft.value, contentHash: createHash('sha256').update(text).digest('hex'), soundtrack: { ...draft.value.soundtrack, tracks } };
      return renderFilmVoiceLines('w1', 'd1', { contentHash: draft.value.contentHash, baseRevision: 'r1', respeak });
    };
    try {
      await render(SCRIPT.replace('CAPTAIN\n', 'CAPTAIN\n(at -0.5s)\n'), []);
      expect(renderProjectVoices.mock.calls.at(-1)[0].map(({ text }) => text)).toEqual(['Hello there.', 'Second line.', 'Ready.']);
      const bound = saved.call.tracks;
      expect(bound[0].lines.map(({ text, startSec }) => [text, startSec])).toEqual([['Hello there.', 0], ['Second line.', 1.75], ['Ready.', 3.5]]);
      unusedVoiceTake.mockReturnValueOnce(1);
      await render(mergeFilmShot(body, 'A1', 'next').body, bound, 2);
      expect(saved.call.tracks[0].source).toBe(bound[0].source);
      expect(saved.call.tracks[0].lines[2]).toEqual({ shotId: 'A1', speaker: 'CAPTAIN', text: 'Ready.', startSec: 3.5, durationSec: 1.5, take: 1 });
    } finally {
      body = SCRIPT;
    }
  });

  it('rounds an overrun up to a tenth so lengthening by the suggestion covers it', async () => {
    const { renderProjectVoices } = await import('../pipeline/projectVoiceOver.js');
    // Shot A1 is 4 s; the second line starts at 1.75 s and ends at 4.24 s, a 0.24 s overrun.
    renderProjectVoices.mockImplementationOnce(async (lines) => lines.map((line) => ({ filename: `${line.id}.wav`, durationSec: line.id === 'line-2' ? 2.49 : 1.5 })));
    const result = await renderFilmVoiceLines('w1', 'd1', { contentHash, baseRevision: 'r1' });
    expect(result.overruns).toEqual([{ sceneId: 'A1', overSec: 0.3 }]);
  });

  describe('a line with a start of its own (#28660)', () => {
    const render = async (text) => {
      body = text;
      draft.value = { ...draft.value, contentHash: createHash('sha256').update(text).digest('hex') };
      return renderFilmVoiceLines('w1', 'd1', { contentHash: draft.value.contentHash, baseRevision: 'r1' });
    };
    afterEach(() => { body = SCRIPT; });

    it('is reported when an earlier line still speaks there, also after a merge', async () => {
      const { mergeFilmShot } = await import('../../lib/film/filmScript.js');
      // The second line runs from 1.75 s to 3.25 s, in a shot that ends at 3 s.
      const script = SCRIPT.replace('A1 4s', 'A1 3s');
      expect(await render(script)).toMatchObject({ overruns: [{ sceneId: 'A1', overSec: 0.3 }], warnings: [] });
      expect(await render(mergeFilmShot(script, 'A1', 'next').body)).toMatchObject({
        overruns: [], warnings: ["ME is still speaking for 0.3 s after CAPTAIN's line starts at 3.0 s, in shot A1."],
      });
      expect((await render(SCRIPT.replace('ME\nSecond', 'ME\n(at +1.2s)\nSecond'))).warnings)
        .toEqual(['ME is still speaking for 0.3 s after their own next line starts at 1.2 s, in shot A1.']);
    });

    it('is refused in plain words, before anything is spoken, when no line starts inside the film', async () => {
      const { renderProjectVoices } = await import('../pipeline/projectVoiceOver.js');
      renderProjectVoices.mockClear();
      const late = SCRIPT.replace('ME\nHello', 'ME\n(at +6s)\nHello').replace('CAPTAIN\n', 'CAPTAIN\n(at +9s)\n');
      await expect(render(late)).rejects.toMatchObject({ code: 'FILM_VOICE_LINES_LATE', message: expect.stringContaining('Every line starts after the film ends.') });
      expect(renderProjectVoices).not.toHaveBeenCalled();
      expect(saved.call).toBeNull();
      await expect(render(late.replace('+6s', '+5.9s'))).resolves.toMatchObject({ lineCount: 3 });
    });
  });

  it('stays current when a silent end is added, unless the end of the film cut its last line off (#28660)', async () => {
    const { renderProjectVoices } = await import('../pipeline/projectVoiceOver.js');
    const longer = filmScript(`${SCRIPT}\n[[SHOT A3 3s]]\nThe credits roll.\n`).scenes;
    const statuses = async (lastSec) => {
      renderProjectVoices.mockImplementationOnce(async (lines) => lines.map((line) => ({ filename: `${line.id}.wav`, durationSec: line.id === 'line-3' ? lastSec : 1.5 })));
      await renderFilmVoiceLines('w1', 'd1', { contentHash, baseRevision: 'r1' });
      return [filmScript(SCRIPT).scenes, longer].map((scenes) => filmVoiceLinesStatus(saved.call.tracks[0], scenes, draft.value.soundtrack.voices));
    };
    expect(await statuses(2)).toEqual(['current', 'current']);
    expect(await statuses(2.5)).toEqual(['current', 'stale']);
  });

  const cast = (extra) => [{ id: 'c1', name: 'Captain Reyes', aliases: ['captain'], voiceId: 'piper:beta', ...extra }];
  const spokenVoices = async () => {
    const { renderProjectVoices } = await import('../pipeline/projectVoiceOver.js');
    return renderProjectVoices.mock.calls.at(-1)[0].map((line) => line.voice);
  };

  it('speaks a speaker without a film choice with the cast voice, found by alias (#28662)', async () => {
    draft.value.soundtrack.voices = { ME: 'piper:alpha' };
    loadWorkCast.mockResolvedValueOnce({ characters: cast() });
    await renderFilmVoiceLines('w1', 'd1', { contentHash, baseRevision: 'r1' });
    expect(await spokenVoices()).toEqual(['piper:alpha', 'piper:alpha', 'piper:beta']);
  });

  it('names the speaker when the cast voice is not installed (#28662)', async () => {
    draft.value.soundtrack.voices = { ME: 'piper:alpha' };
    loadWorkCast.mockResolvedValueOnce({ characters: cast({ voiceId: 'piper:gone' }) });
    await expect(renderFilmVoiceLines('w1', 'd1', { contentHash, baseRevision: 'r1' }))
      .rejects.toMatchObject({ code: 'FILM_VOICE_UNAVAILABLE', context: { speakers: ['CAPTAIN'] } });
  });

  it('speaks a Studio voice, and the catalog voice with a warning when it cannot speak (#28662)', async () => {
    const { renderProjectVoices } = await import('../pipeline/projectVoiceOver.js');
    draft.value.soundtrack.voices = { ME: 'piper:alpha' };
    const studio = { studioVoice: { profileId: 'voice-a', profileRevision: 2, voiceId: 'piper:beta' } };
    loadWorkCast.mockResolvedValueOnce({ characters: cast(studio) });
    let first;
    renderProjectVoices.mockImplementationOnce(async (lines) => {
      first = lines.map((line) => line.voice);
      return lines.map((line) => (line.voice.startsWith('studio:') ? { id: line.id, error: 'not here' } : { filename: `${line.id}.wav`, durationSec: 1 }));
    });
    const result = await renderFilmVoiceLines('w1', 'd1', { contentHash, baseRevision: 'r1' });
    expect(first.at(-1)).toBe('studio:2.voice-a');
    expect(await spokenVoices()).toEqual(['piper:beta']);
    expect(result.warnings).toEqual([expect.stringContaining('CAPTAIN')]);
  });

  it("speaks only the speakers that are not set to Recorded, and subtitles hold both (#28663)", async () => {
    draft.value.soundtrack.voices = { ME: FILM_VOICE_RECORDED, CAPTAIN: 'piper:beta' };
    const result = await renderFilmVoiceLines('w1', 'd1', { contentHash, baseRevision: 'r1' });
    expect(await spokenVoices()).toEqual(['piper:beta']);
    expect(result.lineCount).toBe(1);
    const [track] = saved.call.tracks;
    expect(track.lines).toEqual([{ shotId: 'A2', speaker: 'CAPTAIN', text: 'Ready.', startSec: 4, durationSec: 1.5 }]);
    const scenes = filmScript(body).scenes;
    const voices = draft.value.soundtrack.voices;
    expect(track.source).toBe(filmVoiceSource(scenes, voices));
    const { text, estimated } = filmSubtitles(scenes, { tracks: saved.call.tracks, voices, current: true });
    expect(text).toContain('Hello there.');
    expect(text).toContain('Second line.');
    expect(text).toContain('00:00:04,000 --> 00:00:05,500\nReady.');
    expect(estimated).toBe(2);
  });

  it('refuses a render when every speaker is set to Recorded (#28663)', async () => {
    draft.value.soundtrack.voices = { ME: FILM_VOICE_RECORDED, CAPTAIN: FILM_VOICE_RECORDED };
    await expect(renderFilmVoiceLines('w1', 'd1', { contentHash, baseRevision: 'r1' }))
      .rejects.toMatchObject({ code: 'FILM_VOICE_LINES_EMPTY' });
    expect(saved.call).toBeNull();
  });

  it('binds an unmuted track when none was bound before', async () => {
    draft.value.soundtrack.tracks = [];
    await renderFilmVoiceLines('w1', 'd1', { contentHash, baseRevision: 'r1' });
    expect(saved.call.tracks[0]).toMatchObject({ muted: false, gain: 1 });
  });
});
