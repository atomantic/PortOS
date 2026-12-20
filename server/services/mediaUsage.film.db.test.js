import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { makePathsProxy, createTempDataRoot, mockNoPeers, mockNoPeerSync } from '../lib/mockPathsDataRoot.js';
import { checkHealth, close, ensureSchema, query } from '../lib/db.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';

const fixture = vi.hoisted(() => ({ root: '' }));
vi.mock('../lib/paths.js', async original => {
  const actual = await original();
  const wrapped = makePathsProxy(actual, { dataRoot: () => fixture.root });
  return { ...actual, PATHS: new Proxy({}, { get: (_target, key) => wrapped.PATHS[key] }) };
});
vi.mock('../services/instances.js', async original => mockNoPeers(await original()));
vi.mock('../services/sharing/peerSync.js', () => mockNoPeerSync());
vi.mock('../lib/pgFileFacade.js', async original => ({ ...await original(), isFileBackend: () => false }));
// Test runners pick the Writers Room file backend; this suite is about the PostgreSQL rows the fingerprint reads.
vi.mock('./writersRoom/store.js', async () => {
  const pg = await import('./writersRoom/db.js');
  return { writersRoomStore: () => pg, _resetWritersRoomStore: () => {} };
});

fixture.root = createTempDataRoot('portos-film-usage-');
const health = await checkHealth().catch(error => ({ connected: false, error: error.message }));
const ready = requireDbOrSkip('Film take media usage', health.connected, health.error);
if (ready) await ensureSchema();
const workIds = [];
const { createWork, saveDraftBody, editActiveDraftBody, snapshotDraft, setActiveDraft } = await import('./writersRoom/local.js');
const { insertFilmTake } = await import('../lib/film/filmScript.js');
const { getMediaUsageIndex, assertMediaDeletable } = await import('./mediaUsage.js');

afterAll(async () => {
  if (ready) {
    await query('DELETE FROM writers_room_draft_versions WHERE work_id = ANY($1)', [workIds]);
    await query('DELETE FROM writers_room_works WHERE id = ANY($1)', [workIds]);
    await close();
  }
  await rm(fixture.root, { recursive: true, force: true });
});

const script = `INT. HARBOR - DAY\n\n[[SHOT s1 4s | wide]]\nThe boat drifts in.\n[[TAKE ${'a'.repeat(8)}.png | first]]\n\n[[SHOT s2 3s]]\nA gull lands.\n`;

describe.skipIf(!ready)('Film take media usage on PostgreSQL', () => {
  it('reads takes from saved drafts and sees a take filed afterwards', async () => {
    const work = await createWork({ title: `Usage ${randomUUID()}`, kind: 'screenplay' });
    workIds.push(work.id);
    await saveDraftBody(work.id, script);
    const key = `image:${'a'.repeat(8)}.png`;
    expect((await getMediaUsageIndex())[key]).toEqual([
      expect.objectContaining({ source: 'film', id: work.id, role: 'Shot s1 take', href: `/film/${work.id}/shot/s1` }),
    ]);
    const filed = 'filed-take.png';
    expect((await getMediaUsageIndex())[`image:${filed}`]).toBeUndefined();
    // The same save path the Film take hook uses: no stale answer afterwards.
    await editActiveDraftBody(work.id, work.activeDraftVersionId, body => insertFilmTake(body, 's2', filed, 'Image Gen still'));
    expect((await getMediaUsageIndex())[`image:${filed}`]).toEqual([
      expect.objectContaining({ source: 'film', id: work.id, role: 'Shot s2 take' }),
    ]);
    await expect(assertMediaDeletable(`image:${filed}`)).rejects.toMatchObject({ status: 409, code: 'MEDIA_IN_USE' });
    await expect(assertMediaDeletable(`image:${filed}`, { force: true })).resolves.toBeUndefined();
  });

  it('keeps a take that only an earlier version lists in use after the active version changes', async () => {
    const work = await createWork({ title: `Usage ${randomUUID()}`, kind: 'screenplay' });
    workIds.push(work.id);
    await saveDraftBody(work.id, script.replace('aaaaaaaa', 'only-old'));
    const snapshot = await snapshotDraft(work.id, { label: 'Draft 2' });
    const newest = snapshot.drafts.at(-1).id;
    await setActiveDraft(work.id, newest);
    await saveDraftBody(work.id, script.replace(/\[\[TAKE .*\]\]\n/, ''));
    expect((await getMediaUsageIndex())['image:only-old.png']).toEqual([
      expect.objectContaining({ source: 'film', id: work.id, role: 'Shot s1 take (earlier version)' }),
    ]);
  });
});
