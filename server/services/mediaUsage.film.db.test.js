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
const musicVideoIds = [];
const { createWork, saveDraftBody, editActiveDraftBody, snapshotDraft, setActiveDraft } = await import('./writersRoom/local.js');
const { insertFilmTake } = await import('../lib/film/filmScript.js');
const { getMediaUsageIndex, assertMediaDeletable } = await import('./mediaUsage.js');
const { getWorkForSync, mergeWorksFromSync } = await import('./writersRoom/sync.js');
const { applyPulledDraftBody } = await import('./writersRoom/drafts.js');
const { readScriptText } = await import('./writersRoom/search/scriptText.js');
const { getWork } = await import('./writersRoom/workManifest.js');
const { contentHash } = await import('./writersRoom/textIndex.js');
const musicVideos = await import('./musicVideo/projects/projectsDB.js');

afterAll(async () => {
  if (ready) {
    await query('DELETE FROM writers_room_draft_versions WHERE work_id = ANY($1)', [workIds]);
    await query('DELETE FROM writers_room_works WHERE id = ANY($1)', [workIds]);
    await query('DELETE FROM music_video_projects WHERE id = ANY($1)', [musicVideoIds]);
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

  it('follows a synced script whose row lands before its text (#25980)', async () => {
    const title = `Usage ${randomUUID()}`;
    const work = await createWork({ title, kind: 'screenplay' });
    workIds.push(work.id);
    await saveDraftBody(work.id, script);
    const draftId = work.activeDraftVersionId;
    const newer = `${script}A harbor seal.\n[[TAKE keeper.png | Still 1 | approved]]\n`;
    const sha256 = contentHash(newer);
    const remote = await getWorkForSync(work.id);
    await mergeWorksFromSync([{
      ...remote,
      updatedAt: new Date(Date.parse(remote.updatedAt) + 60_000).toISOString(),
      drafts: remote.drafts.map(d => (d.id === draftId ? { ...d, contentHash: sha256 } : d)),
    }]);

    // Row here, text not: both caches are read now.
    await getMediaUsageIndex();
    expect(await readScriptText(await getWork(work.id))).not.toContain('harbor seal');
    await expect(assertMediaDeletable('image:keeper.png')).rejects.toMatchObject({
      status: 409, code: 'MEDIA_IN_USE', context: { usages: [] },
      message: `The latest text of "${title}" is not on this machine yet, so PortOS cannot tell whether it uses this file.`,
    });
    await expect(assertMediaDeletable('image:keeper.png', { force: true })).resolves.toBeUndefined();
    const before = (await getWork(work.id)).updatedAt;

    expect(await applyPulledDraftBody({ workId: work.id, draftId, sha256 }, Buffer.from(newer), { via: 'sync', peerId: null })).toBe(true);

    expect((await getWork(work.id)).updatedAt).toBe(before);
    expect(await readScriptText(await getWork(work.id))).toContain('harbor seal');
    await expect(assertMediaDeletable('image:keeper.png')).rejects.toMatchObject({
      code: 'MEDIA_IN_USE', context: { usages: [expect.objectContaining({ source: 'film', id: work.id })] },
    });
    await expect(assertMediaDeletable('image:never-used.png')).resolves.toBeUndefined();
  });

  it('refuses to delete a picture only a credits card of an earlier version uses', async () => {
    const title = `Usage ${randomUUID()}`;
    const work = await createWork({ title, kind: 'screenplay' });
    workIds.push(work.id);
    const image = `backdrop-${randomUUID()}.png`;
    const card = encodeURIComponent(JSON.stringify({ credits: { enabled: true, title: 'End', backgroundImageId: image }, artworkImageId: null }));
    await saveDraftBody(work.id, `[[SHOT s1 4s]]\n[[CREDITS ${card}]]\n`);
    const snapshot = await snapshotDraft(work.id, { label: 'Draft 2' });
    await setActiveDraft(work.id, snapshot.drafts.at(-1).id);
    await saveDraftBody(work.id, '[[SHOT s1 4s]]\nNo card.\n');
    await expect(assertMediaDeletable(`image:${image}`)).rejects.toMatchObject({
      status: 409, code: 'MEDIA_IN_USE',
      context: { usages: [expect.objectContaining({ source: 'film', title, role: 'Credits background (earlier version)' })] },
    });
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

describe.skipIf(!ready)('Music video media usage on PostgreSQL', () => {
  it('sees a change that leaves the project\'s own clock alone', async () => {
    const { id, updatedAt } = await musicVideos.createProject({ name: `Usage ${randomUUID()}` });
    musicVideoIds.push(id);
    const image = `hero-${randomUUID()}.png`;
    expect((await getMediaUsageIndex())[`image:${image}`]).toBeUndefined();
    await musicVideos.mutateProjectRecord(id, (project) => ({ project: { ...project, castAndSets: { images: { hero: { imageId: image } } } } }));
    expect((await musicVideos.getProject(id)).updatedAt).toBe(updatedAt);
    expect((await getMediaUsageIndex())[`image:${image}`]).toEqual([expect.objectContaining({ source: 'music-video', id })]);
  });
});
