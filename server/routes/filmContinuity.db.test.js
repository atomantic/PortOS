/**
 * Film on the shared continuity ledger (#25124), end to end through the Writers Room and
 * continuity routes against PostgreSQL: a fixture screenplay, mocked media queue, no renders.
 */
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkHealth, close, ensureSchema, query, withTransaction } from '../lib/db.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';
import { continuityDdl } from '../lib/db/schema/continuity.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import express from '../lib/http/index.js';
import { lazyTempDataRoot } from '../lib/mockPathsDataRoot.js';
import { request } from '../lib/testHelper.js';

const ROOT = 'portos-film-continuity-db-';
const state = vi.hoisted(() => ({ enqueue: vi.fn() }));
// Both modules: the gallery resolver reads `paths.js`, the stores read `fileUtils.js`.
vi.mock('../lib/paths.js', async (importOriginal) => {
  const { makePathsProxy, lazyTempDataRoot } = await import('../lib/mockPathsDataRoot.js');
  return makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-continuity-db-') });
});
vi.mock('../lib/fileUtils.js', async (importOriginal) => {
  const { makePathsProxy, lazyTempDataRoot } = await import('../lib/mockPathsDataRoot.js');
  return makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-film-continuity-db-') });
});
// Writers Room and the ledger both on PostgreSQL, as on a real install.
vi.mock('../lib/pgFileFacade.js', async importOriginal => {
  const actual = await importOriginal();
  return {
    ...actual,
    isFileBackend: () => false,
    createPgFileFacade: options => actual.createPgFileFacade({ ...options, isFile: () => false }),
    createRecordStoreBackendSelector: options => actual.createRecordStoreBackendSelector({ ...options, isTestMode: () => false }),
  };
});
vi.mock('../services/instances.js', async importOriginal => {
  const { mockNoPeers } = await import('../lib/mockPathsDataRoot.js');
  return mockNoPeers(await importOriginal());
});
vi.mock('../services/sharing/peerSync.js', async () => (await import('../lib/mockPathsDataRoot.js')).mockNoPeerSync());
vi.mock('../services/catalog/catalogExtraction.js', () => ({ scanProseForIngredientRefs: vi.fn(async () => []) }));
vi.mock('../services/catalog/catalogDB.js', async (original) => ({ ...await original(), listIngredientsForRef: async () => [] }));
vi.mock('../services/settings.js', () => ({ getSettings: async () => ({ imageGen: { mode: 'codex', codex: { enabled: true } } }) }));
vi.mock('../services/mediaJobQueue/index.js', async (original) => ({
  ...await original(), enqueueJob: state.enqueue, assertMediaQueueRoom: () => {}, listJobs: () => [],
}));

const health = await checkHealth();
const runDb = requireDbOrSkip('routes/filmContinuity.db.test', health.connected, health.error);
if (runDb) await ensureSchema();

const { default: writersRoomRoutes } = await import('./writersRoom.js');
const { default: continuityRoutes } = await import('./continuity.js');
const { snapshotDraft, setActiveDraft, deleteWork, createWork } = await import('../services/writersRoom/local.js');
const { saveContinuityReport } = await import('../services/continuityAudit/reports.js');
const { continuityFactsHash, continuityForRender, renderContinuityShot } = await import('../services/continuityAudit/renderInputs.js');

const app = express();
app.use(express.json());
app.use('/api/writers-room', writersRoomRoutes);
app.use('/api/continuity', continuityRoutes);
app.use(errorMiddleware);

const works = new Set();
afterAll(async () => {
  if (runDb) {
    for (const id of works) {
      await query('DELETE FROM continuity_entities WHERE scope_id = $1', [id]);
      await query('DELETE FROM continuity_reports WHERE project_id = $1', [id]);
      await query('DELETE FROM continuity_shot_settings WHERE project_id = $1', [id]);
      await query('DELETE FROM writers_room_draft_versions WHERE work_id = $1', [id]);
      await query('DELETE FROM writers_room_works WHERE id = $1', [id]);
    }
  }
  await rm(lazyTempDataRoot(ROOT), { recursive: true, force: true });
  await close();
});

beforeEach(() => {
  let next = 0;
  state.enqueue.mockReset().mockImplementation(async () => ({ jobId: `still-${++next}`, position: next }));
});

// Front and reverse views of the bag, the set-down and an empty-handed departure.
const SCRIPT = [
  'INT. STATION - DAY',
  '[[SHOT front 4s | Mara walks toward camera]]', 'Mara crosses the platform, bag on her shoulder.',
  '[[SHOT reverse 4s | Reverse angle from behind Mara]]', 'She heads for the bench.',
  '[[SHOT setdown 4s | Mara sets the bag down]]', 'She lowers the bag onto the bench.',
  '[[SHOT depart 4s | Mara leaves]]', 'She walks away.',
].join('\n');
const details = (description, extra = {}) => ({ description, dimensions: '', negatives: [], referenceImages: [], ...extra });
const LEFT = { frame: 'anatomical', value: 'left' };

async function film(body = SCRIPT) {
  const work = (await request(app).post('/api/writers-room/works').send({ title: 'Example Platform', kind: 'screenplay' })).body;
  works.add(work.id);
  expect((await request(app).put(`/api/writers-room/works/${work.id}/draft`).send({ body })).status).toBe(200);
  const saved = (await request(app).get(`/api/writers-room/works/${work.id}`)).body;
  return { workId: work.id, draft: saved.drafts.find(item => item.id === saved.activeDraftVersionId) };
}

const ledgerPath = (workId, query = '') => `/api/continuity/film/${workId}${query}`;
const bind = (workId, shotId, entityId, input, draftId) => request(app)
  .put(`${ledgerPath(workId)}/shots/${shotId}/bindings/${entityId}${draftId ? `?draftId=${draftId}` : ''}`)
  .send({ muted: false, override: null, fromSeconds: null, range: { kind: 'shot' }, ...input });
const entity = async (workId, input) => (await request(app).post(`${ledgerPath(workId)}/entities`).send(input)).body;
const chipsFor = async (workId, shotId, draftId) => (await request(app)
  .get(`${ledgerPath(workId)}/shots/${shotId}${draftId ? `?draftId=${draftId}` : ''}`)).body.chips;

async function stagedBag() {
  const { workId, draft } = await film();
  const bag = await entity(workId, { name: 'Canvas bag', type: 'rig_or_wardrobe', ...details('Strap over the shoulder', { side: LEFT }) });
  const down = await entity(workId, { name: 'Bag set down', type: 'state_transition', ...details('The bag rests on the bench; her hands are empty') });
  const umbrella = await entity(workId, { name: 'Umbrella', type: 'prop', status: 'suggested', ...details('A folded umbrella') });
  expect((await bind(workId, 'front', bag.id, { range: { kind: 'through', shotId: 'setdown' } })).status).toBe(200);
  // The deliberate exception: in the reverse view the strap has slipped to her forearm.
  expect((await bind(workId, 'reverse', bag.id, { override: { description: 'Strap slipped to the forearm' } })).status).toBe(200);
  expect((await bind(workId, 'setdown', down.id, { range: { kind: 'onward' }, fromSeconds: 2 })).status).toBe(200);
  expect((await bind(workId, 'depart', umbrella.id, {})).status).toBe(200);
  return { workId, draft, bag, down, umbrella };
}

describe.skipIf(!runDb)('Film continuity ledger', () => {
  it('keeps the anatomical side through a reverse view, scopes the exception and changes state from the set-down', async () => {
    const { workId, bag, down } = await stagedBag();
    const [front, reverse, setdown, depart] = await Promise.all(['front', 'reverse', 'setdown', 'depart'].map(shot => chipsFor(workId, shot)));
    const side = "the subject's own left (anatomical side, not screen direction)";
    expect(front.map(chip => chip.id)).toEqual([bag.id]);
    expect(front[0].text).toContain('Canvas bag: Strap over the shoulder');
    expect(front[0].text).toContain(side);
    expect(front[0].text).toContain('screen right when the subject faces the camera');
    expect(reverse[0].text).toContain('Strap slipped to the forearm');
    expect(reverse[0].text).toContain(side);
    // The exception does not leak into the next shot the range covers.
    expect(setdown.map(chip => chip.id).sort()).toEqual([bag.id, down.id].sort());
    expect(setdown.find(chip => chip.id === bag.id).text).toContain('Strap over the shoulder');
    expect(setdown.find(chip => chip.id === down.id)).toMatchObject({ fromSeconds: 2 });
    // Empty-handed departure: the bag range has ended, the set-down state carries on, the suggestion is not sent.
    expect(depart.map(chip => chip.id)).toEqual([down.id]);
    expect(depart[0].fromSeconds).toBeNull();

    const ledger = (await request(app).get(ledgerPath(workId, '?shotId=depart'))).body;
    // The bag's range ends mid-scene, and the set-down that names it explains why.
    expect(ledger).toMatchObject({ shotIds: ['front', 'reverse', 'setdown', 'depart'], rangeIssues: [], coverageGaps: [] });
    expect(ledger.entities.find(row => row.name === 'Umbrella').status).toBe('suggested');
  });

  it('sends the same continuity to the stills preview, the queued stills and the ledger', async () => {
    const { workId, draft } = await stagedBag();
    const snapshot = { draftVersionId: draft.id, expectedContentHash: draft.contentHash, shotIds: ['front', 'reverse', 'depart'] };
    const preview = await request(app).post(`/api/writers-room/works/${workId}/film/stills/preview`).send(snapshot);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    const queued = await request(app).post(`/api/writers-room/works/${workId}/film/stills`).send(snapshot);
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    const jobs = state.enqueue.mock.calls.map(([job]) => job.params);
    for (const [index, shotId] of snapshot.shotIds.entries()) {
      const chips = await chipsFor(workId, shotId, draft.id);
      const continuityAdditions = additions => additions.filter(addition => addition.id.startsWith('continuity-'))
        .map(({ id, label, text }) => ({ id, label, text }));
      const expected = chips.map(chip => ({ id: `continuity-${chip.id}`, label: chip.label, text: chip.text }));
      const shown = preview.body.shots.find(shot => shot.shotId === shotId);
      expect(continuityAdditions(shown.promptAdditions)).toEqual(expected);
      expect(continuityAdditions(jobs[index].promptAdditions)).toEqual(expected);
      for (const chip of chips) {
        expect(shown.sentPrompt).toContain(chip.text);
        expect(jobs[index].prompt).toContain(chip.text);
      }
      expect(jobs[index].filmShot).toMatchObject({ workId, draftId: draft.id, shotId });
    }
  });

  it('snapshots bindings into a new version, keeps earlier versions intact and restores them', async () => {
    const { workId, draft, bag } = await stagedBag();
    const next = await snapshotDraft(workId, { label: 'Revision' });
    const nextId = next.activeDraftVersionId;
    expect(nextId).not.toBe(draft.id);
    expect(await chipsFor(workId, 'reverse', nextId)).toEqual(await chipsFor(workId, 'reverse', draft.id));
    // Edit the new version: the earlier one keeps its exception; writes to it are stale.
    expect((await bind(workId, 'reverse', bag.id, { muted: true }, nextId)).status).toBe(200);
    expect(await chipsFor(workId, 'reverse', nextId)).toEqual([]);
    expect((await chipsFor(workId, 'reverse', draft.id))[0].text).toContain('Strap slipped to the forearm');
    const stale = await bind(workId, 'reverse', bag.id, { muted: true }, draft.id);
    expect(stale.status).toBe(409);
    expect(stale.body.code).toBe('CONTINUITY_DRAFT_STALE');
    expect((await request(app).delete(`${ledgerPath(workId)}/shots/reverse/bindings/${bag.id}?draftId=${draft.id}`)).status).toBe(409);
    // Restore the earlier version: its facts come back as they were, and it is editable again.
    await setActiveDraft(workId, draft.id);
    expect((await request(app).get(ledgerPath(workId))).body.draftId).toBe(draft.id);
    expect((await chipsFor(workId, 'reverse'))[0].text).toContain('Strap slipped to the forearm');
    expect((await bind(workId, 'reverse', bag.id, { muted: true }, draft.id)).status).toBe(200);
  });

  it('surfaces range endpoints lost to a reorder or deletion and refuses provisional shots', async () => {
    const { workId, bag } = await stagedBag();
    const current = (await request(app).get(`/api/writers-room/works/${workId}`)).body;
    const active = current.drafts.find(item => item.id === current.activeDraftVersionId);
    // Delete the set-down shot (the bag range's end) and move the reverse view before the front one.
    const reordered = [
      'INT. STATION - DAY',
      '[[SHOT reverse 4s | Reverse angle from behind Mara]]', 'She heads for the bench.',
      '[[SHOT front 4s | Mara walks toward camera]]', 'Mara crosses the platform.',
      '[[SHOT depart 4s | Mara leaves]]', 'She walks away.',
      'EXT. STREET - DAY', 'A provisional shot with no SHOT note.',
    ].join('\n');
    const saved = await request(app).put(`/api/writers-room/works/${workId}/draft`)
      .send({ body: reordered, baseDraft: { id: active.id, contentHash: active.contentHash } });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const ledger = (await request(app).get(ledgerPath(workId))).body;
    expect(ledger.rangeIssues).toEqual(expect.arrayContaining([
      { entityId: bag.id, shotId: 'front', endShotId: 'setdown', reason: 'end-missing' },
      expect.objectContaining({ shotId: 'setdown', reason: 'start-missing' }),
    ]));
    // Nothing is silently extended: the orphaned bag range applies nowhere.
    expect((await chipsFor(workId, 'front')).some(chip => chip.id === bag.id)).toBe(false);
    const provisional = ledger.shotIds.at(-1);
    expect(provisional).toMatch(/^auto-/);
    const refused = await bind(workId, provisional, bag.id, {});
    expect(refused.status).toBe(422);
    expect(refused.body.code).toBe('CONTINUITY_SHOT_PROVISIONAL');
    expect((await bind(workId, 'front', bag.id, { range: { kind: 'through', shotId: provisional } })).status).toBe(422);
    // A `through` end now before its start is reported too.
    expect((await bind(workId, 'front', bag.id, { range: { kind: 'through', shotId: 'depart' } })).status).toBe(200);
    await query(`UPDATE shot_continuity_bindings SET data = jsonb_set(data, '{range}', '{"kind":"through","shotId":"reverse"}')
      WHERE project_kind = 'film' AND project_id = $1 AND shot_id = 'front'`, [workId]);
    expect((await request(app).get(ledgerPath(workId))).body.rangeIssues)
      .toEqual(expect.arrayContaining([{ entityId: bag.id, shotId: 'front', endShotId: 'reverse', reason: 'end-before-start' }]));
  });

  it('gives a new shot no id that continuity still names for a removed one', async () => {
    const kept = ['shot-3', 'shot-3-2', 'shot-3-3', 'shot-3-4'];
    const { workId, draft } = await film(['INT. STATION - DAY', ...['shot-1', 'shot-2', ...kept].flatMap((id) => [`[[SHOT ${id} 2s]]`, 'She waits.'])].join('\n'));
    const bag = await entity(workId, { name: 'Canvas bag', type: 'prop', ...details('A canvas bag') });
    expect((await bind(workId, 'shot-1', bag.id, { range: { kind: 'through', shotId: 'shot-3-2' } })).status).toBe(200);
    expect((await bind(workId, 'shot-3', bag.id, {})).status).toBe(200);
    await query("INSERT INTO continuity_shot_settings VALUES ('film', $1, 'shot-3-3', '{}')", [workId]);
    await saveContinuityReport({ kind: 'film', id: workId, draftId: draft.id, shotId: 'shot-3-4' }, {
      jobId: randomUUID(), assetId: randomUUID(), status: 'pass', auditedAt: new Date().toISOString(), frames: [],
    });
    const edit = (contentHash, edits) => request(app).post(`/api/writers-room/works/${workId}/versions/${draft.id}/shot-edits`).send({ contentHash, edits });
    const removed = await edit(draft.contentHash, kept.map((shotId) => ({ op: 'remove', shotId })));
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    const added = await edit(removed.body.contentHash, [{ op: 'insert', afterShotId: 'shot-2', seconds: 2 }]);
    expect(added.body.edits[0].newShotId).toBe('shot-3-5');
  });

  it('warns when a prop stops partway through a scene, and the reported range closes the gap', async () => {
    const { workId } = await film([
      '[[SHOT title 2s | Title card]]', 'A plain title.',
      'INT. DISPATCH OFFICE - DAY',
      '[[SHOT enter 4s | The courier enters]]', 'The courier carries a parcel to the counter.',
      '[[SHOT wait 4s | The courier waits]]', 'They look at the clock.',
      'EXT. STREET - DAY',
      '[[SHOT van 4s | The van outside]]', 'A van idles.',
      'INT. DISPATCH OFFICE - DAY', 'A provisional shot with no SHOT note.',
      '[[SHOT sign 4s | The clerk signs]]', 'The clerk signs a form.',
    ].join('\n'));
    const parcel = await entity(workId, { name: 'Parcel', type: 'prop', ...details('A brown parcel') });
    expect((await bind(workId, 'enter', parcel.id, { override: { description: 'Still wet' } })).status).toBe(200);
    const read = async () => (await request(app).get(ledgerPath(workId))).body;
    const office = 'INT. DISPATCH OFFICE - DAY';
    const ledger = await read();
    // Neither the shot before any heading nor the provisional one has a scene to be missing from.
    expect(ledger.shotScenes).toEqual([null, office, office, 'EXT. STREET - DAY', null, office]);
    expect(ledger.rangeIssues).toEqual([]);
    expect(ledger.coverageGaps).toEqual([
      { entityId: parcel.id, shotId: 'enter', endShotId: 'wait', missingShotIds: ['wait'] },
      { entityId: parcel.id, shotId: 'sign', endShotId: 'sign', missingShotIds: ['sign'] },
    ]);
    for (const gap of ledger.coverageGaps) {
      expect((await bind(workId, gap.shotId, parcel.id, { range: { kind: 'through', shotId: gap.endShotId } })).status).toBe(200);
    }
    expect((await read()).coverageGaps).toEqual([]);
    expect((await chipsFor(workId, 'sign')).map(chip => chip.id)).toEqual([parcel.id]);
    expect(await chipsFor(workId, 'van')).toEqual([]);
  });

  it('refuses unrelated works, unknown drafts and non-Film draft ids, and removes everything with its work', async () => {
    const { workId, bag } = await stagedBag();
    const prose = await createWork({ title: 'Example Story', kind: 'short-story' });
    works.add(prose.id);
    expect((await request(app).get(ledgerPath(prose.id))).status).toBe(404);
    expect((await request(app).get(ledgerPath(`wr-work-${randomUUID()}`))).status).toBe(404);
    expect((await request(app).get(ledgerPath(workId, `?draftId=wr-draft-${randomUUID()}`))).status).toBe(404);
    expect((await request(app).get(`/api/continuity/music-video/${workId}?draftId=x`)).status).toBe(400);
    // A draft removed from the manifest (as a peer merge can) takes its bindings with it.
    const next = await snapshotDraft(workId, { label: 'Revision' });
    const { writeWork, readWork } = await import('../services/writersRoom/db.js');
    const manifest = await readWork(workId);
    await writeWork({ ...manifest, drafts: manifest.drafts.filter(item => item.id === next.activeDraftVersionId) });
    const kept = await query(`SELECT DISTINCT draft_id FROM shot_continuity_bindings WHERE project_kind = 'film' AND project_id = $1`, [workId]);
    expect(kept.rows.map(row => row.draft_id)).toEqual([next.activeDraftVersionId]);

    const shot = { kind: 'film', id: workId, shotId: 'front', draftId: next.activeDraftVersionId };
    await saveContinuityReport(shot, { jobId: randomUUID(), assetId: randomUUID(), status: 'pass', auditedAt: new Date().toISOString(), frames: [] });
    await deleteWork(workId);
    const left = await query(`SELECT
      (SELECT count(*)::int FROM continuity_entities WHERE scope_kind = 'film' AND scope_id = $1) AS entities,
      (SELECT count(*)::int FROM shot_continuity_bindings WHERE project_kind = 'film' AND project_id = $1) AS bindings,
      (SELECT count(*)::int FROM continuity_reports WHERE project_kind = 'film' AND project_id = $1) AS reports`, [workId]);
    expect(left.rows[0]).toEqual({ entities: 0, bindings: 0, reports: 0 });
    expect(bag.scope).toEqual({ kind: 'film', id: workId });
  });

  it('flags only the audits whose shot facts changed', async () => {
    const { workId, draft, bag } = await stagedBag();
    const audit = async (shotId) => {
      const shot = { kind: 'film', id: workId, draftId: draft.id, shotId };
      const { chips } = await continuityForRender(shot);
      const assetId = randomUUID();
      await saveContinuityReport(shot, {
        jobId: randomUUID(), assetId, status: 'pass', auditedAt: new Date().toISOString(), frames: [],
        factsHash: continuityFactsHash(chips), draftId: draft.id,
      });
      return assetId;
    };
    const [frontAsset, departAsset] = [await audit('front'), await audit('depart')];
    const read = async assetId => (await request(app).get(`/api/continuity/assets/${assetId}`)).body.factsChanged;
    expect([await read(frontAsset), await read(departAsset)]).toEqual([false, false]);
    expect((await request(app).put(`${ledgerPath(workId)}/entities/${bag.id}`)
      .send({ name: 'Canvas bag', type: 'rig_or_wardrobe', ...details('Leather strap over the shoulder', { side: LEFT }) })).status).toBe(200);
    expect([await read(frontAsset), await read(departAsset)]).toEqual([true, false]);
    // A Film render tag resolves to the same shot the audit and the ledger use.
    expect(renderContinuityShot({ filmShot: { workId, draftId: draft.id, shotId: 'front' } }))
      .toEqual({ kind: 'film', id: workId, draftId: draft.id, shotId: 'front' });
  });
});

describe.skipIf(!runDb)('continuity schema upgrade', () => {
  it('admits Film into a pre-Film ledger and keeps its Music Video, Creative Director and universe rows', async () => {
    const schema = `continuity_upgrade_${randomUUID().replaceAll('-', '')}`;
    // A savepoint-free rollback keeps the shared test database untouched.
    await withTransaction(async (client) => {
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`SET LOCAL search_path TO ${schema}`);
      await client.query(`CREATE TABLE continuity_entities (
        id UUID PRIMARY KEY,
        scope_kind TEXT NOT NULL CHECK (scope_kind IN ('creative-director', 'music-video', 'universe')),
        scope_id TEXT NOT NULL, data JSONB NOT NULL)`);
      await client.query(`CREATE TABLE shot_continuity_bindings (
        project_kind TEXT NOT NULL CHECK (project_kind IN ('creative-director', 'music-video')),
        project_id TEXT NOT NULL, shot_id TEXT NOT NULL,
        entity_id UUID NOT NULL REFERENCES continuity_entities(id) ON DELETE CASCADE,
        data JSONB NOT NULL, PRIMARY KEY (project_kind, project_id, shot_id, entity_id))`);
      const [universe, mv, cd] = [randomUUID(), randomUUID(), randomUUID()];
      await client.query(`INSERT INTO continuity_entities VALUES ($1, 'universe', 'u1', '{}'), ($2, 'music-video', 'mv1', '{}'),
        ($3, 'creative-director', 'cd1', '{}')`, [universe, mv, cd]);
      await client.query(`INSERT INTO shot_continuity_bindings VALUES ('music-video', 'mv1', 's1', $1, '{}'),
        ('music-video', 'mv1', 's1', $2, '{}'), ('creative-director', 'cd1', 's1', $3, '{}')`, [universe, mv, cd]);
      // Twice: the upgrade is idempotent, as every boot runs it.
      for (const statement of [...continuityDdl, ...continuityDdl]) await client.query(statement);
      const { rows } = await client.query('SELECT project_kind, draft_id FROM shot_continuity_bindings ORDER BY project_kind');
      expect(rows).toEqual([
        { project_kind: 'creative-director', draft_id: '' }, { project_kind: 'music-video', draft_id: '' }, { project_kind: 'music-video', draft_id: '' },
      ]);
      const film = randomUUID();
      await client.query(`INSERT INTO continuity_entities VALUES ($1, 'film', 'w1', '{}')`, [film]);
      await client.query(`INSERT INTO shot_continuity_bindings (project_kind, project_id, draft_id, shot_id, entity_id, data)
        VALUES ('film', 'w1', 'd1', 's1', $1, '{}'), ('film', 'w1', 'd2', 's1', $1, '{}'), ('film', 'w1', 'd1', 's1', $2, '{}')`, [film, universe]);
      const { rows: [pk] } = await client.query(`SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid = 'shot_continuity_bindings'::regclass AND contype = 'p'`);
      expect(pk.def).toBe('PRIMARY KEY (project_kind, project_id, draft_id, shot_id, entity_id)');
      await expect(client.query("INSERT INTO continuity_entities VALUES (gen_random_uuid(), 'other', 'x', '{}')")).rejects.toThrow(/check/i);
      throw Object.assign(new Error('rollback'), { rollback: true });
    }).catch(error => {
      if (!error.rollback) throw error;
    });
  });
});
