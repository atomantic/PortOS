import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

// The real route, cue store, track store and aligner; only the model, the stems and the Music Video record are doubles.
vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-lyric-hand-work-') }));
vi.mock('../services/sharing/recordEvents.js', () => ({
  emitRecordInvalidated: vi.fn(), emitRecordUpdated: vi.fn(), emitRecordDeleted: vi.fn(), autoSubscribeRecordToAllPeers: vi.fn(async () => {}),
}));
vi.mock('../services/stemSeparation/index.js', () => ({ listSeparatedStems: vi.fn(async () => ({ 'vocals-2': { vocals: 'vocals.wav' } })) }));
const mv = vi.hoisted(() => ({ trackId: null, saved: null }));
vi.mock('../services/musicVideo/requireProject.js', () => ({ requireProject: vi.fn(async () => ({ id: 'mv-1', trackId: mv.trackId, lyricCues: [] })) }));
vi.mock('../services/musicVideo/projects/projectBoardEdits.js', () => ({ updateProject: vi.fn() }));
vi.mock('../services/musicVideo/projects/projects.js', () => ({ updateProject: vi.fn(async (_id, patch) => { mv.saved = patch; return patch; }) }));

const { default: express } = await import('../lib/http/index.js');
const { errorMiddleware } = await import('../lib/errorHandler.js');
const { request } = await import('../lib/testHelper.js');
const { ANALYSIS_VERSION } = await import('../lib/audioAnalysis.js');
const { PATHS } = await import('../lib/fileUtils.js');
const { createTrack, getTrack, updateTrack } = await import('../services/tracks/index.js');
const { alignLyricsToAudio } = await import('../services/lyricAlignment/index.js');
const { encodePcm16Wav } = await import('../services/musicVideo/lyrics/lyricAlignCore.js');
const { musicVideoLyricCueSchema } = await import('../lib/musicVideo/musicVideoValidation.js');
const { importTrackLyrics } = await import('../services/musicVideo/trackLyrics.js');
const { listActiveRenders } = await import('../services/renderActivity.js');
const { getLyricCues } = await import('../services/tracks/lyricCuesStore.js');
const { parseLyricCues } = await import('../services/musicVideo/timedText.js');
const { startTrackLyricAlign } = await import('../services/tracks/trackLyricAlignJob.js');
const { default: router } = await import('./trackLyrics.js');

const app = express();
app.use(express.json());
app.use('/api/tracks', router);
app.use(errorMiddleware);

const LYRICS = '[Verse 1]\nwalking home alone\n\nunder nylon lights\n\n[Chorus — loud]\nooh ooh\nwe stay till morning\n';
const stem = encodePcm16Wav(16000 * 40);
for (let i = 44; i < stem.length; i += 2) stem.writeInt16LE(5000, i);

// Line n is heard at `offset + 4n` seconds (or `offset[n]`), half a second a word.
const aligner = (offset) => vi.fn((options) => alignLyricsToAudio({
  ...options,
  deps: {
    decodeAudio: async () => stem,
    forceAlign: async (_wav, cues) => cues.map((cue, line) => cue.text.split(' ').map((w, i) => {
      const at = (Array.isArray(offset) ? offset[line] : offset + line * 4) + i * 0.5;
      return { w, startSec: at, endSec: at + 0.4, conf: 'matched' };
    })),
  },
}));

let trackId;
const cuesPath = () => `/api/tracks/${trackId}/lyrics/cues`;
const read = async () => (await request(app).get(cuesPath())).body.lyricCues.cues;
const put = (body) => request(app).put(cuesPath()).send(body);
const settled = () => vi.waitFor(() => expect(listActiveRenders()).toEqual([]));
async function align(offset) {
  const run = aligner(offset);
  await startTrackLyricAlign(trackId, { align: run });
  await settled();
  return run.mock.calls[0][0].cues;
}
const editLine = async (index, change) => {
  const cues = await read();
  const res = await put({ line: { id: cues[index].id, ...change } });
  expect(res.status).toBe(200);
  return res.body.lyricCues.cues;
};

beforeAll(async () => {
  await mkdir(PATHS.music, { recursive: true });
  await writeFile(join(PATHS.music, 'take.wav'), 'take bytes');
  await writeFile(join(PATHS.music, 'vocals.wav'), 'stem bytes');
});
afterAll(cleanupTempDataRoots);

beforeEach(async () => {
  mv.saved = null;
  ({ id: trackId } = await createTrack({ title: 'Harbor Lights', lyrics: LYRICS, audioFilename: 'take.wav' }));
  mv.trackId = trackId;
  await writeFile(join(PATHS.data, 'track-audio-intel.json'), JSON.stringify([{
    trackId, audioFilename: 'take.wav', audioSha256: createHash('sha256').update('take bytes').digest('hex'),
    audioAnalysis: { version: ANALYSIS_VERSION, bpm: 96, sections: [] }, waveformPeaks: [], stems: null, midiTranscription: null, lyricCues: null,
  }]));
});

describe('hand corrections to synced lyrics', () => {
  it('keeps hand-set starts through two more alignments and times the other lines again', async () => {
    await align(1);
    expect((await read()).map((cue) => cue.startSec)).toEqual([1, 5, expect.any(Number), 13]);
    await editLine(0, { startSec: 1.7 });
    await editLine(2, { startSec: 9.25 });
    const ids = (await read()).map((cue) => cue.id);

    for (const offset of [1.5, 2]) {
      const given = await align(offset);
      expect(given[0]).toMatchObject({ startSec: 1.7, startSet: true });
      const cues = await read();
      expect(cues.map((cue) => cue.id)).toEqual(ids);
      expect([cues[0].startSec, cues[1].startSec, cues[2].startSec, cues[3].startSec]).toEqual([1.7, offset + 4, 9.25, offset + 12]);
      expect(cues[0].words).toHaveLength(3);
      expect(cues[0].words[0].startSec).toBeGreaterThanOrEqual(1.7);
      expect(cues.map((cue) => cue.startSet === true)).toEqual([true, false, true, false]);
    }
  });

  it('writes a corrected word into the lyrics, keeps it on Re-align, and a new Music Video keeps the timing', async () => {
    await align(1);
    await editLine(0, { startSec: 1.7 });
    const before = await read();
    await editLine(1, { text: 'under neon lights' });
    expect((await getTrack(trackId)).lyrics).toBe(LYRICS.replace('nylon', 'neon'));

    expect(await importTrackLyrics('mv-1')).toMatchObject({ aligned: true });
    expect(mv.saved.lyricCues.map((cue) => [cue.text, cue.startSec])).toEqual(before.map((cue, i) => [i === 1 ? 'under neon lights' : cue.text, cue.startSec]));
    expect(mv.saved.lyricCues[3].words).toEqual(before[3].words);
    // The record shared with other machines refuses unknown cue fields.
    for (const cue of mv.saved.lyricCues) expect(musicVideoLyricCueSchema.safeParse(cue).error).toBeUndefined();

    await align(2);
    expect((await read()).map((cue) => cue.text)).toEqual(['walking home alone', 'under neon lights', 'ooh ooh', 'we stay till morning']);
    expect((await read())[0].startSec).toBe(1.7);
  });

  it('aligns a line fresh when its words changed in the lyrics', async () => {
    await align(1);
    await editLine(0, { startSec: 1.7 });
    await editLine(1, { startSec: 5.5 });
    const ids = (await read()).map((cue) => cue.id);
    await updateTrack(trackId, { lyrics: LYRICS.replace('under nylon lights', 'a whole new line') });
    const given = await align(2);
    expect(given[1]).toMatchObject({ text: 'a whole new line', startSec: null });
    const cues = await read();
    expect(cues[1]).toMatchObject({ text: 'a whole new line', startSec: 6 });
    expect(cues[1].startSet).toBeUndefined();
    expect(cues[1].id).not.toBe(ids[1]);
    expect(cues[0].startSec).toBe(1.7);
  });

  it('keeps a start set while an alignment runs, and drops a result whose lyrics changed meanwhile', async () => {
    await align(1);
    const during = (work) => {
      const run = aligner(3);
      return startTrackLyricAlign(trackId, { align: async (options) => { await work(); return run(options); } }).then(settled);
    };
    await during(() => editLine(3, { startSec: 14.5 }));
    expect((await read()).map((cue) => cue.startSec)).toEqual([3, 7, expect.any(Number), 14.5]);

    await during(() => editLine(1, { text: 'under neon lights' }));
    expect((await read())[1].text).toBe('under neon lights');
    expect((await getTrack(trackId)).lyrics).toContain('under neon lights');
  });

  it('keeps a corrected word and a hand-set start that were made on the same line from two panels', async () => {
    await align(1);
    const { id } = (await read())[1];
    await put({ line: { id, text: 'under neon lights' } });
    await put({ line: { id, startSec: 5.5 } });
    expect((await read())[1]).toMatchObject({ text: 'under neon lights', startSec: 5.5, startSet: true });
    expect((await getTrack(trackId)).lyrics).toContain('under neon lights');
    await put({ line: { id, text: 'under neon light' } });
    expect((await read())[1]).toMatchObject({ text: 'under neon light', startSec: 5.5, startSet: true });
    expect((await getTrack(trackId)).lyrics).toBe(LYRICS.replace('nylon lights', 'neon light'));
  });

  it('refuses an edit to a line the alignment replaced', async () => {
    await align(1);
    expect((await put({ line: { id: 'gone', text: 'x' } })).status).toBe(409);
    expect((await getTrack(trackId)).lyrics).toBe(LYRICS);
  });

  it('saves to the take it heard when another take becomes active during the run', async () => {
    await writeFile(join(PATHS.music, 'second.wav'), 'second bytes');
    const rows = JSON.parse(await readFile(join(PATHS.data, 'track-audio-intel.json'), 'utf8'));
    const own = [{ id: 'own', text: 'walking home alone', startSec: 2.2, endSec: 3, startSet: true }];
    await writeFile(join(PATHS.data, 'track-audio-intel.json'), JSON.stringify([...rows, {
      ...rows[0], audioFilename: 'second.wav', audioSha256: createHash('sha256').update('second bytes').digest('hex'),
      lyricCues: { cues: own, alignmentSource: 'mms-fa', audioFilename: 'second.wav' },
    }]));
    const takes = [['r1', 'take.wav'], ['r2', 'second.wav']].map(([id, audioFilename]) => ({ id, audioFilename }));
    await updateTrack(trackId, { renders: takes });
    const run = aligner(1);
    await startTrackLyricAlign(trackId, { align: async (options) => { await updateTrack(trackId, { audioFilename: 'second.wav' }); return run(options); } });
    await settled();
    expect((await getLyricCues(trackId, 'r2')).cues).toEqual(own);
    expect((await getLyricCues(trackId, 'r1')).cues.map((cue) => cue.text)).toHaveLength(4);
  });

  it.each([
    ['the next line from below', 1, 12, [3, 7, 11, 15], []],
    ['the line before from above', 1, 12, [13, 14, 18, 22], []],
    ['two lines after a hand-set first line', 0, 9.5, [1, 5, 9, 13], []],
    ['the lines before a hand-set last line', 3, 5.75, [1, 8, 9, 13], []],
    ['a line after one whose late word fills the room', 3, 5.75, [1, 5, 9, 13], [2]],
    ['a line with no room before the next one', 1, 12, [3, 7, 11, 12.1], [2]],
  ])('keeps the lyric order when a hand-set start is crossed: %s', async (_name, index, startSec, heard, flagged) => {
    await align(1);
    await editLine(index, { startSec });
    await align(heard);
    const cues = await read();
    expect(cues[index]).toMatchObject({ startSec, startSet: true });
    expect(cues.flatMap((cue, at) => (cue.startSec === null ? [at] : []))).toEqual(flagged);
    const timed = cues.filter((cue) => cue.startSec !== null);
    for (let i = 1; i < timed.length; i++) expect(timed[i].startSec).toBeGreaterThan(timed[i - 1].startSec);
    const words = timed.flatMap((cue) => cue.words ?? []);
    for (const [i, word] of words.entries()) {
      expect(Math.round((word.endSec - word.startSec) * 1000)).toBeGreaterThanOrEqual(50);
      if (i) expect(word.startSec).toBeGreaterThan(words[i - 1].startSec);
    }
    for (const format of ['lrc', 'srt']) {
      const { text } = await request(app).get(`/api/tracks/${trackId}/lyrics/export?format=${format}`);
      const exported = parseLyricCues(text).cues.map((cue) => cue.text);
      expect(exported).toEqual(timed.map((cue) => cue.text));
    }
  });

  it('splits a two-stamp LRC line so a corrected copy survives Re-align', async () => {
    await updateTrack(trackId, { lyrics: '[00:10.00][00:30.00]stay here\n[00:20.00]bye now' });
    await align(1);
    await editLine(2, { text: 'stay near' });
    expect((await getTrack(trackId)).lyrics).toBe('[00:10.00]stay here\n[00:30.00]stay near\n[00:20.00]bye now');
    await align(2);
    expect((await read()).map((cue) => [cue.text, cue.startSec])).toEqual([['stay here', 10], ['bye now', 20], ['stay near', 30]]);
  });

  it('refuses a correction the sheet would read as structure and changes nothing', async () => {
    await align(1);
    const cues = await read();
    const res = await put({ line: { id: cues[1].id, text: '[Bridge]' } });
    expect(res.status).toBe(422);
    expect((await getTrack(trackId)).lyrics).toBe(LYRICS);
    expect((await getLyricCues(trackId)).cues).toEqual(cues);
  });
});
