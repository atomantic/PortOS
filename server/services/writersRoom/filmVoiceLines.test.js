import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const body = '[[SHOT A1 4s]]\nME\nHello there.\n\nME\nSecond line.\n\n[[SHOT A2 2s]]\nCAPTAIN\nReady.\n';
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

  it('rounds an overrun up to a tenth so lengthening by the suggestion covers it', async () => {
    const { renderProjectVoices } = await import('../pipeline/projectVoiceOver.js');
    // Shot A1 is 4 s; the second line starts at 1.75 s and ends at 4.24 s, a 0.24 s overrun.
    renderProjectVoices.mockImplementationOnce(async (lines) => lines.map((line) => ({ filename: `${line.id}.wav`, durationSec: line.id === 'line-2' ? 2.49 : 1.5 })));
    const result = await renderFilmVoiceLines('w1', 'd1', { contentHash, baseRevision: 'r1' });
    expect(result.overruns).toEqual([{ sceneId: 'A1', overSec: 0.3 }]);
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

  it('binds an unmuted track when none was bound before', async () => {
    draft.value.soundtrack.tracks = [];
    await renderFilmVoiceLines('w1', 'd1', { contentHash, baseRevision: 'r1' });
    expect(saved.call.tracks[0]).toMatchObject({ muted: false, gain: 1 });
  });
});
