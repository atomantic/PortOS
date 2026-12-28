import { afterAll, describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, readdir, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../../lib/mockPathsDataRoot.js';

const ROOT = () => lazyTempDataRoot('portos-film-follow-');
const isolated = { dataRoot: ROOT };
vi.mock('../../lib/paths.js', async importOriginal => makePathsProxy(await importOriginal(), isolated));
vi.mock('../../lib/fileUtils.js', async importOriginal => makePathsProxy(await importOriginal(), isolated));
vi.mock('../../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: async () => [] }));
vi.mock('../../services/videoGen/history.js', async importOriginal => {
  const readHistory = async () => [{ id: 'upload-dddd4444', filename: 'hum.mp4', numFrames: 48, fps: 24 }];
  return { ...await importOriginal(), loadHistory: readHistory, readHistorySnapshot: readHistory };
});

const { default: router } = await import('../writersRoom.js');
const { default: tracksRouter } = await import('../tracks.js');
const { buildFfmpegArgs, getProject, listProjects, resolveTimeline } = await import('../../services/videoTimeline/local.js');
const { pruneFollowShotsFiles } = await import('../../services/writersRoom/film/followShotsBuild.js');
const { findFfmpeg, runFfmpegProcess } = await import('../../lib/ffmpeg.js');
const app = express();
app.use(express.json());
app.use('/api/writers-room', router);
app.use('/api/tracks', tracksRouter);
app.use(errorMiddleware);
const ffmpeg = await findFfmpeg();
afterAll(cleanupTempDataRoots);

const music = (...name) => join(ROOT(), 'music', ...name);
const run = async (args, onStdout) => {
  const made = await runFfmpegProcess({ bin: ffmpeg, args: ['-v', 'error', '-y', ...args], onStdout });
  expect(made, args.join(' ')).toMatchObject({ ok: true });
};
const TONES = { a: 440, b: 1000, c: 1800 };
const LENGTHS = { a: 1.2, b: 0.8, c: 1 };
const script = (ids, lengths = LENGTHS) => `INT. ROOM\n${ids.map(id => `[[SHOT ${id} ${lengths[id] ?? 1}s]]\n[[TAKE still.png]]\nLine ${id}.`).join('\n')}`;

// One sound with a different tone under each shot.
async function media() {
  await Promise.all(['images', 'music', 'videos'].map(dir => mkdir(join(ROOT(), dir), { recursive: true })));
  await run(['-f', 'lavfi', '-i', 'color=gray:size=160x90', '-frames:v', '1', join(ROOT(), 'images', 'still.png')]);
  const ids = Object.keys(TONES);
  await run([...ids.flatMap(id => ['-f', 'lavfi', '-i', `sine=frequency=${TONES[id]}:sample_rate=48000:duration=${LENGTHS[id]}`]),
    '-filter_complex', `${ids.map((_, index) => `[${index}:a]`).join('')}concat=n=${ids.length}:v=0:a=1[out]`, '-map', '[out]', music('tones.wav')]);
}

async function film(ids = ['a', 'b', 'c']) {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example Film', kind: 'screenplay' })).body;
  const base = `/api/writers-room/works/${work.id}`;
  const active = async () => {
    const read = (await request(app).get(base)).body;
    return read.drafts.find(draft => draft.id === read.activeDraftVersionId);
  };
  const save = body => request(app).put(`${base}/draft`).send({ body });
  await save(script(ids));
  const bind = async tracks => {
    const draft = await active();
    return request(app).put(`${base}/versions/${draft.id}/soundtrack`).send({ baseRevision: draft.soundtrack?.revision ?? null, tracks });
  };
  const input = async () => {
    const draft = await active();
    return { draftId: draft.id, contentHash: draft.contentHash, soundtrackRevision: draft.soundtrack?.revision ?? null, finishingRevision: draft.finishing?.revision ?? null };
  };
  return {
    base, active, save, bind, input,
    cut: async () => request(app).post(`${base}/film-chapter-cut`).send({ target: 'film', ...await input() }),
    rehearse: async () => (await request(app).post(`${base}/versions/${(await active()).id}/soundtrack/follow-shots`)).body.tracks,
  };
}

async function samples(path, from, sec) {
  const chunks = [];
  await run(['-i', path, '-vn', '-ac', '1', '-ar', '8000', '-f', 'f32le', 'pipe:1'], chunk => chunks.push(chunk));
  const all = Buffer.concat(chunks);
  return Array.from({ length: Math.round(sec * 8000) }, (_, index) => all.readFloatLE((Math.round(from * 8000) + index) * 4));
}
const rms = pcm => Math.sqrt(pcm.reduce((sum, value) => sum + value * value, 0) / pcm.length);
/** The shot whose tone is loudest in this window, or null when it is silent. */
async function toneAt(path, from, sec) {
  const pcm = await samples(path, from, sec);
  if (rms(pcm) < 0.001) return null;
  const level = hz => Math.hypot(...[Math.cos, Math.sin].map(wave => pcm.reduce((sum, value, index) => sum + value * wave(2 * Math.PI * hz * index / 8000), 0)));
  return Object.keys(TONES).sort((left, right) => level(TONES[right]) - level(TONES[left]))[0];
}
// The filter graph a render runs, without the job queue around it.
async function render(projectId, name) {
  const out = join(ROOT(), name);
  await run(buildFfmpegArgs(await resolveTimeline(await getProject(projectId)), out).args);
  return out;
}
const follow = { role: 'effects', filename: 'tones.wav', label: 'Tones', followShots: {} };

describe.skipIf(!ffmpeg)('Film Follow shots', () => {
  it('plays each shot\'s own sound under it after a swap, from the same file in rehearsal and the cut', async () => {
    await media();
    const source = await readFile(music('tones.wav'));
    const { save, bind, cut, rehearse, active } = await film();
    const bound = await bind([follow]);
    expect(bound.status, JSON.stringify(bound.body)).toBe(200);
    expect(bound.body.tracks[0].followShots.pieces).toEqual([
      { shotId: 'a', inSec: 0, durationSec: 1.2, clipStartSec: 0, take: 'still.png' },
      { shotId: 'b', inSec: 1.2, durationSec: 0.8, clipStartSec: 0, take: 'still.png' },
      { shotId: 'c', inSec: 2, durationSec: 1, clipStartSec: 0, take: 'still.png' },
    ]);

    await save(script(['b', 'a', 'new', 'c']));
    const [played] = await rehearse();
    expect(played).toMatchObject({ key: 'effects', layout: { durationSec: 4, silentShotIds: ['new'] } });
    const prepared = await cut();
    expect(prepared.status, JSON.stringify(prepared.body)).toBe(201);
    expect(prepared.body.audio.tracks).toEqual([expect.objectContaining({ assetKind: 'music', assetFile: played.filename, startSec: 0, offsetSec: 0, durationSec: 4 })]);

    const out = await render(prepared.body.id, 'swapped.mp4');
    // Each window reaches from just inside its shot's cut to just before the crossfade into the next.
    expect(await Promise.all([[0.02, 0.7], [0.82, 1.1], [2.05, 0.85], [3.02, 0.9]].map(window => toneAt(out, ...window)))).toEqual(['b', 'a', null, 'c']);
    // The incoming sound is already whole at its cut: the crossfade lies in the 30 ms before it.
    const built = music(played.filename);
    expect(rms(await samples(built, 0.8, 0.02)) / rms(await samples(built, 1.2, 0.2))).toBeGreaterThan(0.95);
    expect(rms(await samples(built, 0.77, 0.03))).toBeGreaterThan(0.05);

    // The source is never rewritten, and only it is a library track.
    expect((await readFile(music('tones.wav'))).equals(source)).toBe(true);
    expect((await request(app).get('/api/tracks/library')).body.tracks.map(track => track.filename)).toEqual(['tones.wav']);
    expect((await active()).soundtrack.tracks[0].filename).toBe('tones.wav');
  });

  it('keeps each version\'s own layout, and reuses the file of a layout built before', async () => {
    await media();
    const { base, save, bind, rehearse, active } = await film();
    await bind([follow]);
    const first = await active();
    const [before] = await rehearse();
    await request(app).post(`${base}/versions`).send({});
    expect((await active()).soundtrack.tracks[0].followShots).toEqual(first.soundtrack.tracks[0].followShots);
    await save(script(['c', 'b', 'a']));
    const [after] = await rehearse();
    expect(after.filename).not.toBe(before.filename);
    expect(await toneAt(music(after.filename), 0.02, 0.9)).toBe('c');
    const made = (await stat(music(before.filename))).ino;
    await request(app).patch(`${base}/versions/${first.id}`);
    expect((await rehearse())[0].filename).toBe(before.filename);
    expect((await stat(music(before.filename))).ino).toBe(made);
    expect(await toneAt(music(before.filename), 0.02, 0.9)).toBe('a');
    expect((await readdir(music())).filter(name => name.startsWith('.'))).toEqual([]);
  });

  it('builds after a script save without being asked', async () => {
    await media();
    const { save, bind } = await film(['a', 'c']);
    await bind([{ ...follow, label: 'Unattended' }]);
    const files = async () => (await readdir(music())).filter(name => name.startsWith('film-follow-')).length;
    await vi.waitFor(async () => expect(await files()).toBeGreaterThan(0));
    const count = await files();
    await save(script(['c', 'a'], { a: 0.9, c: 0.7 }));
    await vi.waitFor(async () => expect(await files()).toBe(count + 1));
  });

  it('refuses the cut with the build\'s message, and never prepares it with other sound', async () => {
    await media();
    const { bind, cut, rehearse } = await film();
    await writeFile(music('broken.wav'), 'not audio');
    const broken = { ...follow, filename: 'broken.wav', label: 'Broken mix' };
    expect((await bind([broken])).status).toBe(200);
    const projects = (await listProjects()).length;
    const refused = await cut();
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({ code: 'FILM_FOLLOW_SHOTS_BUILD', error: expect.stringContaining('from Broken mix:') });
    expect(await listProjects()).toHaveLength(projects);
    expect((await rehearse())[0]).toMatchObject({ key: 'effects', error: refused.body.error });
    // A muted track is not in the cut, so it cannot stop it.
    await bind([{ ...broken, muted: true }]);
    expect((await cut()).body.audio.tracks).toEqual([]);
  });

  it('replaces the built sound when a cut is updated, and keeps files a cut uses from being removed', async () => {
    await media();
    const { base, save, bind, cut, input, rehearse } = await film();
    await bind([follow]);
    const { body: made } = await cut();
    await save(script(['b', 'a', 'c']));
    const update = async (updatedAt) => (await request(app).post(`${base}/film-cuts/${made.id}/update`).send({ ...await input(), expectedUpdatedAt: updatedAt })).body.project;
    const updated = await update(made.updatedAt);
    const [{ filename }] = await rehearse();
    expect(updated.audio.tracks.map(track => track.assetFile)).toEqual([filename]);

    const old = new Date(Date.now() - 4 * 24 * 60 * 60_000);
    const previous = made.audio.tracks[0].assetFile;
    for (const name of [filename, previous, 'tones.wav']) await utimes(music(name), old, old);
    await pruneFollowShotsFiles();
    const left = await readdir(music());
    expect(left).toEqual(expect.arrayContaining([filename, 'tones.wav']));
    expect(left).not.toContain(previous);

    // Turned off, the uploaded file plays again and the built one leaves the cut.
    await bind([{ ...follow, followShots: undefined }]);
    expect((await update(updated.updatedAt)).audio.tracks.map(track => track.assetFile)).toEqual(['tones.wav']);
  });

  it('follows only stems of a script whose shots are all marked', async () => {
    await media();
    const { save, bind } = await film();
    for (const wrong of [{ role: 'master' }, { role: 'effects', id: 'cue', anchorShotId: 'a' }]) {
      expect((await bind([{ ...follow, ...wrong }])).status).toBe(400);
    }
    await save('INT. ROOM\nOne.\n\nEXT. FIELD\nTwo.');
    const refused = await bind([follow]);
    expect(refused.status).toBe(422);
    expect(refused.body.error).toContain('[[SHOT]]');
  });

  it('plays a clip set to 300% three times as loud in the cut', async () => {
    await media();
    await run(['-f', 'lavfi', '-i', 'color=gray:size=160x90:rate=24', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-af', 'volume=0.5', '-t', '2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', join(ROOT(), 'videos', 'hum.mp4')]);
    const { base, save, active, cut } = await film();
    await save('INT. ROOM\n[[SHOT a 1s]]\n[[TAKE hum.mp4]]\nHum.');
    const levels = [];
    for (const clipVolume of [1, 3]) {
      const draft = await active();
      const saved = await request(app).put(`${base}/versions/${draft.id}/finishing`).send({ baseRevision: draft.finishing?.revision ?? null, shots: { a: { clipVolume } } });
      expect(saved.body.shots.a.clipVolume).toBe(clipVolume);
      const { body: prepared } = await cut();
      expect(prepared.segments[0].volume).toBe(clipVolume);
      levels.push(rms(await samples(await render(prepared.id, `hum-${clipVolume}.mp4`), 0.2, 0.6)));
    }
    expect(levels[1] / levels[0]).toBeCloseTo(3, 1);
  });
});
