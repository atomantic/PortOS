/** Removing a time range from a Music Video through HTTP, with real ffmpeg cutting a short synthetic song. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

const ROOT = () => lazyTempDataRoot('mv-remove-range-');
vi.mock('../lib/paths.js', async (original) => makePathsProxy(await original(), { dataRoot: () => lazyTempDataRoot('mv-remove-range-') }));
vi.mock('../services/settings.js', () => ({ getSettings: vi.fn(async () => ({})) }));

const { findFfmpeg, probeVideoDuration } = await import('../lib/ffmpeg.js');
const { sha256File } = await import('../lib/fileCore.js');
const { default: musicVideoRoutes } = await import('./musicVideo/index.js');
const { default: trackRoutes } = await import('./tracks.js');
const store = await import('../services/musicVideo/projects/projects.js');
const tracks = await import('../services/tracks/index.js');
const storyboards = await import('../services/storyboards/index.js');
const { productionReviewBasis } = await import('../services/musicVideo/productionReview.js');
const { findStalePerformanceTakes } = await import('../services/musicVideo/performanceShot.js');
const { __setSongRevisionDepsForTests } = await import('../services/musicVideo/songRevision.js');
const { saveHistory } = await import('../services/videoGen/history.js');

const app = express();
app.use(express.json());
app.use('/api/music-video', musicVideoRoutes);
app.use('/api/tracks', trackRoutes);
app.use(errorMiddleware);

const FRAME = 1 / 24;
const ffmpeg = await findFfmpeg();
const music = (name = '') => join(ROOT(), 'music', name);
const libraryFiles = () => readdirSync(music()).sort();
async function send(method, path, body, status = 200) {
  const res = await request(app)[method](`/api/${path}`).send(body);
  expect(res.status, JSON.stringify(res.body)).toBe(status);
  return res.body;
}
const removeRange = (id, body, status) => send('post', `music-video/${id}/audio-timing/remove-range`, body, status);

const words = (text, startSec) => text.split(' ').map((w, i) => ({ w, startSec: startSec + i * 0.5, endSec: startSec + i * 0.5 + 0.5, conf: 'manual' }));
const line = (id, text, startSec) => ({ id, text, startSec, endSec: startSec + text.split(' ').length * 0.5, words: words(text, startSec) });
const ANALYSIS = { bpm: 121.5, tempoSource: 'manual', durationSec: 12, masterFilename: 'song.wav',
  beats: Array.from({ length: 24 }, (_, i) => i * 0.5), downbeats: [0, 2, 4, 6, 8, 10],
  sections: [{ label: 'Verse', startSec: 0, endSec: 6, labelSource: 'manual' }, { label: 'Chorus', startSec: 6, endSec: 12, labelSource: 'manual' }] };
// The range 4 to 6 s ends "b", holds all of "c" and cuts the front off "d".
const SPANS = { a: [0, 3], b: [3, 4.5], c: [4.5, 5.2], d: [5.2, 8], e: [8, 12] };
const scene = (sceneId, order) => ({ sceneId, order, label: `Shot ${sceneId}`, startSec: SPANS[sceneId][0], endSec: SPANS[sceneId][1],
  prompt: `Prompt ${sceneId}`, videoHistoryId: `clip-${sceneId}`, sectionIndex: SPANS[sceneId][0] < 5 ? 0 : 1, sectionLabel: SPANS[sceneId][0] < 5 ? 'Verse' : 'Chorus' });

let track;
async function seed(fields = {}, song = { trackId: track.id }) {
  const project = await store.createProject({ name: 'Example video', ...song });
  await store.mutateProjectRecord(project.id, (p) => ({ project: { ...p, status: 'ready', audioAnalysis: ANALYSIS, lyricTimingMasterFilename: 'song.wav',
    lyricCues: [line('l1', 'first example line', 1), line('l2', 'cut this one', 4.3), line('l3', 'last example line', 10)],
    audioLayers: [{ id: 'after', filename: 'layer.wav', label: 'After', startSec: 9, durationSec: 1, volume: 1, muted: false },
      { id: 'across', filename: 'layer.wav', label: 'Across', startSec: 3, durationSec: 5, volume: 1, muted: false }],
    scenes: Object.keys(SPANS).map(scene),
    productionReview: { draft: { lyricsMode: 'lyrics', storyboard: Object.keys(SPANS).map((id) => ({ id: `row-${id}`, sceneId: id, startSec: SPANS[id][0], endSec: SPANS[id][1], lyricCueIds: [] })) } },
    ...fields } }));
  return store.getProject(project.id);
}
const spans = (project) => Object.fromEntries(project.scenes.map((s) => [s.sceneId, [s.startSec, s.endSec]]));

describe.skipIf(!ffmpeg)('removing a time range from a Music Video', () => {
  beforeAll(async () => {
    mkdirSync(music(), { recursive: true });
    for (const [name, sec] of [['song.wav', 12], ['stem.wav', 12], ['layer.wav', 5]]) {
      execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', `sine=frequency=330:sample_rate=48000:duration=${sec}`, '-y', music(name)]);
    }
    await saveHistory(Object.keys(SPANS).map((id) => ({ id: `clip-${id}`, filename: `clip-${id}.mp4` })));
    track = await tracks.createTrack({ title: 'Example song', audioFilename: 'song.wav', durationSec: 12 });
  });
  afterAll(cleanupTempDataRoots);

  it('shortens the song and moves the shots, lyrics, layers, song map and storyboard with it', async () => {
    const before = await seed();
    const preview = await removeRange(before.id, { startSec: 4, endSec: 6, preview: true });
    expect(preview).toMatchObject({ removedSec: 2, newDurationSec: 10, canApply: true, blockers: [],
      lines: { removed: 1, trimmed: 0 }, layers: { moved: 1, removed: 0, split: 1 } });
    expect(preview.shots.map(({ sceneId, change }) => [sceneId, change])).toEqual([['b', 'trimmed'], ['c', 'removed'], ['d', 'trimmed'], ['e', 'moved']]);
    expect(await store.getProject(before.id)).toEqual(before);

    const { project, cut } = await removeRange(before.id, { startSec: 4, endSec: 6, basis: preview.basis });
    const song = project.audioAnalysis.masterFilename;
    expect(Math.abs(await probeVideoDuration(music(song)) - 10)).toBeLessThan(FRAME);
    expect(Math.abs(project.scenes.at(-1).endSec - 10)).toBeLessThan(FRAME);
    expect(Math.abs(project.lyricCues.at(-1).endSec - (before.lyricCues.at(-1).endSec - 2))).toBeLessThan(FRAME);

    expect(spans(project)).toEqual({ a: [0, 3], b: [3, 4], d: [4, 6], e: [6, 10] });
    // 0.8 s came off the front of "d", so its clip starts 0.8 s in; "b" lost its end only.
    expect(project.scenes.find((s) => s.sceneId === 'd').offsetFrames).toBe(Math.round(0.8 * 24));
    expect(project.scenes.find((s) => s.sceneId === 'b').offsetFrames ?? 0).toBe(0);
    expect(project.lyricCues.map(({ id }) => id)).toEqual(['l1', 'l3']);
    expect(project.lyricCues[1].words.map((w) => w.startSec)).toEqual([8, 8.5, 9]);

    const layers = project.audioLayers.map(({ startSec, inSec = 0, outSec = null }) => ({ startSec, inSec, outSec }));
    expect(layers).toEqual([{ startSec: 7, inSec: 0, outSec: null }, { startSec: 3, inSec: 0, outSec: 1 }, { startSec: 4, inSec: 3, outSec: null }]);

    expect(project.audioAnalysis).toMatchObject({ bpm: 121.5, tempoSource: 'manual', durationSec: 10, downbeats: [0, 2, 4, 6, 8] });
    expect(project.audioAnalysis.sections.map(({ label, startSec, endSec }) => [label, startSec, endSec])).toEqual([['Verse', 0, 4], ['Chorus', 4, 10]]);
    expect(project.scenes.map((s) => s.sectionLabel)).toEqual(['Verse', 'Verse', 'Chorus', 'Chorus']);
    expect(project.productionReview.draft.storyboard.map((row) => [row.sceneId, row.startSec, row.endSec])).toEqual(
      project.scenes.map((s) => [s.sceneId, s.startSec, s.endSec]));
    expect(cut.label).toBe('Before removing 0:04.0 to 0:06.0');
    // The receipt no longer copies the edit: the cut holds it.
    expect(project.audioTimingRevisions.at(-1)).not.toHaveProperty('before');

    const again = await removeRange(before.id, { startSec: 4, endSec: 6, basis: preview.basis });
    expect(again.alreadyApplied).toBe(true);
    expect(again.project.scenes).toEqual(project.scenes);
  });

  it('gives only this video the edited take, which cannot be deleted while the video plays it', async () => {
    const [edited, other] = [await seed(), await seed()];
    const takes = (await tracks.getTrack(track.id)).renders.length;
    const { project } = await removeRange(edited.id, { startSec: 4, endSec: 6 });
    const after = await tracks.getTrack(track.id);
    expect(after).toMatchObject({ audioFilename: 'song.wav', durationSec: 12 });
    expect(after.renders).toHaveLength(takes + 1);
    const take = after.renders.at(-1);
    expect(take).toMatchObject({ id: project.trackRenderId, title: 'Video edit', durationSec: 10 });
    const untouched = await store.getProject(other.id);
    expect(untouched.trackRenderId).toBeUndefined();
    expect([untouched.audioAnalysis.durationSec, untouched.scenes.at(-1).endSec]).toEqual([12, 12]);

    // Choosing another take on the track leaves the edited video's song alone.
    await send('post', `tracks/${track.id}/renders/${take.id}/select`, {});
    const { currentMasterFilename } = await import('../services/musicVideo/songAudio.js');
    expect(await currentMasterFilename(project)).toBe(take.audioFilename);
    await send('post', `tracks/${track.id}/renders/${after.renders[0].id}/select`, {});
    expect(await currentMasterFilename(project)).toBe(take.audioFilename);
    expect((await send('delete', `tracks/${track.id}/renders/${take.id}`, {}, 409)).code).toBe('TRACK_TAKE_IN_USE');

    // A copy of the video plays the same take, and choosing the track again goes back to its own song.
    const { cloneProject } = await import('../services/musicVideo/projects/projectFilmActions.js');
    expect((await cloneProject(edited.id, {})).trackRenderId).toBe(take.id);
    __setSongRevisionDepsForTests({ startRetime: async () => null });
    const back = await send('post', `music-video/${edited.id}/song-revision/track`, { trackId: track.id }, 201);
    __setSongRevisionDepsForTests();
    expect(await currentMasterFilename(back.project)).toBe('song.wav');
  });

  it('trims the tail and the start with the same call', async () => {
    const { id } = await seed();
    const tail = (await removeRange(id, { startSec: 9, endSec: 12 })).project;
    expect(spans(tail)).toMatchObject({ d: [5.2, 8], e: [8, 9] });
    expect(tail.lyricCues.map((cue) => cue.id)).toEqual(['l1', 'l2']);
    expect(Math.abs(await probeVideoDuration(music(tail.audioAnalysis.masterFilename)) - 9)).toBeLessThan(FRAME);
    const head = (await removeRange(id, { startSec: 0, endSec: 1 })).project;
    expect(spans(head)).toMatchObject({ a: [0, 2], e: [7, 8] });
    expect(head.scenes[0].offsetFrames).toBe(24);
    expect(Math.abs(await probeVideoDuration(music(head.audioAnalysis.masterFilename)) - 8)).toBeLessThan(FRAME);
  });

  it('cuts an uploaded song and its vocal stem into new files', async () => {
    const before = await seed({ vocalStemFilename: 'stem.wav', vocalStemMasterFilename: 'song.wav', vocalStemDerived: true, performanceConditioningSource: 'vocal-stem' },
      { uploadedAudioFilename: 'song.wav' });
    const { project } = await removeRange(before.id, { startSec: 4, endSec: 6 });
    expect(project.trackRenderId).toBeUndefined();
    expect(project.uploadedAudioFilename).not.toBe('song.wav');
    expect(project).toMatchObject({ vocalStemMasterFilename: project.uploadedAudioFilename, performanceConditioningSource: 'vocal-stem' });
    for (const name of [project.uploadedAudioFilename, project.vocalStemFilename]) expect(Math.abs(await probeVideoDuration(music(name)) - 10)).toBeLessThan(FRAME);
    expect(libraryFiles()).toEqual(expect.arrayContaining(['song.wav', 'stem.wav']));
  });

  it('keeps lip-sync takes in sync after the range and asks for a new one only where it was cut through', async () => {
    const sha256 = await sha256File(music('song.wav'));
    const sung = (sceneId, order, [startSec, endSec]) => ({ ...scene('a', order), sceneId, startSec, endSec, shotMode: 'performance', videoHistoryId: `clip-${sceneId}`,
      takes: [{ takeId: `take-${sceneId}`, kind: 'video', assetId: `clip-${sceneId}`, status: 'candidate', shotInstruction: { shotMode: 'performance',
        edit: { inSec: 0.5, outSec: 0.5 + endSec - startSec }, audioWindow: { startSec: startSec - 0.5, endSec }, songInterval: { startSec, endSec }, audio: { sha256 } } }] });
    const { id } = await seed({ audioLayers: [], scenes: [sung('a', 0, [1, 5]), sung('b', 1, [5, 9]), sung('c', 2, [9, 12])] });
    const preview = await removeRange(id, { startSec: 4, endSec: 6, preview: true });
    expect(preview.newTakes).toEqual([]);
    const { project } = await removeRange(id, { startSec: 4, endSec: 6 });
    const { resolveMasterAudioPath } = await import('../services/musicVideo/masterAudioPath.js');
    expect(await findStalePerformanceTakes(project, await resolveMasterAudioPath(project))).toEqual([]);
    expect((await removeRange(id, { startSec: 2, endSec: 3, preview: true })).newTakes).toEqual(['a']);
    const twice = (await removeRange(id, { startSec: 2, endSec: 3 })).project;
    expect(await findStalePerformanceTakes(twice, await resolveMasterAudioPath(twice))).toEqual([{ sceneId: 'a', reason: 'audio-changed' }]);
  });

  it('puts the whole edit back from its cut, with the hand-set tempo and the approval it had', async () => {
    const timed = {
      titleCard: { enabled: true, title: 'Example', startSec: 5, endSec: 8, outroStartSec: 9, outroEndSec: 11 },
      voiceOverLines: [{ id: 'vo-1', text: 'Spoken inside the range', voice: 'example:voice', startSec: 5 }, { id: 'vo-2', text: 'Spoken after it', voice: 'example:voice', startSec: 9 }],
      previz: { cuts: [{ id: 'cut-d', sceneId: 'd', startSec: 5.2, endSec: 8 }],
        tracks: [{ id: 'track-1', keys: [1, 5, 9].map((timeSec) => ({ id: `key-${timeSec}`, timeSec })) }] },
    };
    const before = await seed(timed);
    await store.mutateProjectRecord(before.id, (p) => {
      const basis = productionReviewBasis(p);
      return { project: { ...p, productionReview: { ...p.productionReview, approvals: { storyboard: { basis: basis.storyboard, shotsBasis: basis.storyboardShots } } } } };
    });
    const approved = (project) => project.productionReview.approvals.storyboard.basis === productionReviewBasis(project).storyboard;
    const { project: edited, cut } = await removeRange(before.id, { startSec: 4, endSec: 6 });
    expect(approved(edited)).toBe(true);
    expect(edited.voiceOverLines.map(({ id, startSec }) => [id, startSec])).toEqual([['vo-2', 7]]);
    expect(edited.previz.tracks[0].keys.map(({ timeSec }) => timeSec)).toEqual([1, 7]);
    const { project: restored, analysisError } = await send('post', `music-video/${before.id}/cuts/${cut.id}/restore`);
    expect(analysisError).toBeNull();
    expect(spans(restored)).toEqual(SPANS);
    expect(restored).toMatchObject(timed);
    expect(restored).toMatchObject({ status: 'ready', trackId: track.id, audioAnalysis: ANALYSIS, audioTimingRevisions: [] });
    expect(restored.trackRenderId ?? null).toBeNull();
    // A cut on the edited song brings that song back too.
    const { cuts } = await send('get', `music-video/${before.id}/cuts`);
    const back = await send('post', `music-video/${before.id}/cuts/${cuts[0].id}/restore`);
    expect(back.project.trackRenderId).toBe(edited.trackRenderId);
    expect(back.project.audioAnalysis).toEqual(edited.audioAnalysis);
  });

  it('moves the panels of a storyboard that times the shots', async () => {
    const panels = Object.entries(SPANS).map(([id, [start, end]]) => ({ id: `panel-${id}`, action: `Panel ${id}`, seconds: Math.round((end - start) * 100) / 100 }));
    const board = await storyboards.createStoryboard({ name: 'Example board' }, { beats: [{ title: 'Beat', panels }] });
    const { id } = await seed({ storyboardId: board.id, storyboardSync: true, scenes: Object.keys(SPANS).map((key, i) => ({ ...scene(key, i), panelId: `panel-${key}` })) });
    await removeRange(id, { startSec: 4, endSec: 6 });
    const after = await storyboards.getStoryboard(board.id);
    expect(after.beats.flatMap((beat) => beat.panels).map((panel) => [panel.id, panel.seconds])).toEqual([['panel-a', 3], ['panel-b', 1], ['panel-d', 2], ['panel-e', 4]]);
    expect(spans(await store.getProject(id))).toEqual({ a: [0, 3], b: [3, 4], d: [4, 6], e: [6, 10] });
  });

  it('refuses a range it cannot remove and leaves no file or take behind', async () => {
    const { id } = await seed();
    const [files, takes] = [libraryFiles(), (await tracks.getTrack(track.id)).renders.length];
    await removeRange(id, { startSec: 0, endSec: 12 }, 400);
    await removeRange(id, { startSec: 6, endSec: 6 }, 400);
    await removeRange(id, { startSec: 13, endSec: 14 }, 400);
    const { basis } = await removeRange(id, { startSec: 4, endSec: 6, preview: true });
    await store.updateProject(id, { name: 'Changed since' });
    await removeRange(id, { startSec: 4, endSec: 6, basis }, 409);
    // A failure after the song was made: the edit is over the audio layer limit.
    const { getSettings } = await import('../services/settings.js');
    getSettings.mockResolvedValue({ videoAudioTrackLimit: 1 });
    await removeRange(id, { startSec: 4, endSec: 6 }, 422);
    getSettings.mockResolvedValue({});
    expect(libraryFiles()).toEqual(files);
    expect((await tracks.getTrack(track.id)).renders).toHaveLength(takes);
    expect(spans(await store.getProject(id))).toEqual(SPANS);
    await store.mutateProjectRecord(id, (p) => ({ project: { ...p, composition: { mode: 'document' } } }));
    expect((await removeRange(id, { startSec: 4, endSec: 6, preview: true })).canApply).toBe(false);
  });
});
