import { afterAll, describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy, mockNoPeers, mockNoPeerSync } from '../lib/mockPathsDataRoot.js';

// Real Music Video and Games stores (file backends under the test runner) over a temp data root.
vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-track-usage-') }));
vi.mock('../services/instances.js', () => mockNoPeers());
vi.mock('../services/sharing/peerSync.js', () => mockNoPeerSync());
// Releases live only in PostgreSQL; the query itself runs in trackMerge.db.test.js.
vi.mock('../services/mediaPublish/releases.js', () => ({
  listReleasesWithSong: async (trackId) => (trackId === 'track-bed' ? [{ id: 'mp-premiere', name: 'Premiere' }] : []),
}));
afterAll(cleanupTempDataRoots);

const { default: tracksRoutes } = await import('./tracks.js');
const { createProject, deleteProject, updateProject } = await import('../services/musicVideo/projects/projects.js');
const { writeRaw } = await import('../services/games/store.js');

const app = express();
app.use(express.json());
app.use('/api/tracks', tracksRoutes);
app.use(errorMiddleware);

const game = (id, name, trackIds) => ({
  id, schemaVersion: 2, appId: 'app-1', name,
  musicBindings: trackIds.map((trackId, i) => ({ id: `${id}-b${i}`, trackId })),
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
});

describe('GET /api/tracks/:id/usage', () => {
  it('lists exactly the live Music Videos and games that use the track', async () => {
    const used = await createProject({ name: 'Used Video', trackId: 'track-shared' });
    const removed = await createProject({ name: 'Removed Video', trackId: 'track-shared' });
    await createProject({ name: 'Other Video', trackId: 'track-other' });
    await createProject({ name: 'Songless Video' });
    await deleteProject(removed.id);
    await writeRaw('game-uses', game('game-uses', 'Uses It', ['track-shared', 'track-other']));
    await writeRaw('game-skips', game('game-skips', 'Skips It', ['track-other']));

    const res = await request(app).get('/api/tracks/track-shared/usage');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ users: [
      { kind: 'Music Video', id: used.id, name: 'Used Video' },
      { kind: 'game', id: 'game-uses', name: 'Uses It' },
    ] });
  });

  it('adds sound beds and releases only for all=1', async () => {
    const bedded = await createProject({ name: 'Rain Video', trackId: 'track-other' });
    await updateProject(bedded.id, { soundBed: { trackId: 'track-bed' } });

    expect((await request(app).get('/api/tracks/track-bed/usage')).body).toEqual({ users: [] });
    expect((await request(app).get('/api/tracks/track-bed/usage?all=1')).body).toEqual({ users: [
      { kind: 'Music Video', id: bedded.id, name: 'Rain Video' },
      { kind: 'release', id: 'mp-premiere', name: 'Premiere' },
    ] });
  });

  it('answers an empty list for a track nothing uses and rejects stray query keys', async () => {
    const res = await request(app).get('/api/tracks/track-unused/usage?all=1');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ users: [] });
    expect((await request(app).get('/api/tracks/track-unused/usage?limit=1')).status).toBe(400);
    expect((await request(app).get('/api/tracks/track-unused/usage?all=yes')).status).toBe(400);
  });
});
