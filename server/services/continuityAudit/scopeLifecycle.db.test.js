import { randomUUID } from 'node:crypto';
import { access, mkdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { checkHealth, close, ensureSchema, query, withTransaction } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { DAY } from '../../lib/fileUtils.js';
import { cleanupTempDataRoots, mockNoPeerSync } from '../../lib/mockPathsDataRoot.js';
import * as creativeDirector from '../creativeDirector/local.js';
import * as musicVideo from '../musicVideo/projects/projects.js';
import { deleteUniverse } from '../universeBuilder/crud.js';
import { writeRaw as writeUniverse } from '../universeBuilder/db.js';
import { pruneTombstonedUniverses } from '../universeBuilder/sync.js';
import { createVoiceDesignCandidate, profileArtifactDirectory, recordVoiceProfileRender } from '../voice/profiles.js';
import { recoveryState } from '../mediaJobQueue/state.js';
import { sweepContinuityReportFrames } from './reportFrameGc.js';
import { reportFrameDirectory } from './reportFrames.js';
import { saveContinuityReport } from './reports.js';

vi.mock('../../lib/paths.js', async importOriginal => {
  const { makePathsProxy, lazyTempDataRoot } = await import('../../lib/mockPathsDataRoot.js');
  return makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('continuity-cleanup-db-') });
});

vi.mock('../../lib/pgFileFacade.js', async importOriginal => {
  const actual = await importOriginal();
  return {
    ...actual,
    isFileBackend: () => false,
    createPgFileFacade: options => actual.createPgFileFacade({ ...options, isFile: () => false }),
    createRecordStoreBackendSelector: options => actual.createRecordStoreBackendSelector({ ...options, isTestMode: () => false }),
  };
});

vi.mock('../instances.js', async importOriginal => {
  const { mockNoPeers } = await import('../../lib/mockPathsDataRoot.js');
  return mockNoPeers(await importOriginal());
});
vi.mock('../sharing/peerSync.js', () => mockNoPeerSync());

const health = await checkHealth();
const runDb = requireDbOrSkip('continuity scope cleanup', health.connected, health.error);
const fixtures = new Set();
const fixtureId = (prefix = '') => {
  const id = prefix + randomUUID();
  fixtures.add(id);
  return id;
};
const old = '1899-01-01T00:00:00.000Z';
const cutoff = Date.parse('1900-01-01T00:00:00.000Z');
const shotId = 'opening';
const templateReport = () => ({
  jobId: randomUUID(), assetId: randomUUID(), auditedAt: new Date().toISOString(), status: 'pass', frames: [],
});

async function seedEntity(kind, id) {
  const entityId = randomUUID();
  await query("INSERT INTO continuity_entities VALUES ($1, $2, $3, '{}')", [entityId, kind, id]);
  return entityId;
}

async function seedBinding(kind, id, entityId) {
  await query("INSERT INTO shot_continuity_bindings VALUES ($1, $2, $3, $4, '{}')", [kind, id, shotId, entityId]);
}

async function projectRows(kind, id) {
  const { rows: [counts] } = await query(`SELECT
    (SELECT count(*)::int FROM continuity_entities WHERE scope_kind = $1 AND scope_id = $2) AS entities,
    (SELECT count(*)::int FROM shot_continuity_bindings WHERE project_kind = $1 AND project_id = $2) AS bindings,
    (SELECT count(*)::int FROM continuity_shot_settings WHERE project_kind = $1 AND project_id = $2) AS settings,
    (SELECT count(*)::int FROM continuity_reports WHERE project_kind = $1 AND project_id = $2) AS reports`, [kind, id]);
  return counts;
}

async function seedProfile(universeId, status) {
  const id = fixtureId('voice-');
  const dir = profileArtifactDirectory(id);
  await query("INSERT INTO voice_profiles (id, universe_id, character_id, approval_status) VALUES ($1, $2, 'example-character', $3)", [id, universeId, status]);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'reference.wav'), 'fixture');
  return { id, dir };
}

beforeAll(async () => {
  if (runDb) await ensureSchema();
});

afterAll(async () => {
  if (runDb && fixtures.size) {
    const ids = [...fixtures];
    for (const [table, column] of [
      ['continuity_entities', 'scope_id'], ['shot_continuity_bindings', 'project_id'],
      ['continuity_shot_settings', 'project_id'], ['continuity_reports', 'project_id'],
      ['music_video_projects', 'id'], ['creative_director_projects', 'id'],
      ['universes', 'id'], ['voice_profile_renders', 'issue_id'], ['voice_profiles', 'id'],
    ]) {
      await query(`DELETE FROM ${table} WHERE ${column} = ANY($1::text[])`, [ids]);
    }
    await query(`DELETE FROM record_audit WHERE record_id = ANY($1::text[])
      OR row_snapshot->>'scope_id' = ANY($1::text[]) OR row_snapshot->>'project_id' = ANY($1::text[])`, [ids]);
  }
  await close();
  cleanupTempDataRoots();
});

describe.runIf(runDb)('continuity scope cleanup', () => {
  const empty = { entities: 0, bindings: 0, settings: 0, reports: 0 };
  const scenarios = [
    { kind: 'music-video', table: 'music_video_projects', service: musicVideo },
    { kind: 'creative-director', table: 'creative_director_projects', service: creativeDirector },
  ].flatMap(scenario => [false, true].map(tombstoned => ({
    ...scenario, tombstoned, operation: tombstoned ? 'hard-prunes' : 'deletes',
  })));

  it.each(scenarios)('$operation $kind continuity and keeps the linked universe ledger', async ({ kind, table, service, tombstoned }) => {
    const id = fixtureId('project-');
    const universeId = fixtureId();
    const otherKind = kind === 'music-video' ? 'creative-director' : 'music-video';
    const project = { id, name: 'Example project', status: 'draft', deleted: tombstoned };
    await query(`INSERT INTO ${table} (id, status, data, deleted, deleted_at) VALUES ($1, 'draft', $2, $3, $4)`,
      [id, JSON.stringify(project), tombstoned, tombstoned ? old : null]);
    const parentEntity = await seedEntity(kind, id);
    const sharedEntity = await seedEntity('universe', universeId);
    const unrelatedEntity = await seedEntity(otherKind, id);
    await seedBinding(kind, id, parentEntity);
    await seedBinding(kind, id, sharedEntity);
    await seedBinding(otherKind, id, unrelatedEntity);
    await query("INSERT INTO continuity_shot_settings VALUES ($1, $2, $3, '{}')", [kind, id, shotId]);
    const report = templateReport();
    const filename = `${report.jobId}-f1.jpg`;
    const samplePath = join(reportFrameDirectory(), filename);
    report.frames.push({ filename, atSeconds: 0, findings: [] });
    // Seed the row directly to cover pre-existing tombstones whose scope no longer admits new reports.
    await query('INSERT INTO continuity_reports (job_id, asset_id, project_kind, project_id, shot_id, data) VALUES ($1, $2, $3, $4, $5, $6)',
      [report.jobId, report.assetId, kind, id, shotId, JSON.stringify(report)]);
    await mkdir(reportFrameDirectory(), { recursive: true });
    await writeFile(samplePath, 'sample');
    const now = Date.now();
    await utimes(samplePath, new Date(now), new Date(now - 2 * DAY));
    const sweep = async () => {
      recoveryState.inventoryReady = true;
      try {
        return await sweepContinuityReportFrames({ now });
      } finally {
        recoveryState.inventoryReady = false;
      }
    };
    expect(await sweep()).toBe(0);
    await access(samplePath);

    if (tombstoned) await expect(service.pruneTombstonedProjects(cutoff)).resolves.toEqual({ pruned: 1 });
    else await expect(service.deleteProject(id)).resolves.toEqual({ ok: true });

    expect(await projectRows(kind, id)).toEqual(empty);
    expect(await projectRows(otherKind, id)).toEqual({ ...empty, entities: 1, bindings: 1 });
    expect(await projectRows('universe', universeId)).toEqual({ ...empty, entities: 1 });
    await expect(saveContinuityReport({ kind, id, shotId }, templateReport())).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await sweep()).toBe(1);
    await expect(access(samplePath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([false, true])('cleans universe continuity and voice assets, pre-existing tombstone=%s', async (tombstoned) => {
    const universeId = fixtureId();
    const otherProject = fixtureId('project-');
    await writeUniverse(universeId, { id: universeId, name: 'Example universe', deleted: tombstoned, deletedAt: tombstoned ? old : null });
    const entityId = await seedEntity('universe', universeId);
    await seedBinding('music-video', otherProject, entityId);
    await query("INSERT INTO continuity_shot_settings VALUES ('universe', $1, $2, '{}')", [universeId, shotId]);
    await query("INSERT INTO continuity_reports (job_id, asset_id, project_kind, project_id, shot_id, data) VALUES ($1, 'example', 'universe', $2, $3, '{}')",
      [randomUUID(), universeId, shotId]);
    const retired = await seedProfile(universeId, 'retired');
    const live = await seedProfile(universeId, 'approved');
    const library = await seedProfile(null, 'draft');
    await query("UPDATE voice_profiles SET data = jsonb_build_object('originProfileId', $2::text) WHERE id = $1", [live.id, library.id]);
    for (const { id } of [live, library]) {
      await recordVoiceProfileRender({
        issueId: universeId, lineId: id, audioFilename: 'example.wav',
        provenance: { profileId: id, profileRevision: 1, engine: 'piper' },
      });
    }

    if (tombstoned) {
      await expect(pruneTombstonedUniverses(cutoff)).resolves.toEqual({ pruned: 1 });
    } else {
      // The existing local guard protects active, operator-managed voices.
      await expect(deleteUniverse(universeId)).rejects.toMatchObject({ code: 'UNIVERSE_PRIMITIVES_IN_USE' });
      await access(live.dir);
      await query("UPDATE voice_profiles SET approval_status = 'retired' WHERE id = $1", [live.id]);
      await expect(deleteUniverse(universeId)).resolves.toEqual({ id: universeId });
    }
    expect(await projectRows('universe', universeId)).toEqual(empty);
    expect(await projectRows('music-video', otherProject)).toEqual(empty);
    expect((await query("SELECT id FROM voice_profiles WHERE universe_id = $1", [universeId])).rows).toEqual([]);
    for (const { dir } of [retired, live]) await expect(access(dir)).rejects.toMatchObject({ code: 'ENOENT' });
    await access(library.dir);
    expect((await query('SELECT profile_id FROM voice_profile_renders WHERE issue_id = $1', [universeId])).rows)
      .toEqual([{ profile_id: library.id }]);
    await expect(createVoiceDesignCandidate({ universeId, characterId: 'example-character' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('waits for a live report write before deleting its project scope', async () => {
    const id = fixtureId('project-');
    await query("INSERT INTO creative_director_projects (id, status, data) VALUES ($1, 'draft', $2)", [id, JSON.stringify({ id })]);
    const locked = Promise.withResolvers();
    const release = Promise.withResolvers();
    const report = templateReport();
    const write = withTransaction(async client => {
      const { rows: [{ pid }] } = await client.query(
        'SELECT pg_backend_pid() AS pid FROM creative_director_projects WHERE id = $1 FOR SHARE', [id],
      );
      locked.resolve(pid);
      await release.promise;
      await client.query(`INSERT INTO continuity_reports (job_id, asset_id, project_kind, project_id, shot_id, data)
        VALUES ($1, $2, 'creative-director', $3, $4, $5)`, [report.jobId, report.assetId, id, shotId, JSON.stringify(report)]);
    });
    const pid = await locked.promise;
    const deletion = creativeDirector.deleteProject(id);
    try {
      await expect.poll(async () => {
        const { rows } = await query('SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid]);
        return rows.length;
      }).toBeGreaterThan(0);
    } finally {
      release.resolve();
      await Promise.all([write, deletion]);
    }
    expect(await projectRows('creative-director', id)).toEqual(empty);
  });
});
