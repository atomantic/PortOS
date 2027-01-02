/**
 * Versions of a shot's code and drawing a shot from it, through the real router, the code store, the
 * file-backed project store and a real command. The command writes the state of the code it was run with
 * into its valid movie's metadata, so a test can read off which files drew a clip.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

const ROOT = () => lazyTempDataRoot('mv-shot-code-render-test-');
vi.mock('../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: ROOT }));
vi.mock('../services/auth.js', async (importOriginal) => ({
  ...(await importOriginal()),
  isAuthEnabled: vi.fn(async () => false),
}));
vi.mock('../services/settings.js', () => ({
  settingsEvents: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
  getSettings: vi.fn(async () => ({})),
  updateSettingsWith: vi.fn(async (mutate) => mutate({})),
}));
const execution = vi.hoisted(() => ({ executionMode: 'trusted-local' }));
vi.mock('../services/codeAnimation/execution.js', () => ({ getCodeAnimationExecution: async () => execution }));
const trashed = vi.hoisted(() => vi.fn(async (files) => { for (const file of files) if (file) rmSync(file, { force: true }); }));
vi.mock('../lib/trashFiles.js', async (importOriginal) => ({ ...(await importOriginal()), trashFiles: trashed }));

const { findFfmpeg, findFfprobe } = await import('../lib/ffmpeg.js');
const [ffmpeg, ffprobe] = await Promise.all([findFfmpeg(), findFfprobe()]);
const MEDIA_READY = Boolean(ffmpeg && ffprobe);
// CI provisions the media tools; a missing installation must not turn these
// route regressions into silently skipped required checks.
if (process.env.CI && !MEDIA_READY) throw new Error('Shot-code route fixtures require FFmpeg and FFprobe in CI');
const WRITE_MOVIE = `import { execFileSync } from 'node:child_process';
export function movie(path, text, duration = 2) {
  execFileSync(${JSON.stringify(ffmpeg)}, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=32x32:r=24', '-t', String(duration), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-metadata', 'comment=' + text, '-y', path]);
}
`;
const { authGate, hostControlRouteGate } = await import('../services/authGate.js');
const { default: musicVideoRoutes } = await import('./musicVideo/index.js');
const projects = await import('../services/musicVideo/projects/projects.js');
const { musicVideoEvents } = await import('../services/musicVideo/events.js');

const appFor = (address) => {
  const instance = express();
  instance.use((req, _res, next) => {
    Object.defineProperty(req.socket, 'remoteAddress', { value: address });
    next();
  });
  instance.use(authGate, hostControlRouteGate, express.json());
  instance.use('/api/music-video', musicVideoRoutes);
  instance.use(errorMiddleware);
  return instance;
};
const app = appFor('127.0.0.1');

const DRAW = `import { readFileSync, writeFileSync } from 'node:fs';
import { ink } from './engine/ink.mjs';
import { movie as writeMovie } from './write-movie.mjs';
const [movie, start, end] = process.argv.slice(2);
const shape = readFileSync('scenes/s1/shape.txt', 'utf8');
if (shape === 'broken') { console.log('1/4'); console.error('The shape is broken'); process.exit(3); }
if (shape === 'forgetful') process.exit(0);
if (shape === 'empty') { writeFileSync(movie, ''); process.exit(0); }
if (shape === 'corrupt') { writeFileSync(movie, '0000ftypisom invalid'); process.exit(0); }
if (shape === 'endless') { console.log('1/4'); setInterval(() => {}, 1000); }
else {
  writeFileSync('scenes/s1/shape.txt', 'changed by the command');
  for (const picture of [1, 2, 3, 4]) console.log(\`\${picture}/4\`);
  writeMovie(movie, \`\${shape} \${ink} \${start} \${end}\`, shape === 'short' ? 0.25 : Number(end) - Number(start));
}
`;
const RUN = 'node draw.mjs {out} {start} {end}';

let project, shot, base, folder, jobs;
const onJob = ({ job }) => jobs.push(job);
musicVideoEvents.on('shot-code-render', onJob);
afterAll(() => { musicVideoEvents.off('shot-code-render', onJob); cleanupTempDataRoots(); });

const put = (path, text) => { mkdirSync(dirname(join(folder, path)), { recursive: true }); writeFileSync(join(folder, path), text); };
const text = (path) => readFileSync(join(folder, path), 'utf8');
const add = async (scene) => {
  const { sceneId } = (await request(app).post(`${base}/scenes`).send(scene)).body;
  return (await projects.getProject(project.id)).scenes.find((entry) => entry.sceneId === sceneId);
};
const saved = async (id = shot.sceneId) => (await projects.getProject(project.id)).scenes.find((scene) => scene.sceneId === id);
const list = async () => (await request(app).get(`${base}/shot-code`)).body;
const call = (path, body, id = shot.sceneId) => request(app).post(`${base}/scenes/${id}/code/${path}`).send(body ?? {});
const clipText = id => JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-show_entries', 'format_tags=comment', '-of', 'json', join(ROOT(), 'videos', id + '.mp4')], { encoding: 'utf8' })).format.tags.comment;
const ended = (id) => vi.waitFor(() => {
  const last = jobs.findLast((job) => job.id === id && ['done', 'error', 'canceled'].includes(job.status));
  expect(last).toBeTruthy();
  return last;
}, { timeout: 20_000 });

async function draw(id = shot.sceneId, run = RUN) {
  const { status, body } = await call('render', { run }, id);
  expect([status, body.error]).toEqual([202, undefined]);
  return ended(body.job.id);
}

beforeEach(async () => {
  jobs = [];
  execution.executionMode = 'trusted-local';
  project = await projects.createProject({ name: 'Example Video' });
  base = `/api/music-video/${project.id}`;
  folder = join(ROOT(), 'music-video', project.id, 'code');
  put('draw.mjs', DRAW);
  put('write-movie.mjs', WRITE_MOVIE);
  put('engine/ink.mjs', "export const ink = 'blue';\n");
  put('scenes/s1/shape.txt', 'circle');
  shot = await add({ label: 'Shot 1', startSec: 0, endSec: 2, code: { files: ['scenes/s1/'], run: RUN } });
});

describe('versions of the code of a shot', () => {
  it('forks a version with files of its own, so that a change leaves the project\'s files alone', async () => {
    const { status, body } = await call('versions');
    expect(status).toBe(201);
    const { version, files, run, versions } = body.scene.code;
    expect({ version, files, run }).toEqual({ version: { id: expect.stringMatching(/^shot-1-v2-[0-9a-f]{4}$/), number: 2, from: 'v1' }, files: [`shot-versions/${version.id}/`], run: RUN });
    expect(versions).toEqual([{ files: ['scenes/s1/'], run: RUN, note: null }]);
    expect(body.edit).toBeTruthy();
    expect(text(`shot-versions/${version.id}/scenes/s1/shape.txt`)).toBe('circle');

    put(`shot-versions/${version.id}/scenes/s1/shape.txt`, 'square');
    expect(text('scenes/s1/shape.txt')).toBe('circle');
    // A fork of the fork takes the changed file along.
    const third = (await call('versions')).body.scene.code;
    expect(third.version).toMatchObject({ number: 3, from: version.id });
    expect(text(`shot-versions/${third.version.id}/scenes/s1/shape.txt`)).toBe('square');
    // One can start from a version that is not in use, too.
    const fourth = (await call('versions', { from: 'v1' })).body.scene.code;
    expect(fourth.version).toMatchObject({ number: 4, from: 'v1' });
    expect(text(`shot-versions/${fourth.version.id}/scenes/s1/shape.txt`)).toBe('circle');
  });

  it('edits the version in use alone, and a patch cannot touch the others', async () => {
    const { version } = (await call('versions')).body.scene.code;
    const patch = (code) => request(app).patch(`${base}/scenes/${shot.sceneId}`).send({ code });
    expect((await patch({ note: 'Bigger shapes' })).status).toBe(200);
    expect((await saved()).code).toMatchObject({ version, note: 'Bigger shapes', versions: [{ note: null }] });
    expect((await patch({ versions: [] })).status).toBe(400);
    expect((await patch({ version: null })).status).toBe(400);
  });

  it.skipIf(!MEDIA_READY)('gives a version its own copy of another file, which stands in for the project\'s', async () => {
    const { version } = (await call('versions')).body.scene.code;
    const { status, body } = await call(`versions/${version.id}/files`, { path: 'engine/' });
    expect([status, body.copied]).toEqual([201, [`shot-versions/${version.id}/engine/ink.mjs`]]);
    put(body.copied[0], "export const ink = 'red';\n");
    // The copies take the place of a project file the version names.
    await request(app).patch(`${base}/scenes/${shot.sceneId}`).send({ code: { files: [`shot-versions/${version.id}/`, 'draw.mjs'] } });
    expect((await call(`versions/${version.id}/files`, { path: 'draw.mjs' })).body.scene.code.files).toEqual([`shot-versions/${version.id}/`]);
    // A second time it changes nothing.
    expect((await call(`versions/${version.id}/files`, { path: 'engine/' })).body.copied).toEqual([]);
    expect(clipText((await draw()).videoHistoryId)).toBe('circle red 0 2');

    expect((await call('versions/v1/files', { path: 'engine/' })).status).toBe(409);
    expect((await call(`versions/${version.id}/files`, { path: 'gone/' })).body.code).toBe('MUSIC_VIDEO_CODE_MISSING');
    expect((await call('versions/other/files', { path: 'engine/' })).status).toBe(404);
  });

  it.skipIf(!MEDIA_READY)('puts a version in use with the clip it drew, or keeps the clip when it has drawn none', async () => {
    const first = (await draw()).videoHistoryId;
    const { version } = (await call('versions')).body.scene.code;
    expect((await saved()).videoHistoryId).toBe(first);
    put(`shot-versions/${version.id}/scenes/s1/shape.txt`, 'square');
    const second = (await draw()).videoHistoryId;
    expect(await saved()).toMatchObject({ videoHistoryId: second, codeClip: true });

    const back = (await call('versions/v1/use')).body.scene;
    expect(back).toMatchObject({ videoHistoryId: first, codeClip: true, code: { files: ['scenes/s1/'] } });
    expect(back.code).not.toHaveProperty('version');
    expect((await call(`versions/${version.id}/use`)).body.scene).toMatchObject({ videoHistoryId: second, code: { version } });
    expect((await call('versions/gone/use')).status).toBe(404);
  });

  it.skipIf(!MEDIA_READY)('knows the clip of a shot whose clips were filed before versions', async () => {
    const old = (await draw()).videoHistoryId;
    await projects.mutateProjectRecord(project.id, (current) => ({ project: { ...current, scenes: current.scenes.map((scene) => ({ ...scene, takes: scene.takes.map(({ code: _code, ...take }) => take) })) } }));
    await call('versions');
    const second = (await draw()).videoHistoryId;
    expect((await saved()).videoHistoryId).toBe(second);
    expect((await call('versions/v1/use')).body.scene).toMatchObject({ videoHistoryId: old, codeClip: true });
    // What drew it is not known, so nobody can say that the code changed since.
    expect((await list()).changed).toEqual({});
  });

  it.skipIf(!MEDIA_READY)('deletes a version with its files and its clip, but neither the first one nor the one in use', async () => {
    const { version } = (await call('versions')).body.scene.code;
    const { videoHistoryId } = await draw();
    const drop = (id) => request(app).delete(`${base}/scenes/${shot.sceneId}/code/versions/${id}`);
    expect((await drop(version.id)).status).toBe(409);
    await call('versions/v1/use');
    expect((await drop('v1')).status).toBe(409);
    const { status, body } = await drop(version.id);
    expect(status).toBe(200);
    expect(body.scene.code).toEqual({ files: ['scenes/s1/'], run: RUN, note: null });
    expect(body.scene.takes.map((take) => take.assetId)).not.toContain(videoHistoryId);
    expect(existsSync(join(ROOT(), 'videos', `${videoHistoryId}.mp4`))).toBe(false);
    expect((await list()).files.map((file) => file.path)).toEqual(['draw.mjs', 'engine/ink.mjs', 'scenes/s1/shape.txt', 'write-movie.mjs']);
    expect((await drop(version.id)).status).toBe(404);
  });

  it.skipIf(!MEDIA_READY)('keeps the files of a deleted version that the other half of a cut shot still uses', async () => {
    const { version } = (await call('versions')).body.scene.code;
    const { body } = await request(app).post(`${base}/scenes/${shot.sceneId}/split`).send({ atSec: 1 });
    const other = body.scenes[1].sceneId;
    expect((await saved(other)).code).toMatchObject({ version, versions: [{ files: ['scenes/s1/'] }] });
    await call('versions/v1/use');
    await request(app).delete(`${base}/scenes/${shot.sceneId}/code/versions/${version.id}`);
    expect(text(`shot-versions/${version.id}/scenes/s1/shape.txt`)).toBe('circle');
    expect(clipText((await draw(other)).videoHistoryId)).toBe('circle blue 1 2');
  });

  it('refuses to fork a shot without code, or whose files are not here', async () => {
    const bare = await add({ label: 'Shot 2', startSec: 2, endSec: 3 });
    expect((await call('versions', {}, bare.sceneId)).status).toBe(409);
    rmSync(join(folder, 'scenes'), { recursive: true });
    const { status, body } = await call('versions');
    expect([status, body.code]).toEqual([409, 'MUSIC_VIDEO_CODE_MISSING']);
    expect(existsSync(join(folder, 'shot-versions'))).toBe(false);
  });
});

describe('drawing a shot from its code', () => {
  it.skipIf(!MEDIA_READY)('puts the movie on the shot in place of the one before, and leaves the project\'s files alone', async () => {
    const first = await draw();
    expect(first).toMatchObject({ kind: 'shot-code', sceneId: shot.sceneId, version: 'v1', progress: 1 });
    expect(clipText(first.videoHistoryId)).toBe('circle blue 0 2');
    expect(text('scenes/s1/shape.txt')).toBe('circle');
    expect(await saved()).toMatchObject({ videoHistoryId: first.videoHistoryId, codeClip: true, takes: [{ source: 'code', code: { version: 'v1' } }] });

    put('scenes/s1/shape.txt', 'star');
    const second = await draw();
    expect(clipText(second.videoHistoryId)).toBe('star blue 0 2');
    const { takes, videoHistoryId } = await saved();
    // A file backend cannot prove complete reference usage. Select the new movie,
    // but hold older bytes. The PostgreSQL cuts suite verifies guarded retirement.
    expect([videoHistoryId, takes.map((take) => take.assetId)]).toEqual([second.videoHistoryId, [first.videoHistoryId, second.videoHistoryId]]);
    expect(existsSync(join(ROOT(), 'videos', `${first.videoHistoryId}.mp4`))).toBe(true);
    // Nothing of either copy is left, only the logs.
    expect(readdirSync(join(ROOT(), 'music-video-shot-code'))).toEqual(['logs']);
  });

  it.skipIf(!MEDIA_READY)('holds the current movie for an unreadable output or a valid short candidate', async () => {
    const first = await draw();
    expect(first.status).toBe('done');
    put('scenes/s1/shape.txt', 'corrupt');
    expect((await draw()).status).toBe('error');
    expect(await saved()).toMatchObject({ videoHistoryId: first.videoHistoryId });
    put('scenes/s1/shape.txt', 'short');
    const short = await draw();
    expect(short.status).toBe('done');
    expect(await saved()).toMatchObject({
      videoHistoryId: first.videoHistoryId,
      takes: [expect.objectContaining({ assetId: first.videoHistoryId }),
        expect.objectContaining({ assetId: short.videoHistoryId })],
    });
    expect(existsSync(join(ROOT(), 'videos', first.videoHistoryId + '.mp4'))).toBe(true);
  });

  it.skipIf(!MEDIA_READY)('runs a version in the same place every time, on files as old as the project\'s, so a compiler finds its work again', async () => {
    const run = 'node where.mjs {out}';
    put('where.mjs', "import { statSync } from 'node:fs';\nimport { movie } from './write-movie.mjs';\nmovie(process.argv[2], JSON.stringify([process.cwd(), statSync('engine/ink.mjs').mtimeMs]));\n");
    utimesSync(join(folder, 'engine/ink.mjs'), 1700000000, 1700000000);
    await request(app).patch(`${base}/scenes/${shot.sceneId}`).send({ code: { run } });
    const seen = async () => JSON.parse(clipText((await draw(shot.sceneId, run)).videoHistoryId));
    const [place, time] = await seen();
    expect(time).toBe(1700000000000);
    expect(await seen()).toEqual([place, time]);
    // Another version has other files, so nothing compiled from these may answer for them.
    await call('versions');
    expect((await seen())[0]).not.toBe(place);
  });

  it.skipIf(!MEDIA_READY)('tells open pages how far it is, and hands them the shot\'s new clip', async () => {
    const clips = [];
    const onClip = (payload) => clips.push(payload);
    musicVideoEvents.on('scene-video', onClip);
    const { videoHistoryId } = await draw();
    musicVideoEvents.off('scene-video', onClip);
    expect(new Set(jobs.map((job) => job.status))).toEqual(new Set(['queued', 'running', 'done']));
    expect(clips).toEqual([expect.objectContaining({ projectId: project.id, sceneId: shot.sceneId, videoHistoryId, codeClip: true })]);
  });

  it.skipIf(!MEDIA_READY)('keeps a clip that a version drew after another one was put in use, without playing it', async () => {
    await draw();
    await call('versions');
    const { body } = await call('render', { run: RUN });
    await call('versions/v1/use');
    const { videoHistoryId, version } = await ended(body.job.id);
    const { takes, videoHistoryId: playing } = await saved();
    expect(playing).not.toBe(videoHistoryId);
    expect(takes.find((take) => take.assetId === videoHistoryId).code.version).toBe(version);
  });

  it.skipIf(!MEDIA_READY)('says whether the shot\'s own files or the shared ones changed after its clip was drawn', async () => {
    expect((await list()).changed).toEqual({});
    await draw();
    expect((await list()).changed).toEqual({});
    put('README.md', 'Notes draw nothing');
    expect((await list()).changed).toEqual({});
    put('engine/ink.mjs', "export const ink = 'green';\n");
    expect((await list()).changed).toEqual({ [shot.sceneId]: { v1: 'shared' } });
    put('scenes/s1/shape.txt', 'star');
    expect((await list()).changed).toEqual({ [shot.sceneId]: { v1: 'own' } });
    await draw();
    expect((await list()).changed).toEqual({});
    // A version that is not in use says so too, and a fork's own files are not the project's.
    const { version } = (await call('versions')).body.scene.code;
    await draw();
    put('scenes/s1/shape.txt', 'heart');
    expect((await list()).changed).toEqual({ [shot.sceneId]: { v1: 'own' } });
    put(`shot-versions/${version.id}/scenes/s1/shape.txt`, 'heart');
    expect((await list()).changed).toEqual({ [shot.sceneId]: { v1: 'own', [version.id]: 'own' } });
    await call('versions/v1/use');
    await draw();
    // Its command names the shot's times.
    await request(app).patch(`${base}/scenes/${shot.sceneId}`).send({ endSec: 1.5 });
    const one = (await request(app).get(`${base}/shot-code?sceneId=${shot.sceneId}`)).body;
    expect(one).toMatchObject({ changed: { v1: 'own', [version.id]: 'own' }, jobs: [{ status: 'done' }, { status: 'done' }, { status: 'done' }, { status: 'done' }] });
  });

  it.skipIf(!MEDIA_READY)('gives the reason when the command fails, keeps the clip, and shows what it printed', async () => {
    const { videoHistoryId } = await draw();
    put('scenes/s1/shape.txt', 'broken');
    const failed = await draw();
    expect(failed).toMatchObject({ status: 'error', error: 'The command ended with exit code 3: 1/4 — The shape is broken', progress: 0.25 });
    expect(await saved()).toMatchObject({ videoHistoryId, codeClip: true });
    const log = await request(app).get(`${base}/shot-code/jobs/${failed.id}/log`);
    expect(log.headers['content-type']).toMatch(/^text\/plain/);
    expect(log.text).toMatch(/^\$ node draw\.mjs .*shot\.mp4.* 0 2\n1\/4\nThe shape is broken\nFailed: /);
    expect((await request(app).get(`${base}/shot-code/jobs/bj-unknown/log`)).status).toBe(404);

    put('scenes/s1/shape.txt', 'forgetful');
    expect((await draw()).error).toBe('The command finished without writing a movie to {out}');
    put('scenes/s1/shape.txt', 'empty');
    expect((await draw()).error).toBe('The movie the command wrote cannot be played: video file is empty (0 bytes)');
  });

  it('draws one shot at a time, and cancels both a running and a waiting one', async () => {
    const next = await add({ label: 'Shot 2', startSec: 2, endSec: 3, code: { files: ['scenes/s1/'], run: RUN } });
    put('scenes/s1/shape.txt', 'endless');
    const running = (await call('render', { run: RUN })).body.job;
    const waiting = (await call('render', { run: RUN }, next.sceneId)).body.job;
    await vi.waitFor(() => expect(jobs.some((job) => job.id === running.id && job.progress === 0.25)).toBe(true), { timeout: 20_000 });
    expect((await call('render', { run: RUN })).body.code).toBe('MUSIC_VIDEO_CODE_BUSY');
    expect((await list()).jobs.map((job) => job.status)).toEqual(['running', 'queued']);
    const cancel = async (id) => (await request(app).post(`${base}/shot-code/jobs/${id}/cancel`)).body;
    expect(await cancel(waiting.id)).toEqual({ ok: true });
    expect((await ended(waiting.id)).status).toBe('canceled');
    expect(await cancel(running.id)).toEqual({ ok: true });
    expect((await ended(running.id)).status).toBe('canceled');
    const refused = await request(app).post(`${base}/shot-code/jobs/${running.id}/cancel`);
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('ALREADY_TERMINAL');
    expect((await request(app).post(`${base}/shot-code/jobs/no-such-job/cancel`)).status).toBe(404);
    expect((await saved()).takes || []).toEqual([]);
  });

  it.skipIf(!MEDIA_READY)('looks again when its turn comes, at the shot\'s times, at the command and at what is allowed here', async () => {
    const next = await add({ label: 'Shot 2', startSec: 2, endSec: 3, code: { files: ['scenes/s1/'], run: RUN } });
    // Shot 2 waits behind a command that does not end on its own, while `change` happens.
    const waitThrough = async (change) => {
      put('scenes/s1/shape.txt', 'endless');
      const { body: { job: first } } = await call('render', { run: RUN });
      await vi.waitFor(() => expect(jobs.findLast((job) => job.id === first.id).progress).toBe(0.25), { timeout: 10_000 });
      const { body: { job } } = await call('render', { run: RUN }, next.sceneId);
      put('scenes/s1/shape.txt', 'circle');
      await change();
      expect((await list()).jobs.find(({ id }) => id === job.id).status).toBe('queued');
      await request(app).post(`${base}/shot-code/jobs/${first.id}/cancel`);
      return ended(job.id);
    };
    const { videoHistoryId } = await waitThrough(() => request(app).patch(`${base}/scenes/${next.sceneId}`).send({ endSec: 2.5 }));
    expect(clipText(videoHistoryId)).toBe('circle blue 2 2.5');

    const refused = [await waitThrough(() => { execution.executionMode = 'contained'; })];
    execution.executionMode = 'trusted-local';
    refused.push(await waitThrough(() => request(app).patch(`${base}/scenes/${next.sceneId}`).send({ code: { run: `${RUN} --fast` } })));
    expect(refused.map(({ status, error }) => [status, error])).toEqual([['error', expect.stringContaining('Trusted local')], ['error', expect.stringContaining('changed meanwhile')]]);
    // The log starts with the command that was run. None was.
    for (const { id } of refused) expect((await request(app).get(`${base}/shot-code/jobs/${id}/log`)).text).toMatch(/^Failed: [^$]*$/);
    expect((await saved(next.sceneId)).videoHistoryId).toBe(videoHistoryId);
  });

  it.skipIf(!MEDIA_READY)('takes a clip back out of the library when its shot was deleted meanwhile', async () => {
    mkdirSync(join(ROOT(), 'videos'), { recursive: true });
    const before = readdirSync(join(ROOT(), 'videos')).length;
    const { body } = await call('render', { run: RUN });
    await request(app).delete(`${base}/scenes/${shot.sceneId}`);
    expect((await ended(body.job.id)).status).toBe('error');
    expect(readdirSync(join(ROOT(), 'videos')).filter((name) => name.endsWith('.mp4')).length).toBeLessThanOrEqual(before);
  });

  it('runs nothing that is not what the sender read, not complete, or not allowed here', async () => {
    const refused = async (run = RUN, id = shot.sceneId) => { const { status, body } = await call('render', { run }, id); return [status, body.code]; };
    const patch = (code) => request(app).patch(`${base}/scenes/${shot.sceneId}`).send({ code });
    expect(await refused('node other.mjs {out}')).toEqual([409, 'MUSIC_VIDEO_CODE_CHANGED']);
    expect(await refused(RUN, 'mvs-gone')).toEqual([404, 'NOT_FOUND']);
    execution.executionMode = 'contained';
    const notReady = await list();
    expect(notReady.execution).toEqual({ ready: false, executionMode: 'contained' });
    const refusedExecution = await call('render', { run: RUN });
    expect([refusedExecution.status, refusedExecution.body.code]).toEqual([409, 'MUSIC_VIDEO_CODE_EXECUTION']);
    expect(refusedExecution.body.error).toContain('Trusted local');
    expect(refusedExecution.body.error).not.toMatch(/Blender/i);
    execution.executionMode = 'trusted-local';
    expect((await list()).execution).toEqual({ ready: true, executionMode: 'trusted-local' });
    await patch({ run: 'node draw.mjs ~/Desktop/shot.mp4' });
    expect(await refused('node draw.mjs ~/Desktop/shot.mp4')).toEqual([400, 'MUSIC_VIDEO_CODE_COMMAND']);
    await patch({ run: null });
    expect(await refused()).toEqual([400, 'MUSIC_VIDEO_CODE_COMMAND']);
    await patch({ run: RUN, files: ['scenes/s1/', 'gone.mjs'] });
    expect(await refused()).toEqual([409, 'MUSIC_VIDEO_CODE_MISSING']);
    await patch({ files: ['scenes/s1/'] });
    await projects.mutateProjectRecord(project.id, (current) => ({ project: { ...current, importedCodeInert: true } }));
    expect(await refused()).toEqual([409, 'MUSIC_VIDEO_IMPORTED_SOURCE_INERT']);
    expect(jobs).toEqual([]);
  });

  it('refuses remote render logs and omits job output for remote callers in password-free mode', async () => {
    put('scenes/s1/shape.txt', 'broken');
    const failed = await draw();
    expect(failed.error).toContain('The shape is broken');

    const remoteApp = appFor('192.0.2.10');
    const remoteLogGet = await request(remoteApp).get(`${base}/shot-code/jobs/${failed.id}/log`);
    expect([remoteLogGet.status, remoteLogGet.body.code]).toEqual([403, 'HOST_CONTROL_FORBIDDEN']);
    const remoteLogHead = await request(remoteApp).head(`${base}/shot-code/jobs/${failed.id}/log`);
    expect(remoteLogHead.status).toBe(403);

    const remoteProjectList = await request(remoteApp).get(`${base}/shot-code`);
    expect(remoteProjectList.status).toBe(200);
    expect(remoteProjectList.body.jobs).toEqual([]);
    expect(remoteProjectList.body.files.map((file) => file.path)).toContain('draw.mjs');
    expect(JSON.stringify(remoteProjectList.body)).not.toContain('The shape is broken');

    const remoteSceneList = await request(remoteApp).get(`${base}/shot-code?sceneId=${shot.sceneId}`);
    expect(remoteSceneList.status).toBe(200);
    expect(remoteSceneList.body.jobs).toEqual([]);
    expect(remoteSceneList.body.files.map((file) => file.path)).toContain('scenes/s1/shape.txt');
    expect(JSON.stringify(remoteSceneList.body)).not.toContain('The shape is broken');

    const localLog = await request(app).get(`${base}/shot-code/jobs/${failed.id}/log`);
    expect(localLog.status).toBe(200);
    expect(localLog.text).toContain('The shape is broken');

    const localProjectList = await request(app).get(`${base}/shot-code`);
    expect(localProjectList.status).toBe(200);
    expect(localProjectList.body.jobs).toEqual([
      expect.objectContaining({ id: failed.id, status: 'error', error: expect.stringContaining('The shape is broken') }),
    ]);

    const localSceneList = await request(app).get(`${base}/shot-code?sceneId=${shot.sceneId}`);
    expect(localSceneList.status).toBe(200);
    expect(localSceneList.body.jobs).toEqual([
      expect.objectContaining({ id: failed.id, status: 'error', error: expect.stringContaining('The shape is broken') }),
    ]);
  });
});
