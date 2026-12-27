/**
 * The code behind the shots, through the real router, the real multipart parser, the code store and
 * the file-backed project store: files in and out, stale edits, links, and the shot that names them.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import express from '../lib/http/index.js';
import { closeLoopbackServer, request, startLoopbackServer } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

const ROOT = () => lazyTempDataRoot('mv-shot-code-route-test-');
vi.mock('../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: ROOT }));
vi.mock('../services/settings.js', () => ({ getSettings: vi.fn(async () => ({})) }));
// A low limit, so that reaching it takes a handful of files.
const FILE_LIMIT = vi.hoisted(() => 12);
vi.mock('../lib/musicVideo/musicVideoShotCode.js', async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, SHOT_CODE_LIMITS: { ...real.SHOT_CODE_LIMITS, files: FILE_LIMIT } };
});
vi.mock('../services/musicVideo/shotCodeStore.js', async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, collectShotCode: vi.fn(real.collectShotCode), walkShotCode: vi.fn(real.walkShotCode) };
});
vi.mock('../lib/fileCore.js', async (importOriginal) => {
  const real = await importOriginal();
  return { ...real, sha256File: vi.fn(real.sha256File) };
});

const { default: musicVideoRoutes } = await import('./musicVideo/index.js');
const projects = await import('../services/musicVideo/projects/projects.js');
const shotCodeStore = await import('../services/musicVideo/shotCodeStore.js');
const { readShotCodeStamps } = await import('../services/musicVideo/shotCodeStamp.js');
const fileCore = await import('../lib/fileCore.js');
const { musicVideoEvents } = await import('../services/musicVideo/events.js');

const app = express();
app.use(express.json());
app.use('/api/music-video', musicVideoRoutes);
app.use(errorMiddleware);

const changed = vi.fn();
musicVideoEvents.on('shot-code', changed);
afterAll(() => { musicVideoEvents.off('shot-code', changed); cleanupTempDataRoots(); });

let project, base, folder;
beforeEach(async () => {
  changed.mockClear();
  project = await projects.createProject({ name: 'Example Video' });
  base = `/api/music-video/${project.id}/shot-code`;
  folder = join(ROOT(), 'music-video', project.id, 'code');
});

const paths = async () => (await request(app).get(base)).body.files.map((file) => file.path);

async function upload(path, bytes, baseRevision, targetBase = base) {
  const form = new FormData();
  if (path !== undefined) form.append('path', path);
  if (baseRevision) form.append('baseRevision', baseRevision);
  form.append('file', new Blob([bytes]), 'picked.bin');
  const server = await startLoopbackServer(app);
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${targetBase}/files`, { method: 'POST', body: form });
    return { status: response.status, body: await response.json() };
  } finally { await closeLoopbackServer(server); }
}

describe('code files of a music video', () => {
  it('writes, lists, reads and edits a text file, and tells open pages each time', async () => {
    expect((await request(app).get(base)).body).toEqual({
      files: [], truncated: false, jobs: [], changed: {}, execution: { ready: false, executionMode: 'contained' },
    });
    const created = await request(app).put(`${base}/file`).send({ path: 'scenes/s1/shot.py', content: 'print("één")\n', baseRevision: null });
    expect(created.status).toBe(200);
    expect(changed).toHaveBeenLastCalledWith({ projectId: project.id });
    expect(readFileSync(join(folder, 'scenes/s1/shot.py'), 'utf8')).toBe('print("één")\n');

    const listed = (await request(app).get(base)).body.files;
    expect(listed).toEqual([{ path: 'scenes/s1/shot.py', bytes: 15, mtime: expect.any(String), revision: created.body.file.revision }]);
    const read = (await request(app).get(`${base}/file?path=scenes/s1/shot.py`)).body;
    expect(read).toMatchObject({ content: 'print("één")\n', unreadable: null, revision: created.body.file.revision });

    const edited = await request(app).put(`${base}/file`).send({ path: 'scenes/s1/shot.py', content: 'print("two shots")\n', baseRevision: read.revision });
    expect(edited.status).toBe(200);
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it('refuses an edit of a file that changed, was deleted or already exists, and keeps what is there', async () => {
    const { body: { file } } = await request(app).put(`${base}/file`).send({ path: 'shot.py', content: 'one' });
    writeFileSync(join(folder, 'shot.py'), 'changed by an agent');
    const stale = await request(app).put(`${base}/file`).send({ path: 'shot.py', content: 'two', baseRevision: file.revision });
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('MUSIC_VIDEO_CODE_CHANGED');
    expect((await request(app).put(`${base}/file`).send({ path: 'shot.py', content: 'two', baseRevision: null })).status).toBe(409);
    expect(readFileSync(join(folder, 'shot.py'), 'utf8')).toBe('changed by an agent');
    expect((await request(app).put(`${base}/file`).send({ path: 'gone.py', content: 'two', baseRevision: file.revision })).status).toBe(409);
    expect(existsSync(join(folder, 'gone.py'))).toBe(false);
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('takes an upload of any type, replaces it, and downloads the same bytes without running them', async () => {
    const bytes = Buffer.from([0, 255, 128, 7]);
    const { status, body: { file } } = await upload('characters/fish.npz', bytes);
    expect(status).toBe(201);
    expect(changed).toHaveBeenLastCalledWith({ projectId: project.id });
    expect((await request(app).get(`${base}/file?path=characters/fish.npz`)).body).toMatchObject({ content: null, unreadable: 'binary', bytes: 4 });
    expect((await upload('characters/fish.npz', '<script>alert(1)</script>', file.revision)).status).toBe(201);

    const server = await startLoopbackServer(app);
    try {
      const response = await fetch(`http://127.0.0.1:${server.address().port}${base}/download?path=characters/fish.npz`);
      expect(await response.text()).toBe('<script>alert(1)</script>');
      expect(response.headers.get('content-disposition')).toBe("attachment; filename*=UTF-8''fish.npz");
      expect(response.headers.get('content-security-policy')).toContain('sandbox');
      expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    } finally { await closeLoopbackServer(server); }
    expect(readdirSync(join(folder, 'characters'))).toEqual(['fish.npz']);
  });

  it('replaces a file only for a writer that saw what is there', async () => {
    const { body: { file } } = await upload('engine/ink.py', 'as imported');
    writeFileSync(join(folder, 'engine/ink.py'), 'edited by hand since');
    const again = await upload('engine/ink.py', 'as imported');
    expect([again.status, again.body.code]).toEqual([409, 'MUSIC_VIDEO_CODE_CHANGED']);
    expect((await upload('engine/ink.py', 'as imported', file.revision)).status).toBe(409);
    expect((await request(app).put(`${base}/file`).send({ path: 'engine/ink.py', content: 'as imported' })).status).toBe(409);
    expect(readFileSync(join(folder, 'engine/ink.py'), 'utf8')).toBe('edited by hand since');
    const [now] = (await request(app).get(base)).body.files;
    expect((await upload('engine/ink.py', 'on purpose', now.revision)).status).toBe(201);
    expect(readFileSync(join(folder, 'engine/ink.py'), 'utf8')).toBe('on purpose');
  });

  it('takes no new file at the limit, and still lists and clears a folder that a program filled past it', async () => {
    mkdirSync(join(folder, 'frames'), { recursive: true });
    for (let n = 0; n < FILE_LIMIT; n += 1) writeFileSync(join(folder, `frames/${n}.txt`), '');
    const list = async () => { const { body } = await request(app).get(base); return [body.files.length, body.truncated]; };
    expect(await list()).toEqual([FILE_LIMIT, false]);
    expect((await upload('shot.py', 'x')).body.code).toBe('MUSIC_VIDEO_CODE_LIMIT');
    expect((await request(app).put(`${base}/file`).send({ path: 'shot.py', content: 'x' })).status).toBe(413);
    const { body: { revision } } = await request(app).get(`${base}/file?path=frames/7.txt`);
    expect((await request(app).put(`${base}/file`).send({ path: 'frames/7.txt', content: 'x', baseRevision: revision })).status).toBe(200);

    writeFileSync(join(folder, 'one-more.txt'), '');
    expect(await list()).toEqual([FILE_LIMIT, true]);
    expect((await request(app).delete(`${base}?path=frames/`)).body).toEqual({ deleted: 'frames/', keptUnlisted: false });
    expect(await list()).toEqual([1, false]);
  });

  // Windows has no executable mark.
  it.skipIf(process.platform === 'win32')('keeps a script startable when a new version of it is uploaded or saved', async () => {
    const { body: { file: first } } = await upload('draw', '#!/bin/sh\n');
    chmodSync(join(folder, 'draw'), 0o755);
    const { status, body: { file: second } } = await upload('draw', '#!/bin/sh\necho two\n', first.revision);
    expect(status).toBe(201);
    expect(statSync(join(folder, 'draw')).mode & 0o777).toBe(0o755);
    expect((await request(app).put(`${base}/file`).send({ path: 'draw', content: '#!/bin/sh\necho three\n', baseRevision: second.revision })).status).toBe(200);
    expect(statSync(join(folder, 'draw')).mode & 0o777).toBe(0o755);
  });

  it('deletes a file or a folder, and the folders that leaves empty', async () => {
    for (const path of ['scenes/s1/shot.py', 'scenes/s1/data/a.txt', 'scenes/s2/shot.py']) await request(app).put(`${base}/file`).send({ path, content: 'x' });
    mkdirSync(join(folder, 'scenes/s1/empty/too'), { recursive: true });
    expect((await request(app).delete(`${base}?path=scenes/s1/`)).body).toEqual({ deleted: 'scenes/s1/', keptUnlisted: false });
    expect(await paths()).toEqual(['scenes/s2/shot.py']);
    expect((await request(app).delete(`${base}?path=scenes/s2/shot.py`)).status).toBe(200);
    expect(existsSync(join(folder, 'scenes'))).toBe(false);
    expect((await request(app).delete(`${base}?path=scenes/s2/shot.py`)).status).toBe(404);
  });

  it('deletes with a folder only what a listing shows, and says when something stayed', async () => {
    for (const name of ['engine/deep', 'engine/.git/refs']) mkdirSync(join(folder, name), { recursive: true });
    for (const name of ['engine/ink.py', 'engine/deep/water.py', 'engine/.env']) writeFileSync(join(folder, name), 'x');
    expect((await request(app).delete(`${base}?path=engine/`)).body).toEqual({ deleted: 'engine/', keptUnlisted: true });
    expect(readdirSync(join(folder, 'engine')).sort()).toEqual(['.env', '.git']);
    expect(readdirSync(join(folder, 'engine/.git'))).toEqual(['refs']);
    expect(await paths()).toEqual([]);
  });

  it('lists what a program put in the folder, without caches, hidden files or links', async () => {
    mkdirSync(join(folder, 'engine/__pycache__'), { recursive: true });
    for (const name of ['engine/draw.py', 'engine/__pycache__/draw.pyc', '.env']) writeFileSync(join(folder, name), 'x');
    symlinkSync(ROOT(), join(folder, 'outside'));
    expect(await paths()).toEqual(['engine/draw.py']);
  });

  it('never follows a link out of the folder', async () => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(ROOT(), 'secret.txt'), 'private');
    symlinkSync(ROOT(), join(folder, 'outside'));
    symlinkSync(join(ROOT(), 'secret.txt'), join(folder, 'link.txt'));
    for (const path of ['outside/secret.txt', 'link.txt']) {
      expect((await request(app).get(`${base}/file?path=${path}`)).status).toBe(400);
      expect((await request(app).get(`${base}/download?path=${path}`)).status).toBe(400);
      expect((await request(app).put(`${base}/file`).send({ path, content: 'overwritten' })).status).toBe(400);
      expect((await upload(path, 'overwritten')).status).toBe(400);
      expect((await request(app).delete(`${base}?path=${path}`)).status).toBe(400);
    }
    expect((await request(app).delete(`${base}?path=outside/`)).status).toBe(400);
    expect(readFileSync(join(ROOT(), 'secret.txt'), 'utf8')).toBe('private');
  });

  it.each(['../secret.txt', '/etc/hosts', '.env', 'node_modules/x.js', ''])('refuses the path %j everywhere', async (path) => {
    const query = encodeURIComponent(path);
    expect((await request(app).get(`${base}/file?path=${query}`)).status).toBe(400);
    expect((await request(app).get(`${base}/download?path=${query}`)).status).toBe(400);
    expect((await request(app).put(`${base}/file`).send({ path, content: 'x' })).status).toBe(400);
    expect((await upload(path, 'x')).status).toBe(400);
    expect((await request(app).delete(`${base}?path=${query}`)).status).toBe(400);
    expect(existsSync(folder)).toBe(false);
  });

  it('answers 404 for a video or a file that does not exist, and for a soft-deleted video across every shot-code route', async () => {
    expect((await request(app).get(`${base}/file?path=missing.py`)).status).toBe(404);
    await projects.deleteProject(project.id);
    expect(await projects.projectExists(project.id)).toBe(false);
    expect(await projects.projectExists(project.id, { includeDeleted: true })).toBe(true);

    for (const targetBase of ['/api/music-video/mv-missing/shot-code', base]) {
      expect((await request(app).get(targetBase)).status).toBe(404);
      expect((await request(app).get(`${targetBase}/file?path=a.py`)).status).toBe(404);
      expect((await request(app).get(`${targetBase}/download?path=a.py`)).status).toBe(404);
      expect((await request(app).put(`${targetBase}/file`).send({ path: 'a.py', content: 'x' })).status).toBe(404);
      expect((await upload('a.py', 'x', null, targetBase)).status).toBe(404);
      expect((await request(app).delete(`${targetBase}?path=a.py`)).status).toBe(404);
      expect((await request(app).post(`${targetBase}/jobs/scr-missing/cancel`)).status).toBe(404);
      expect((await request(app).get(`${targetBase}/jobs/scr-missing/log`)).status).toBe(404);
    }
  });
});

describe('the code of one shot', () => {
  const patch = (sceneId, body) => request(app).patch(`/api/music-video/${project.id}/scenes/${sceneId}`).send(body);
  let first, second;
  beforeEach(async () => {
    ({ scenes: [first, second] } = await projects.addProjectScenes(project.id, [
      { prompt: 'Example one', startSec: 0, endSec: 2 }, { prompt: 'Example two', startSec: 2, endSec: 4 },
    ]));
  });
  const codeOf = async (sceneId) => (await projects.getProject(project.id)).scenes.find((scene) => scene.sceneId === sceneId).code;

  it('names files and folders, the commands and a note, and changes one without the others', async () => {
    expect((await patch(first.sceneId, { code: { files: ['engine/', 'scenes/s1/shot.py'], run: 'python shot.py' } })).status).toBe(200);
    expect((await patch(first.sceneId, { code: { note: 'Seed 7' } })).status).toBe(200);
    expect(await codeOf(first.sceneId)).toEqual({ files: ['engine/', 'scenes/s1/shot.py'], run: 'python shot.py', note: 'Seed 7' });
    expect((await patch(first.sceneId, { prompt: 'Another picture' })).status).toBe(200);
    expect(await codeOf(first.sceneId)).toMatchObject({ run: 'python shot.py' });
    expect((await patch(first.sceneId, { code: null })).status).toBe(200);
    expect(await codeOf(first.sceneId)).toBeNull();
  });

  it('lists what one shot names, with how to run it, and answers 404 for a shot that is gone', async () => {
    for (const path of ['scenes/s1/shot.py', 'scenes/s1/data.json', 'engine/ink.py']) await request(app).put(`${base}/file`).send({ path, content: 'x' });
    const of = (sceneId) => request(app).get(`${base}?sceneId=${sceneId}`);
    expect((await of(first.sceneId)).body).toEqual({
      code: null, files: [], truncated: false, jobs: [], changed: {}, execution: { ready: false, executionMode: 'contained' },
    });
    const code = { files: ['scenes/s1/shot.py', 'scenes/s1/', 'gone.py'], run: 'python shot.py', note: null };
    await patch(first.sceneId, { code });
    const { body } = await of(first.sceneId);
    expect(body.code).toEqual(code);
    expect(body.files.map((file) => file.path)).toEqual(['scenes/s1/data.json', 'scenes/s1/shot.py']);
    expect((await of('mvs-gone')).status).toBe(404);
    expect((await request(app).get(`${base}?shot=${first.sceneId}`)).status).toBe(400);
  });

  it('refuses a path outside the folder', async () => {
    for (const files of [['../shot.py'], ['/shot.py'], ['.env'], ['/']]) expect((await patch(first.sceneId, { code: { files } })).status).toBe(400);
    expect((await patch(first.sceneId, { code: { command: 'rm' } })).status).toBe(400);
  });

  it('stays with both pieces of a cut shot and with two joined ones', async () => {
    await patch(first.sceneId, { code: { files: ['scenes/s1/'], run: 'python s1.py' } });
    await patch(second.sceneId, { code: { files: ['scenes/s2/'], run: 'python s2.py' } });
    const cut = await request(app).post(`/api/music-video/${project.id}/scenes/${first.sceneId}/split`).send({ atSec: 1 });
    expect(cut.status, JSON.stringify(cut.body)).toBe(200);
    let { scenes } = await projects.getProject(project.id);
    expect(scenes.map((scene) => scene.code.files)).toEqual([['scenes/s1/'], ['scenes/s1/'], ['scenes/s2/']]);
    const joined = await request(app).post(`/api/music-video/${project.id}/scenes/${scenes[1].sceneId}/merge-next`).send({});
    expect(joined.status, JSON.stringify(joined.body)).toBe(200);
    ({ scenes } = await projects.getProject(project.id));
    expect(scenes.map((scene) => scene.code)).toEqual([
      { files: ['scenes/s1/'], run: 'python s1.py', note: null }, { files: ['scenes/s1/', 'scenes/s2/'], run: 'python s1.py\npython s2.py', note: null },
    ]);
  });

  it('walks the code directory once, scopes stamping to sceneId while preserving shared detection, and strips internal file fields', async () => {
    const { scenes: [third] } = await projects.addProjectScenes(project.id, [{ prompt: 'Undrawn', startSec: 4, endSec: 6 }]);
    for (const [path, content] of [
      ['scenes/s1/shot.py', 'print("s1")\n'],
      ['scenes/s2/shot.py', 'print("s2")\n'],
      ['engine/ink.py', 'INK = "blue"\n'],
    ]) await request(app).put(`${base}/file`).send({ path, content });

    await patch(first.sceneId, { code: { files: ['scenes/s1/'], run: 'python scenes/s1/shot.py {out}' } });
    await patch(second.sceneId, { code: { files: ['scenes/s2/'], run: 'python scenes/s2/shot.py {out}' } });
    await patch(third.sceneId, { code: { files: ['scenes/s1/shot.py'], run: 'python scenes/s1/shot.py {out}' } });

    const current = await projects.getStoredProjectRecord(project.id);
    const stampOf = await readShotCodeStamps(current);
    await projects.mutateProjectRecord(project.id, (stored) => ({
      project: {
        ...stored,
        scenes: stored.scenes.map((scene) => {
          if (scene.sceneId !== first.sceneId && scene.sceneId !== second.sceneId) return scene;
          const stamp = stampOf({ code: scene.code, startSec: scene.startSec, endSec: scene.endSec });
          return { ...scene, takes: [{ id: `t-${scene.sceneId}`, kind: 'video', assetId: `vid-${scene.sceneId}`, code: { version: 'v1', ...stamp } }] };
        }),
      },
    }));

    // Modify shot 2's private file: shot 1 must NOT treat it as a shared-file change when queried with ?sceneId=.
    writeFileSync(join(folder, 'scenes/s2/shot.py'), 'print("s2 updated")\n');

    shotCodeStore.collectShotCode.mockClear();
    shotCodeStore.walkShotCode.mockClear();
    const allRes = await request(app).get(base);
    expect(allRes.status).toBe(200);
    expect(shotCodeStore.collectShotCode).toHaveBeenCalledTimes(1);
    expect(shotCodeStore.walkShotCode).not.toHaveBeenCalled();
    expect(allRes.body.changed).toEqual({ [second.sceneId]: { v1: 'own' } });
    for (const file of allRes.body.files) {
      expect(Object.keys(file).sort()).toEqual(['bytes', 'mtime', 'path', 'revision']);
      expect(file).not.toHaveProperty('absolute');
      expect(file).not.toHaveProperty('executable');
    }

    shotCodeStore.collectShotCode.mockClear();
    shotCodeStore.walkShotCode.mockClear();
    const firstRes = await request(app).get(`${base}?sceneId=${first.sceneId}`);
    expect(firstRes.status).toBe(200);
    expect(shotCodeStore.collectShotCode).toHaveBeenCalledTimes(1);
    expect(shotCodeStore.walkShotCode).not.toHaveBeenCalled();
    expect(firstRes.body.changed).toEqual({});
    for (const file of firstRes.body.files) {
      expect(Object.keys(file).sort()).toEqual(['bytes', 'mtime', 'path', 'revision']);
      expect(file).not.toHaveProperty('absolute');
      expect(file).not.toHaveProperty('executable');
    }

    const secondRes = await request(app).get(`${base}?sceneId=${second.sceneId}`);
    expect(secondRes.status).toBe(200);
    expect(secondRes.body.changed).toEqual({ v1: 'own' });

    // A scene with no drawn versions skips file hashing completely.
    writeFileSync(join(folder, 'engine/ink.py'), 'INK = "red"\n');
    fileCore.sha256File.mockClear();
    shotCodeStore.collectShotCode.mockClear();
    shotCodeStore.walkShotCode.mockClear();
    const thirdRes = await request(app).get(`${base}?sceneId=${third.sceneId}`);
    expect(thirdRes.status).toBe(200);
    expect(thirdRes.body.changed).toEqual({});
    expect(shotCodeStore.collectShotCode).toHaveBeenCalledTimes(1);
    expect(shotCodeStore.walkShotCode).not.toHaveBeenCalled();
    expect(fileCore.sha256File).not.toHaveBeenCalled();

    // Shared file change is accurately detected when querying shot 1 with ?sceneId=.
    const firstAfterShared = await request(app).get(`${base}?sceneId=${first.sceneId}`);
    expect(firstAfterShared.status).toBe(200);
    expect(firstAfterShared.body.changed).toEqual({ v1: 'shared' });
  });
});
