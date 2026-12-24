/**
 * Music Video dev artifact service concurrency and commit-boundary safety (#21366):
 * - Concurrent uploads for the same (projectId, artifactId, ext) yield one success
 *   and one 409 DEV_ARTIFACT_CONFLICT with the winning file intact and byte-accurate.
 * - Pre-existing files on disk are never overwritten or unlinked on conflict.
 * - Uncommitted pre-commit failures clean up only this call's exclusively created file.
 * - Post-commit presentation errors preserve the committed version file.
 */

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import express from '../../lib/http/index.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { request } from '../../lib/testHelper.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const ROOT = () => lazyTempDataRoot('mv-dev-artifact-service-test-');
vi.mock('../../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: ROOT }));
vi.mock('../settings.js', () => ({ getSettings: vi.fn(async () => ({})) }));

const storeHooks = vi.hoisted(() => ({ stageDevArtifactFile: null }));
vi.mock('./devArtifactStore.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    stageDevArtifactFile: (...args) => (storeHooks.stageDevArtifactFile
      ? storeHooks.stageDevArtifactFile(actual.stageDevArtifactFile, ...args)
      : actual.stageDevArtifactFile(...args)),
  };
});

const checkinHooks = vi.hoisted(() => ({ withCatalogCheckin: null }));
vi.mock('./catalogCheckin.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    withCatalogCheckin: (...args) => (checkinHooks.withCatalogCheckin
      ? checkinHooks.withCatalogCheckin(actual.withCatalogCheckin, ...args)
      : actual.withCatalogCheckin(...args)),
  };
});

const projects = await import('./projects/projects.js');
const { importDevArtifact, saveGeneratedDevArtifact } = await import('./devArtifactService.js');
const { resolveDevArtifactFile } = await import('./devArtifactStore.js');
const { default: musicVideoDevArtifactRoutes } = await import('../../routes/musicVideoDevArtifacts.js');

const app = express();
app.use(express.json());
app.use('/api/music-video', musicVideoDevArtifactRoutes);
app.use(errorMiddleware);

function createTwoPartyBarrier() {
  let arrived = 0;
  let release;
  const ready = new Promise((resolve) => { release = resolve; });
  return async () => {
    arrived += 1;
    if (arrived === 2) release();
    await ready;
  };
}

async function uploadRoute(projectId, { name = 'sheet.html', body, type = 'text/html', fields = {} }) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.append(k, v);
  form.append('file', new Blob([body], { type }), name);
  const encoded = new Request('http://localhost/', { method: 'POST', body: form });
  return request(app).post(`/api/music-video/${projectId}/dev-artifacts`)
    .set('content-type', encoded.headers.get('content-type'))
    .send(Buffer.from(await encoded.arrayBuffer()));
}

let project;
beforeEach(async () => {
  storeHooks.stageDevArtifactFile = null;
  checkinHooks.withCatalogCheckin = null;
  rmSync(join(ROOT(), 'music-video-projects.json'), { force: true });
  rmSync(join(ROOT(), 'music-video'), { recursive: true, force: true });
  project = await projects.createProject({ name: 'Concurrency Video' });
});
afterAll(cleanupTempDataRoots);

describe('devArtifactService concurrency and durability', () => {
  it('serializes concurrent importDevArtifact calls on the same artifact without clobbering or deleting the winner', async () => {
    const v1Tmp = join(ROOT(), 'v1.html');
    await writeFile(v1Tmp, '<h1>version-1</h1>', 'utf8');
    const { artifact: v1 } = await importDevArtifact(project.id, {
      tempPath: v1Tmp,
      originalName: 'sheet.html',
      kind: 'cast-sets',
      title: 'Cast Sheet',
    });

    const tmpA = join(ROOT(), 'upload-a.html');
    const tmpB = join(ROOT(), 'upload-b.html');
    const bodyA = '<h1>concurrent-winner-or-loser-A-payload-bytes</h1>';
    const bodyB = '<h1>concurrent-winner-or-loser-B-different-payload</h1>';
    await writeFile(tmpA, bodyA, 'utf8');
    await writeFile(tmpB, bodyB, 'utf8');

    // Force both calls to compute version=2 and stage concurrently before either enters mutateProjectRecord.
    const barrier = createTwoPartyBarrier();
    storeHooks.stageDevArtifactFile = async (orig, input) => {
      const staged = await orig(input);
      await barrier();
      return staged;
    };

    const [resA, resB] = await Promise.allSettled([
      importDevArtifact(project.id, { tempPath: tmpA, originalName: 'sheet.html', artifactId: v1.id }),
      importDevArtifact(project.id, { tempPath: tmpB, originalName: 'sheet.html', artifactId: v1.id }),
    ]);

    const fulfilled = [resA, resB].filter((r) => r.status === 'fulfilled');
    const rejected = [resA, resB].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({ status: 409, code: 'DEV_ARTIFACT_CONFLICT' });

    const winnerBody = resA.status === 'fulfilled' ? bodyA : bodyB;
    const winnerArtifact = fulfilled[0].value.artifact;
    expect(winnerArtifact.version).toBe(2);
    expect(winnerArtifact.file).toBe(`music-video/${project.id}/dev/${v1.id}/v2.html`);

    const winningAbs = resolveDevArtifactFile(winnerArtifact.file);
    expect(await readFile(winningAbs, 'utf8')).toBe(winnerBody);
    expect(winnerArtifact.bytes).toBe(Buffer.byteLength(winnerBody));

    // Upload temps and staging temps must both be cleaned up.
    await expect(stat(tmpA)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(tmpB)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(readdirSync(join(ROOT(), 'music-video', project.id, 'dev'))).toEqual([v1.id]);
    expect(readdirSync(join(ROOT(), 'music-video', project.id, 'dev', v1.id)).sort()).toEqual(['v1.html', 'v2.html']);
  });

  it('yields one 201 and one 409 DEV_ARTIFACT_CONFLICT over HTTP with the winning file served intact', async () => {
    const initial = await uploadRoute(project.id, {
      body: '<h1>v1</h1>',
      fields: { kind: 'cast-sets', title: 'HTTP Sheet' },
    });
    expect(initial.status).toBe(201);
    const artifactId = initial.body.artifact.id;

    const bodyA = '<h1>http-concurrent-A</h1>';
    const bodyB = '<h1>http-concurrent-B</h1>';
    const barrier = createTwoPartyBarrier();
    storeHooks.stageDevArtifactFile = async (orig, input) => {
      const staged = await orig(input);
      await barrier();
      return staged;
    };

    const [resA, resB] = await Promise.all([
      uploadRoute(project.id, { body: bodyA, fields: { artifactId } }),
      uploadRoute(project.id, { body: bodyB, fields: { artifactId } }),
    ]);

    const statuses = [resA.status, resB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([201, 409]);
    const loser = resA.status === 409 ? resA : resB;
    expect(loser.body.code).toBe('DEV_ARTIFACT_CONFLICT');

    const winnerBody = resA.status === 201 ? bodyA : bodyB;
    const served = await request(app).get(`/api/music-video/${project.id}/dev-artifacts/${artifactId}/file`);
    expect(served.status).toBe(200);
    expect(served.text).toBe(winnerBody);
  });

  it('never unlinks a pre-existing v<N>.<ext> file when publish hits MOVE_DEST_EXISTS', async () => {
    const v1Tmp = join(ROOT(), 'existing-v1.html');
    await writeFile(v1Tmp, '<h1>v1</h1>', 'utf8');
    const { artifact: v1 } = await importDevArtifact(project.id, {
      tempPath: v1Tmp,
      originalName: 'sheet.html',
      kind: 'cast-sets',
      title: 'Existing File Guard',
    });

    // Simulate an already-present v2.html on disk (e.g. external/orphan writer).
    const v2Abs = resolveDevArtifactFile(`music-video/${project.id}/dev/${v1.id}/v2.html`);
    await mkdir(join(ROOT(), 'music-video', project.id, 'dev', v1.id), { recursive: true });
    await writeFile(v2Abs, '<h1>pre-existing-immutable-bytes</h1>', 'utf8');

    const v2Tmp = join(ROOT(), 'upload-v2.html');
    await writeFile(v2Tmp, '<h1>new-upload-bytes</h1>', 'utf8');
    await expect(importDevArtifact(project.id, {
      tempPath: v2Tmp,
      originalName: 'sheet.html',
      artifactId: v1.id,
    })).rejects.toMatchObject({ status: 409, code: 'DEV_ARTIFACT_CONFLICT' });

    // Pre-existing file must remain intact; upload temp and staging file must be gone.
    expect(await readFile(v2Abs, 'utf8')).toBe('<h1>pre-existing-immutable-bytes</h1>');
    await expect(stat(v2Tmp)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(readdirSync(join(ROOT(), 'music-video', project.id, 'dev'))).toEqual([v1.id]);
  });

  it('removes an exclusively created uncommitted file when the record transform fails before commit', async () => {
    await expect(saveGeneratedDevArtifact(project.id, {
      kind: 'cast-sets',
      title: 'Failing Attach',
      html: '<h1>uncommitted</h1>',
      attach: () => { throw new Error('synthetic pre-commit failure'); },
    })).rejects.toThrow('synthetic pre-commit failure');

    expect((await projects.getStoredProjectRecord(project.id)).devArtifacts || []).toEqual([]);
    const devDir = join(ROOT(), 'music-video', project.id, 'dev');
    const entries = existsSync(devDir) ? readdirSync(devDir) : [];
    for (const entry of entries) {
      expect(readdirSync(join(devDir, entry))).toEqual([]);
    }
  });

  it('preserves the committed version file when post-commit presentation fails', async () => {
    // Give the project a catalog-backed Cast & Sets stage so mutateProjectRecord runs
    // post-commit `withCatalogCheckin` presentation after persisting the record.
    await projects.mutateProjectRecord(project.id, (current) => ({
      project: { ...current, castAndSets: { source: 'catalog', status: 'review' } },
    }), { presentProject: false });

    checkinHooks.withCatalogCheckin = async (_orig, current) => {
      if ((current.devArtifacts || []).length > 0) {
        throw new Error('synthetic post-commit presentation failure');
      }
      return current;
    };

    const uploadTmp = join(ROOT(), 'post-commit.html');
    const payload = '<h1>committed-bytes-must-survive</h1>';
    await writeFile(uploadTmp, payload, 'utf8');

    await expect(importDevArtifact(project.id, {
      tempPath: uploadTmp,
      originalName: 'sheet.html',
      kind: 'cast-sets',
      title: 'Post-Commit Sheet',
    })).rejects.toThrow('synthetic post-commit presentation failure');

    // The record committed and the file on disk must still exist with exact bytes.
    const stored = await projects.getStoredProjectRecord(project.id);
    expect(stored.devArtifacts).toHaveLength(1);
    const saved = stored.devArtifacts[0];
    expect(saved.version).toBe(1);
    expect(await readFile(resolveDevArtifactFile(saved.file), 'utf8')).toBe(payload);
    await expect(stat(uploadTmp)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
