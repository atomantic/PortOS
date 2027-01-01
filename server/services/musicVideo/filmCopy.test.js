import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy, mockNoPeers, mockNoPeerSync, mockTestIdentity } from '../../lib/mockPathsDataRoot.js';

vi.mock('../../lib/paths.js', async original => makePathsProxy(await original(), { dataRoot: () => lazyTempDataRoot('mv-film-copy-') }));
vi.mock('../instances.js', () => mockNoPeers());
vi.mock('../sharing/peerSync.js', () => mockNoPeerSync());
vi.mock('../instanceIdentity.js', () => mockTestIdentity());
vi.mock('../sharing/recordEvents.js', () => ({ emitRecordUpdated: vi.fn(), emitRecordDeleted: vi.fn(), autoSubscribeRecordToAllPeers: vi.fn(async () => {}) }));
vi.mock('./statsOutro.js', () => ({ renderStatsOutroClip: vi.fn(async ({ project, outputPath }) => {
  await writeFile(outputPath, 'rendered credits');
  return project.creditsOutro.durationSec;
}) }));

const { PATHS } = await import('../../lib/fileUtils.js');
const { findFfmpeg } = await import('../../lib/ffmpeg.js');
const ffmpeg = await findFfmpeg();
const { filmDefaultTake, filmScript } = await import('../../lib/film/filmScript.js');
const { readHistorySnapshot, saveHistory } = await import('../videoGen/history.js');
const { renderStatsOutroClip } = await import('./statsOutro.js');
const { emitRecordUpdated, autoSubscribeRecordToAllPeers } = await import('../sharing/recordEvents.js');
const { getWorkWithBody, updateWork, deleteWork, saveDraftBody, countWorks } = await import('../writersRoom/local.js');
const { readDraftFile } = await import('../writersRoom/workManifest.js');
const { filmChapterCutPlan } = await import('../writersRoom/filmChapterCut.js');
const { createFilmCopy, previewFilmCopy } = await import('./filmCopy.js');
const { imageTreatmentDefaults } = await import('../../lib/musicVideo/musicVideoImageTreatments.js');
const file = join(PATHS.data, 'music-video-projects.json');
const records = [
  { id: 'upload-1234aaaa', filename: 'lead.mp4', durationSec: 2 },
  { id: 'upload-1234bbbb', filename: 'train.mp4', durationSec: 3.3 },
  { id: 'upload-1234cccc', filename: 'arrive.mp4', durationSec: 2.7 },
  { id: 'upload-1234dddd', filename: 'still.mp4', durationSec: 1.9 },
];
const save = project => writeFile(file, JSON.stringify([project]));
let index = 0;
let project;
beforeEach(async () => {
  vi.clearAllMocks();
  project = {
    id: 'mv-test-' + ++index, name: 'Rail journey', uploadedAudioFilename: 'song.wav', audioAnalysis: { durationSec: 7.914 },
    scenes: [
      { sceneId: 'depart', preMusic: { durationSec: 2 }, videoHistoryId: records[0].id },
      { sceneId: 'train', startSec: 0, endSec: 3.31, videoHistoryId: records[1].id },
      { sceneId: 'arrive', startSec: 3.31, endSec: 6, videoHistoryId: records[2].id },
      { sceneId: 'wait', startSec: 6, endSec: 7.914, videoHistoryId: records[3].id },
    ],
  };
  for (const root of [PATHS.music, PATHS.videos]) await mkdir(root, { recursive: true });
  await writeFile(join(PATHS.music, project.uploadedAudioFilename), 'original song');
  for (const entry of records) await writeFile(join(PATHS.videos, entry.filename), entry.filename);
  await saveHistory(records);
  await save(project);
});
afterAll(cleanupTempDataRoots);

describe('Music Video Film publication', () => {
  it('previews without writes and creates one independent, editable screenplay and a restorable snapshot', async () => {
    project.creditsOutro = { enabled: true, title: 'Rail journey', durationSec: 5 };
    await save(project);
    const before = await readFile(file);
    const count = await countWorks();
    const info = await previewFilmCopy(project.id);
    expect(info).toMatchObject({ blockers: [], filmId: null, songStartSec: 2, durationSec: 14.914, shotCount: 4, creditsSec: 5 });
    expect(await countWorks()).toBe(count);
    expect(renderStatsOutroClip).not.toHaveBeenCalled();
    const [copy, retry] = await Promise.all([createFilmCopy(project.id, info.revision), createFilmCopy(project.id, info.revision)]);
    expect(copy.created).toBe(true);
    expect(retry).toEqual({ ...copy, created: false });
    expect(await countWorks()).toBe(count + 1);
    expect(renderStatsOutroClip).toHaveBeenCalledTimes(1);
    expect(autoSubscribeRecordToAllPeers).toHaveBeenCalledTimes(1);
    expect(emitRecordUpdated).not.toHaveBeenCalledWith('musicVideoProject', project.id);
    expect(await readFile(file)).toEqual(before);
    const { manifest, body, textPending } = await getWorkWithBody(copy.filmId);
    expect(textPending).toBe(false);
    expect(manifest).toMatchObject({ kind: 'screenplay', musicVideoSource: { projectId: project.id, revision: info.revision } });
    expect(manifest.drafts).toHaveLength(2);
    const [original, active] = manifest.drafts;
    expect(active.createdFromVersionId).toBe(original.id);
    expect(active.id).toBe(copy.draftVersionId);
    expect(active.film.runtimeSec).toBe(14.914);
    const script = filmScript(body);
    expect(script.scenes.at(-1).heading).toBe('Credits');
    expect(script.scenes.at(-1).creditsCard.credits.title).toBe('Rail journey');
    expect(script.scenes.map(shot => shot.startSec)).toEqual([0, 2, 5.31, 8, 9.914]);
    const cut = filmChapterCutPlan(manifest, body, { draftId: active.id, contentHash: active.contentHash,
      soundtrackRevision: active.soundtrack.revision, finishingRevision: active.finishing.revision }, await readHistorySnapshot());
    expect(cut.segments).toHaveLength(5);
    expect(cut.segments.map(entry => entry.holdSec ?? 0)).toEqual([0, 0.01, 0, 0.014, 0]);
    expect(cut.audio.tracks).toEqual([expect.objectContaining({ assetFile: 'song.wav', startSec: 2, durationSec: 7.914 })]);
    await saveDraftBody(copy.filmId, body + '\nA new scene.', { baseDraft: { id: active.id, contentHash: active.contentHash } });
    await updateWork(copy.filmId, { title: 'Independent title' });
    expect(await readDraftFile(copy.filmId, original.id)).toBe(body);
    expect(await previewFilmCopy(project.id)).toMatchObject({ filmId: copy.filmId, title: 'Independent title' });
    expect((await getWorkWithBody(copy.filmId)).body).toContain('A new scene.');
    expect(await readFile(file)).toEqual(before);
  });

  it.skipIf(!ffmpeg)('files an opening effect and preserves the audio upload when its source is removed', async () => {
    project.scenes[0].preMusic.layers = [{ effect: 'play-button', atSec: 0.3, sourceInSec: 0.1, durationSec: 0.2 }];
    project.audioLayers = [{ id: 'speaker', startSec: 1, filename: 'announcement.wav', durationSec: 2, volume: 0.5 }];
    const source = join(PATHS.music, 'announcement.wav');
    await writeFile(source, 'uploaded speech');
    await save(project);
    const info = await previewFilmCopy(project.id);
    const copy = await createFilmCopy(project.id, info.revision);
    const { manifest } = await getWorkWithBody(copy.filmId);
    const [, uploaded, effect] = manifest.drafts[1].soundtrack.tracks;
    await unlink(source);
    expect(await readFile(join(PATHS.music, uploaded.filename), 'utf8')).toBe('uploaded speech');
    expect(uploaded).toMatchObject({ anchorShotId: 'train', offsetSec: 1, gain: 0.5 });
    expect(effect).toMatchObject({ anchorShotId: 'depart', offsetSec: 0.3, endSec: 0.2 });
    expect((await readFile(join(PATHS.music, effect.filename))).subarray(0, 4).toString()).toBe('RIFF');
  });

  it('saves picked references and the end frame on the copied shot, leaving out a pick whose file is gone', async () => {
    for (const root of [PATHS.images, PATHS.imageRefs]) await mkdir(root, { recursive: true });
    for (const name of ['copy-start.png', 'copy-end.png', 'copy-hero.png']) await writeFile(join(PATHS.images, name), name);
    await writeFile(join(PATHS.imageRefs, 'copy-set.png'), 'set');
    project.visualSpec = { references: [
      { id: 'hero', imageId: 'copy-hero.png', role: 'character', label: 'Hero' },
      { id: 'set', imageId: 'copy-set.png', role: 'set', label: 'Station' },
      { id: 'gone', imageId: 'copy-gone.png', role: 'prop', label: 'Case' },
    ] };
    Object.assign(project.scenes[1], { referenceImageId: 'copy-start.png', endImageId: 'copy-end.png',
      frameReferenceIds: ['set', 'hero', 'gone'] });
    await save(project);
    const info = await previewFilmCopy(project.id);
    expect(info.blockers).toEqual([]);
    expect(info.warnings).toContain('Some picked reference images are unavailable and are left out.');
    const copy = await createFilmCopy(project.id, info.revision);
    const { manifest } = await getWorkWithBody(copy.filmId);
    expect(manifest.drafts[1].finishing.shots.train).toMatchObject({ endFrame: 'copy-end.png', frameReferences: [
      { filename: 'copy-set.png', name: 'Station', role: 'set' }, { filename: 'copy-hero.png', name: 'Hero', role: 'character' }] });
    expect(manifest.drafts[1].finishing.shots.train.clipReferences).toBeUndefined();
  });

  it('saves a centred crop on a clip of another shape, as Music Video zoomed it', async () => {
    await saveHistory(records.map((entry, i) => ({ ...entry, width: i === 1 ? 768 : 1280, height: i === 1 ? 512 : 720 })));
    const info = await previewFilmCopy(project.id);
    const copy = await createFilmCopy(project.id, info.revision);
    const { manifest } = await getWorkWithBody(copy.filmId);
    const { shots } = manifest.drafts[1].finishing;
    expect(shots.train.framing).toEqual({ fit: 'crop', x: 50, y: 50 });
    expect(shots.arrive?.framing).toBeUndefined();
  });

  it('saves a centred crop on a still of another shape, reading its size from the file', async () => {
    await mkdir(PATHS.images, { recursive: true });
    for (const [scene, name, width, height] of [[1, 'copy-photo-wide.png', 320, 180], [2, 'copy-photo-tall.png', 180, 320]]) {
      await sharp({ create: { width, height, channels: 3, background: '#223344' } }).png().toFile(join(PATHS.images, name));
      Object.assign(project.scenes[scene], { visualLayer: 'still', referenceImageId: name, videoHistoryId: undefined });
    }
    project.composition = { mode: 'composed' };
    await save(project);
    const info = await previewFilmCopy(project.id);
    const copy = await createFilmCopy(project.id, info.revision);
    const { manifest } = await getWorkWithBody(copy.filmId);
    const { shots } = manifest.drafts[1].finishing;
    expect(shots.train?.framing).toBeUndefined();
    expect(shots.arrive.framing).toEqual({ fit: 'crop', x: 50, y: 50 });
  });

  it('files a date-stamped still as the selected take, keeping the plain still', async () => {
    await mkdir(PATHS.images, { recursive: true });
    const plain = await sharp({ create: { width: 320, height: 180, channels: 3, background: '#223344' } }).png().toBuffer();
    const photos = ['copy-photo.png', 'copy-last.png'];
    for (const name of photos) await writeFile(join(PATHS.images, name), plain);
    project.composition = { mode: 'composed' };
    project.assetMarks = { 'image:copy-photo.png': 'good' };
    Object.assign(project.scenes[1], { visualLayer: 'still', referenceImageId: photos[0], endImageId: photos[1], videoHistoryId: undefined,
      imageTreatments: photos.map(name => ({ ...imageTreatmentDefaults('quartz', name), date: '1985-06-01' })) });
    await save(project);
    const info = await previewFilmCopy(project.id);
    const copy = await createFilmCopy(project.id, info.revision);
    const { manifest, body } = await getWorkWithBody(copy.filmId);
    const shot = filmScript(body).scenes[1];
    const [stamped, kept, stampedEnd] = shot.takes.map(take => take.filename);
    expect(manifest.drafts[1].finishing.shots.train.endFrame).toBe(stampedEnd);
    expect(manifest.filmIngredientRatings).toMatchObject({ [stamped]: 'good', [kept]: 'good' });
    expect(JSON.stringify(manifest) + body).not.toContain('mv-stamp');
    expect(kept).toBe('copy-photo.png');
    expect(filmDefaultTake(shot).filename).toBe(stamped);
    expect(await readFile(join(PATHS.images, stamped))).not.toEqual(plain);
    expect(await readFile(join(PATHS.images, kept))).toEqual(plain);
  });

  it('blocks changed media, incomplete sources and stale revisions without creating a work', async () => {
    const count = await countWorks();
    const preview = await previewFilmCopy(project.id);
    await unlink(join(PATHS.videos, records[0].filename));
    const missing = await previewFilmCopy(project.id);
    expect(missing.blockers[0]).toContain('shot 1');
    await expect(createFilmCopy(project.id, preview.revision)).rejects.toMatchObject({ status: 409 });
    await expect(createFilmCopy(project.id, missing.revision)).rejects.toMatchObject({ status: 422 });
    await expect(previewFilmCopy('not-present')).rejects.toMatchObject({ status: 404 });
    expect(await countWorks()).toBe(count);
  });

  it('checks again after preparing credits and discards staging if the source changed during the render', async () => {
    project.creditsOutro = { enabled: true, title: 'Last page', durationSec: 5 };
    await save(project);
    const info = await previewFilmCopy(project.id);
    const count = await countWorks();
    renderStatsOutroClip.mockImplementationOnce(async ({ outputPath }) => {
      await writeFile(outputPath, 'unpublished credits');
      await save({ ...project, name: 'Edited during render' });
      return 5;
    });
    await expect(createFilmCopy(project.id, info.revision)).rejects.toMatchObject({ code: 'MUSIC_VIDEO_FILM_CHANGED' });
    expect(await countWorks()).toBe(count);
    expect(await readHistorySnapshot()).toEqual(records);
  });

  it('guards a removed Film against retries and never resurrects it', async () => {
    const info = await previewFilmCopy(project.id);
    const copy = await createFilmCopy(project.id, info.revision);
    await deleteWork(copy.filmId);
    const blocked = await previewFilmCopy(project.id);
    expect(blocked.filmId).toBeNull();
    expect(blocked.blockers[0]).toContain('deleted Film');
    await expect(createFilmCopy(project.id, info.revision)).rejects.toMatchObject({ status: 422 });
  });
});
