/** A merge on PostgreSQL: the transaction, the intel copy and the job query. Runs against portos_test only. */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { checkHealth, ensureSchema, query, close } from '../lib/db.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy, mockNoPeers, mockNoPeerSync } from '../lib/mockPathsDataRoot.js';

vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-track-merge-db-') }));
vi.mock('./instances.js', () => mockNoPeers());
vi.mock('./sharing/peerSync.js', () => mockNoPeerSync());
vi.mock('../lib/pgFileFacade.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    isFileBackend: () => false,
    createRecordStoreBackendSelector: (options) => actual.createRecordStoreBackendSelector({ ...options, isTestMode: () => false }),
  };
});

const health = await checkHealth();
const runDb = requireDbOrSkip('trackMerge.db.test', health.connected, health.error);
const jobId = `job-${randomUUID()}`;
const releaseId = `mp-${randomUUID()}`;
const made = { tracks: [], albums: [], sessions: [], sketches: [] };

describe.skipIf(!runDb)('mergeTracks on PostgreSQL', () => {
  let tracks;
  let albums;
  let daw;
  let intel;
  let merge;
  let membership;

  beforeAll(async () => {
    expect((await query('SELECT current_database() AS name')).rows[0].name).toBe('portos_test');
    vi.stubEnv('MEMORY_BACKEND', '');
    await ensureSchema();
    tracks = await import('./tracks/index.js');
    albums = await import('./albums/index.js');
    daw = await import('./dawSessions/index.js');
    intel = await import('./trackAudioIntel/db.js');
    ({ mergeTracks: merge } = await import('./trackMerge.js'));
    membership = await import('./trackAlbumMembership.js');
  });

  afterAll(async () => {
    try {
      await query('DELETE FROM code_animation_jobs WHERE id = $1', [jobId]);
      await query('DELETE FROM media_releases WHERE id = $1', [releaseId]);
      await query('DELETE FROM creative_sketches WHERE id = ANY($1::uuid[])', [made.sketches]);
      await query('DELETE FROM daw_sessions WHERE id = ANY($1::text[])', [made.sessions]);
      await query('DELETE FROM albums WHERE id = ANY($1::text[])', [made.albums]);
      await query('DELETE FROM tracks WHERE id = ANY($1::text[])', [made.tracks]);
    } finally {
      vi.unstubAllEnvs();
      await cleanupTempDataRoots();
      await close();
    }
  });

  const makeTrack = async (title, audioFilename, extra = {}) => {
    const track = await tracks.createTrack({ title, audioFilename, renders: [{ id: `render-${audioFilename}`, audioFilename, ...extra }] });
    made.tracks.push(track.id);
    return track;
  };

  it('moves takes, the album, the DAW session and both takes\' analysis, and names a job that blocks', async () => {
    const kept = await makeTrack('Example merge kept', 'kept.wav');
    const extra = await makeTrack('Example merge extra', 'extra.wav', { rating: 'up' });
    const { id: albumId } = await membership.createAlbumWithTracks({ title: 'Example merge album', trackIds: [extra.id] });
    made.albums.push(albumId);
    const session = await daw.createDawSession({ title: 'Example merge mix', trackId: extra.id });
    made.sessions.push(session.id);
    const sketchId = randomUUID();
    await query(`INSERT INTO creative_sketches (id, instance_id, version, kind, source, title, status, request, media_key)
      VALUES ($1, 'fixture-instance', 1, 'synth', 'commission', 'Example tune', 'ready', '{}'::jsonb, $2)`, [sketchId, `track:${extra.id}`]);
    made.sketches.push(sketchId);
    const row = (trackId, audioFilename, fields) => ({ trackId, audioFilename, audioSha256: 'a'.repeat(64), audioAnalysis: null, lyricCues: null, ...fields });
    await intel.save(row(extra.id, 'extra.wav', { lyricCues: { cues: [] } }));
    // An earlier attempt left a partial copy: its own values stay, its nulls are filled.
    await intel.save(row(kept.id, 'extra.wav', { audioAnalysis: { bpm: 90 } }));

    await query('INSERT INTO code_animation_jobs (id, status, title, data) VALUES ($1, $2, $3, $4::jsonb)',
      [jobId, 'complete', 'Example animation', JSON.stringify({ soundtrack: { trackId: extra.id } })]);
    await expect(merge(extra.id, kept.id)).rejects.toMatchObject({ code: 'TRACK_IN_USE', message: expect.stringContaining('Code Animation "Example animation"') });
    await query('DELETE FROM code_animation_jobs WHERE id = $1', [jobId]);

    // A release whose master cannot be opened still follows the merge instead of blocking it.
    await query('INSERT INTO media_releases (id, data) VALUES ($1, $2::jsonb)',
      [releaseId, JSON.stringify({ name: 'Example release', trackId: extra.id, songTitle: extra.title })]);
    const { getTrackUsage } = await import('./tracks/usage.js');
    expect((await getTrackUsage(extra.id, { all: true })).users).toContainEqual({ kind: 'release', id: releaseId, name: 'Example release' });

    const result = await merge(extra.id, kept.id);

    expect((await query('SELECT data FROM media_releases WHERE id = $1', [releaseId])).rows[0].data)
      .toEqual({ name: 'Example release', trackId: kept.id, songTitle: 'Example merge kept' });

    expect(result.track.renders.map((take) => [take.audioFilename, take.rating])).toEqual([['kept.wav', undefined], ['extra.wav', 'up']]);
    expect(await tracks.getTrack(extra.id)).toBeNull();
    expect((await albums.getAlbum(albumId)).trackIds).toEqual([kept.id]);
    expect((await daw.getDawSession(session.id)).trackId).toBe(kept.id);
    expect((await query('SELECT media_key FROM creative_sketches WHERE id = $1', [sketchId])).rows).toEqual([{ media_key: `track:${kept.id}` }]);
    expect(await intel.read(kept.id, 'extra.wav')).toMatchObject({ audioAnalysis: { bpm: 90 }, lyricCues: { cues: [] } });
  });
});
