import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { JSON_BODY_LIMIT } from '../lib/uploadLimits.js';
import { mockNoPeers, mockNoPeerSync, mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';

const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-daw-collab-' });
vi.mock('../lib/fileUtils.js', async (original) => makeProxy(await original()));
vi.mock('../services/instances.js', async (original) => mockNoPeers(await original()));
vi.mock('../services/sharing/peerSync.js', async (original) => mockNoPeerSync(await original()));

const { PATHS } = await import('../lib/fileUtils.js');
const { recordEvents } = await import('../services/sharing/recordEvents.js');
const { default: routes } = await import('./daw.js');

const app = express();
app.use(express.json({ limit: JSON_BODY_LIMIT }));
app.use('/api/daw', routes);
app.use(errorMiddleware);
afterAll(cleanup);

const api = (method, path, body) => request(app)[method](`/api/daw${path}`).send(body);
const create = async (body) => {
  const res = await api('post', '/sessions', body);
  expect(res.status).toBe(201);
  return res.body;
};

describe('DAW collaborative revisions, attribution, and atomic edits', () => {
  it('increments revision on PATCH, enforces optional expectedRevision, and validates client attribution', async () => {
    const events = [];
    const listen = (event) => { if (event.recordKind === 'dawSession') events.push(event); };
    recordEvents.on('invalidated', listen);
    try {
      const created = await create({ title: 'Revision test' });
      expect(created.revision).toBe(1);
      const base = `/sessions/${created.id}`;

      // Backwards-compatible PATCH without expectedRevision still succeeds and bumps revision.
      const unguarded = await api('patch', base, { bpm: 126 });
      expect(unguarded.status).toBe(200);
      expect(unguarded.body.revision).toBe(2);

      // Matching expectedRevision + valid client attribution succeeds and emits metadata.
      const attributed = await api('patch', base, { expectedRevision: 2, client: 'claude-code_1.0', title: 'Attributed edit' });
      expect(attributed.status).toBe(200);
      expect(attributed.body.revision).toBe(3);
      expect(attributed.body.lastExternalEdit).toMatchObject({ client: 'claude-code_1.0', op: 'patch', at: expect.any(String) });

      // Stale expectedRevision returns 409 REVISION_CONFLICT with current revision and leaves stored data untouched.
      const stale = await api('patch', base, { expectedRevision: 2, bpm: 180 });
      expect(stale.status).toBe(409);
      expect(stale.body).toMatchObject({ code: 'REVISION_CONFLICT', context: { revision: 3, expectedRevision: 2 } });
      expect((await api('get', base)).body).toMatchObject({ revision: 3, bpm: 126, title: 'Attributed edit' });

      // Invalid client identifiers are rejected with 400.
      for (const badClient of ['', '-starts-dash', 'has space', 'bad/slash', 'a'.repeat(49)]) {
        const res = await api('patch', base, { expectedRevision: 3, client: badClient, bpm: 130 });
        expect(res.status, `client=${JSON.stringify(badClient)}`).toBe(400);
      }

      // PATCH with only metadata and no session field is rejected.
      expect((await api('patch', base, { expectedRevision: 3, client: 'agent' })).status).toBe(400);

      // Unattributed PATCH clears lastExternalEdit.
      const human = await api('patch', base, { expectedRevision: 3, bpm: 122 });
      expect(human.status).toBe(200);
      expect(human.body.revision).toBe(4);
      expect(human.body.lastExternalEdit).toBeUndefined();

      expect(events.map((e) => ({ rev: e.meta?.revision, client: e.meta?.lastExternalEdit?.client }))).toEqual([
        { rev: 1, client: undefined },
        { rev: 2, client: undefined },
        { rev: 3, client: 'claude-code_1.0' },
        { rev: 4, client: undefined },
      ]);
    } finally {
      recordEvents.off('invalidated', listen);
    }
  });

  it('applies multi-op POST /edits batches atomically and rolls back completely on partial failure or conflict', async () => {
    const created = await create({
      title: 'Atomic edits',
      groups: [{ id: 'g-drums', name: 'Drums', gainDb: 0, pan: 0 }],
      lanes: [
        {
          id: 'lane-vox', name: 'Vox', kind: 'audio', gainDb: 0,
          clips: [{ id: 'clip-1', label: 'Verse', audioFilename: 'verse.wav', startSec: 0, durationSec: 4, inSec: 0, outSec: 4 }],
        },
        { id: 'lane-bass', name: 'Bass', kind: 'audio', gainDb: 0, clips: [] },
      ],
    });
    const base = `/sessions/${created.id}`;

    // Multi-op atomic batch succeeds in one revision increment.
    const batch = await api('post', `${base}/edits`, {
      expectedRevision: 1,
      client: 'mix-agent',
      edits: [
        { op: 'mix-lane', laneId: 'lane-vox', gainDb: -4, pan: 0.2, groupId: 'g-drums', eq: { lowDb: -3 } },
        { op: 'move-clip', laneId: 'lane-vox', clipId: 'clip-1', startSec: 2 },
        { op: 'split-clip', laneId: 'lane-vox', clipId: 'clip-1', atSec: 4, newClipId: 'clip-2' },
        { op: 'duplicate-clip', laneId: 'lane-vox', clipId: 'clip-2', newClipId: 'clip-3' },
        { op: 'trim-clip', laneId: 'lane-vox', clipId: 'clip-3', fadeInSec: 0.25, gainDb: -2 },
        { op: 'add-lane', lane: { id: 'lane-pad', name: 'Pad', kind: 'synth', clips: [] } },
        { op: 'reorder-lanes', laneIds: ['lane-pad', 'lane-vox', 'lane-bass'] },
        { op: 'update-group', groupId: 'g-drums', gainDb: -1.5 },
        { op: 'update-master', gainDb: -0.5, targetLufs: -14 },
      ],
    });
    expect(batch.status).toBe(200);
    expect(batch.body.revision).toBe(2);
    expect(batch.body.lastExternalEdit).toMatchObject({ client: 'mix-agent', op: 'mix-lane (+8)' });
    expect(batch.body.lanes.map((l) => l.id)).toEqual(['lane-pad', 'lane-vox', 'lane-bass']);
    expect(batch.body.lanes[1].clips.map((c) => c.id)).toEqual(['clip-1', 'clip-2', 'clip-3']);
    expect(batch.body.groups[0].gainDb).toBe(-1.5);
    expect(batch.body.master).toMatchObject({ gainDb: -0.5, targetLufs: -14 });

    // Stale expectedRevision returns 409 and leaves stored session untouched.
    const stale = await api('post', `${base}/edits`, {
      expectedRevision: 1,
      client: 'late-agent',
      edits: [{ op: 'mix-lane', laneId: 'lane-vox', gainDb: 6 }],
    });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ code: 'REVISION_CONFLICT', context: { revision: 2, expectedRevision: 1 } });

    // Partial failure (op #1 valid, op #2 targets missing clip) leaves stored session completely untouched.
    const partialMissing = await api('post', `${base}/edits`, {
      expectedRevision: 2,
      client: 'mix-agent',
      edits: [
        { op: 'mix-lane', laneId: 'lane-vox', gainDb: 6 },
        { op: 'delete-clip', laneId: 'lane-vox', clipId: 'clip-does-not-exist' },
      ],
    });
    expect(partialMissing.status).toBe(404);
    const afterMissing = (await api('get', base)).body;
    expect(afterMissing.revision).toBe(2);
    expect(afterMissing.lanes.find((l) => l.id === 'lane-vox').gainDb).toBe(-4);

    // Partial failure (op #1 valid, op #2 violates routing by pointing at unknown mix group) rolls back completely.
    const partialRouting = await api('post', `${base}/edits`, {
      expectedRevision: 2,
      edits: [
        { op: 'mix-lane', laneId: 'lane-vox', gainDb: 3 },
        { op: 'mix-lane', laneId: 'lane-bass', groupId: 'g-nonexistent' },
      ],
    });
    expect(partialRouting.status).toBe(400);
    const afterRouting = (await api('get', base)).body;
    expect(afterRouting.revision).toBe(2);
    expect(afterRouting.lanes.find((l) => l.id === 'lane-vox').gainDb).toBe(-4);

    // Missing expectedRevision or invalid client rejected with 400.
    expect((await api('post', `${base}/edits`, { edits: [{ op: 'mix-lane', laneId: 'lane-vox', muted: true }] })).status).toBe(400);
    expect((await api('post', `${base}/edits`, {
      expectedRevision: 2, client: 'bad client', edits: [{ op: 'mix-lane', laneId: 'lane-vox', muted: true }],
    })).status).toBe(400);
  });

  it('loads legacy rows without revision as revision 1 and increments cleanly on first edit', async () => {
    const legacyId = 'daw-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    await mkdir(PATHS.data, { recursive: true });
    const filePath = join(PATHS.data, 'daw-sessions.json');
    const existing = JSON.parse(await readFile(filePath, 'utf8').catch(() => '[]'));
    existing.push({
      id: legacyId,
      title: 'Legacy row',
      bpm: 120,
      timeSignature: [4, 4],
      key: null,
      bars: 8,
      sampleRate: 48000,
      loopRange: null,
      sections: [],
      master: { gainDb: 0, limiterTruePeak: true, targetLufs: null, preserveDynamics: false, eq: { lowDb: 0, midDb: 0, highDb: 0 } },
      groups: [],
      lanes: [],
      ingredients: [],
      bounces: [],
      importedCodeInert: false,
      createdAt: '2026-10-01T00:00:00.000Z',
      updatedAt: '2026-10-01T00:00:00.000Z',
      deleted: false,
    });
    await writeFile(filePath, JSON.stringify(existing));

    const loaded = await api('get', `/sessions/${legacyId}`);
    expect(loaded.status).toBe(200);
    expect(loaded.body.revision).toBe(1);

    const updated = await api('post', `/sessions/${legacyId}/edits`, {
      expectedRevision: 1,
      client: 'migrator',
      edits: [{ op: 'update-master', gainDb: -2 }],
    });
    expect(updated.status).toBe(200);
    expect(updated.body.revision).toBe(2);
    expect(updated.body.master.gainDb).toBe(-2);
  });
});
