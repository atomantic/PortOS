/**
 * Postgres-backed round-trip for the music-track DB adapter. SKIPS cleanly when
 * no test DB is reachable; runs only via `npm run test:db` against `portos_test`.
 * Snapshots + restores the `tracks` table. Mirrors albums/db.test.js.
 */

import { describe, it, expect, afterAll, beforeAll, beforeEach, vi } from 'vitest';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { makePathsProxy, lazyTempDataRoot, cleanupTempDataRoots } from '../../lib/mockPathsDataRoot.js';

vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-tracks-db-') }));

import { checkHealth, ensureSchema, query, withTransaction, close } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { contentHashForRecord, flushBaseHashes, __resetBaseHashCacheForTests } from '../../lib/conflictJournal.js';
import { listCodeSongs } from './codeSongs.js';
import { nameLibraryFiles } from './libraryNames.js';
import { listRatedTakes } from './ratedTakes.js';

let dbReady = false;
let skipReason = '';
{
  const health = await checkHealth().catch((e) => ({ connected: false, error: e?.message }));
  if (!health.connected) {
    skipReason = `Postgres not reachable (${health.error || 'no connection'})`;
  } else {
    await ensureSchema().catch(() => {});
    const probe = await query(
      `SELECT EXISTS(SELECT 1 FROM information_schema.tables WHERE table_name = 'tracks') AS ok`,
    ).catch(() => ({ rows: [{ ok: false }] }));
    if (probe.rows?.[0]?.ok) dbReady = true;
    else skipReason = 'tracks table not present';
  }
}

const runDb = requireDbOrSkip('services/tracks/db.test', dbReady, skipReason);

describe.skipIf(!runDb)('tracks DB adapter round-trip', () => {
  let db;
  let snap = [];
  beforeAll(async () => {
    db = await import('./db.js');
    snap = (await query(`SELECT * FROM tracks`)).rows;
  });
  beforeEach(async () => { await query(`DELETE FROM tracks`); });
  afterAll(async () => {
    try {
      await query(`DELETE FROM tracks`).catch(() => {});
      for (const r of snap) {
        await query(
          `INSERT INTO tracks (id, title, data, created_at, updated_at, deleted, deleted_at)
           VALUES ($1,$2,$3::jsonb,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING`,
          [r.id, r.title, JSON.stringify(r.data), r.created_at, r.updated_at, r.deleted, r.deleted_at],
        ).catch(() => {});
      }
    } finally {
      try {
        await close();
      } finally {
        try {
          await flushBaseHashes();
        } finally {
          __resetBaseHashCacheForTests();
          cleanupTempDataRoots();
        }
      }
    }
  });

  it('creates a track and mirrors title into the column', async () => {
    const t = await db.createTrack({ title: 'Intro', engine: 'acestep', audioFilename: 'music-1.mp3' });
    expect(t.id).toMatch(/^track-/);
    const col = (await query(`SELECT title FROM tracks WHERE id = $1`, [t.id])).rows[0];
    expect(col.title).toBe('Intro');
    expect(await db.getTrack(t.id)).toEqual(t);
  });

  it('listTracks excludes tombstones; update preserves absent keys', async () => {
    const live = await db.createTrack({ title: 'Live' });
    const dead = await db.createTrack({ title: 'Dead' });
    await db.deleteTrack(dead.id);
    expect((await db.listTracks()).map((t) => t.id)).toEqual([live.id]);
    const next = await db.updateTrack(live.id, { prompt: 'warm' });
    expect(next.title).toBe('Live');
    expect(next.prompt).toBe('warm');
  });

  it('writes provenance inside the owning music transaction and clears it on a direct replay', async () => {
    const track = { id: 'track-bundled', title: 'Bundled audio', updatedAt: '2026-01-01T00:00:00Z' };
    await withTransaction(async (client) => {
      await db.mergeTracksFromSync([track], { bundledByPeerId: 'peer-a', client });
      expect(await db.getTrack(track.id, { client })).toMatchObject({ bundledByPeerId: 'peer-a' });
      // An independent reader cannot see the bundle until this transaction commits.
      expect(await db.getTrack(track.id)).toBeNull();
    });
    expect(await db.getTrack(track.id)).toMatchObject({ bundledByPeerId: 'peer-a' });
    expect(await db.mergeTracksFromSync([track])).toEqual({ applied: false, count: 0 });
    expect(await db.getTrack(track.id)).not.toHaveProperty('bundledByPeerId');
  });

  it('mergeTracksFromSync: newer wins, older loses', async () => {
    const t = await db.createTrack({ title: 'Local' });
    expect(await db.mergeTracksFromSync([{ ...t, title: 'Old', updatedAt: '2000-01-01T00:00:00.000Z' }])).toEqual({ applied: false, count: 0 });
    expect(await db.mergeTracksFromSync([{ ...t, title: 'Fresh', updatedAt: '2099-01-01T00:00:00.000Z' }])).toEqual({ applied: true, count: 1 });
    expect((await db.getTrack(t.id)).title).toBe('Fresh');
    const bases = JSON.parse(await readFile(
      join(lazyTempDataRoot('portos-tracks-db-'), 'sharing', 'sync_base_hashes.json'), 'utf8',
    ));
    expect(bases[`track:${t.id}`].h)
      .toBe(contentHashForRecord('track', await db.getTrack(t.id)));
  });

  it('SQL JSONB projections match pure JS helpers across multi-take, malformed, legacy, and tombstoned rows', async () => {
    const bigSource = `// ${'x'.repeat(16 * 1024)}\nexport default song({ bpm: 128 }, {});`;
    const bigLyrics = `verse ${'la '.repeat(500)}`;

    const multiCode = await db.createTrack({
      title: 'Night Drive',
      artist: 'Studio Band',
      engine: 'code',
      durationSec: 64,
      audioFilename: 'night-3.wav',
      lyrics: bigLyrics,
      prompt: 'unused track prompt',
      renders: [
        {
          id: 'r-strudel',
          audioFilename: 'night-1.wav',
          title: 'Sketch',
          engine: 'code',
          durationSec: 30,
          createdAt: '2026-01-01T00:00:00.000Z',
          codeProvenance: { language: 'strudel', source: 's("bd")', settings: { tempoBpm: 110, durationSec: 30 } },
          rating: 'down',
          note: 'too sparse',
          prompt: 'minimal pulse',
        },
        {
          id: 'r-synth-tie-1',
          audioFilename: 'night-2.wav',
          title: 'Tie A',
          engine: 'code',
          durationSec: 45,
          createdAt: '2026-01-03T00:00:00.000Z',
          codeProvenance: { language: 'walzer', source: bigSource, settings: { tempoBpm: 120, durationSec: 45 } },
        },
        {
          id: 'r-synth-tie-2',
          audioFilename: 'night-3.wav',
          title: 'Tie B',
          engine: 'code',
          durationSec: 64,
          createdAt: '2026-01-03T00:00:00.000Z',
          codeProvenance: { language: 'synth', source: bigSource, settings: { tempoBpm: 128, durationSec: 64 } },
          rating: 'up',
          note: 'keeper',
          prompt: 'fallback prompt',
          authoredPrompt: 'authored synthwave',
          lyrics: 'drive all night',
          source: 'upload',
        },
        {
          id: 'r-non-code',
          audioFilename: 'night-4.wav',
          title: 'Unrated Mix',
          engine: 'acestep',
          durationSec: 70,
          createdAt: '2026-01-04T00:00:00.000Z',
        },
      ],
    });

    const scTrack = await db.createTrack({
      title: 'Rain Pulse',
      artist: 'Ambient Lab',
      engine: 'code',
      durationSec: 90,
      audioFilename: 'rain-1.wav',
      renders: [
        {
          id: 'r-sc',
          audioFilename: 'rain-1.wav',
          engine: 'code',
          createdAt: '2026-01-02T12:00:00.000Z',
          codeProvenance: { language: 'supercollider', source: 'Pbind(\\degree, 0)', settings: { tempoBpm: 118.5, durationSec: 90 } },
          rating: 'up',
          prompt: 'rainy textures',
        },
      ],
    });

    const deletedTrack = await db.createTrack({
      title: 'Deleted Track',
      artist: 'Ghost',
      audioFilename: 'ghost.wav',
      renders: [
        {
          id: 'r-ghost',
          audioFilename: 'ghost.wav',
          title: 'Ghost Take',
          createdAt: '2026-01-09T00:00:00.000Z',
          codeProvenance: { language: 'synth', source: 'ghost source', settings: { tempoBpm: 140 } },
          rating: 'up',
          note: 'should never appear',
        },
      ],
    });
    await db.deleteTrack(deletedTrack.id);

    // Insert raw legacy / malformed JSONB rows directly to verify jsonb_typeof guards and backfill parity.
    await query(
      `INSERT INTO tracks (id, title, data, created_at, updated_at, deleted, deleted_at)
       VALUES
         ($1, $2, $3::jsonb, $4, $4, FALSE, NULL),
         ($5, $6, $7::jsonb, $8, $8, FALSE, NULL),
         ($9, $10, $11::jsonb, $12, $12, FALSE, NULL)`,
      [
        'track-missing-renders', 'Missing Renders',
        JSON.stringify({ id: 'track-missing-renders', title: 'Missing Renders', createdAt: '2026-01-05T00:00:00.000Z', updatedAt: '2026-01-05T00:00:00.000Z' }),
        '2026-01-05T00:00:00.000Z',
        'track-legacy-pointer', 'Legacy Pointer',
        JSON.stringify({ id: 'track-legacy-pointer', title: 'Legacy Pointer', audioFilename: 'legacy.mp3', durationSec: 18, createdAt: '2026-01-06T00:00:00.000Z', updatedAt: '2026-01-06T00:00:00.000Z' }),
        '2026-01-06T00:00:00.000Z',
        'track-bad-renders', 'Bad Renders',
        JSON.stringify({ id: 'track-bad-renders', title: 'Bad Renders', renders: 'not-an-array', chiptuneScore: { tracks: [] }, waveSketch: { strokes: [] }, createdAt: '2026-01-07T00:00:00.000Z', updatedAt: '2026-01-07T00:00:00.000Z' }),
        '2026-01-07T00:00:00.000Z',
      ],
    );

    const fullTracks = await db.listTracks();

    // 1. Code songs parity
    const sqlCodeAll = await db.listCodeSongRows();
    expect(sqlCodeAll).toEqual(listCodeSongs(fullTracks));
    expect(sqlCodeAll.map((r) => [r.trackId, r.renderId, r.language])).toEqual([
      [multiCode.id, 'r-synth-tie-2', 'synth'],
      [scTrack.id, 'r-sc', 'supercollider'],
    ]);
    expect(JSON.stringify(sqlCodeAll)).not.toContain(bigSource.slice(0, 64));
    expect(await db.listCodeSongRows({ language: 'synth' })).toEqual(listCodeSongs(fullTracks, { language: 'synth' }));
    expect(await db.listCodeSongRows({ language: 'strudel' })).toEqual(listCodeSongs(fullTracks, { language: 'strudel' }));
    expect(await db.listCodeSongRows({ q: 'rain supercollider' })).toEqual(listCodeSongs(fullTracks, { q: 'rain supercollider' }));

    // 2. Library names parity
    const files = [
      { filename: 'night-3.wav' },
      { filename: 'night-1.wav' },
      { filename: 'night-4.wav' },
      { filename: 'rain-1.wav' },
      { filename: 'legacy.mp3' },
      { filename: 'ghost.wav' },
      { filename: 'unlinked.wav' },
    ];
    const projectedLibTracks = await db.listTrackLibraryNames();
    expect(nameLibraryFiles(files, { tracks: projectedLibTracks, soundtracks: [], projects: [] }))
      .toEqual(nameLibraryFiles(files, { tracks: fullTracks, soundtracks: [], projects: [] }));
    const serializedLib = JSON.stringify(projectedLibTracks);
    expect(serializedLib).not.toContain('codeProvenance');
    expect(serializedLib).not.toContain('chiptuneScore');
    expect(serializedLib).not.toContain('waveSketch');
    expect(serializedLib).not.toContain(bigLyrics.slice(0, 64));

    // 3. Rated takes parity
    const sqlRatedAll = await db.listRatedTakeRows();
    expect(sqlRatedAll).toEqual(listRatedTakes(fullTracks));
    expect(sqlRatedAll.map((r) => r.renderId)).toEqual(['r-synth-tie-2', 'r-sc', 'r-strudel']);
    expect(await db.listRatedTakeRows({ rating: 'up' })).toEqual(listRatedTakes(fullTracks, { rating: 'up' }));
    expect(await db.listRatedTakeRows({ rating: 'down' })).toEqual(listRatedTakes(fullTracks, { rating: 'down' }));
    const serializedRated = JSON.stringify(sqlRatedAll);
    expect(serializedRated).not.toContain('r-non-code');
    expect(serializedRated).not.toContain('r-ghost');
    expect(serializedRated).not.toContain(bigSource.slice(0, 64));

    // 4. DAW track summaries parity with listDawProjects() library projection
    const normalizeCodeLang = (language) => (language === 'walzer' ? 'synth' : language || '');
    const expectedCodeByTrack = new Map(listCodeSongs(fullTracks).map(({ trackId, language }) => [trackId, normalizeCodeLang(language)]));
    const expectedDawLibrary = fullTracks.map((track) => {
      const language = expectedCodeByTrack.get(track.id) || undefined;
      return {
        trackId: track.id,
        title: track.title,
        ...(track.artist ? { artist: track.artist } : {}),
        ...(language ? { language } : {}),
        ...(track.engine ? { engine: track.engine } : {}),
        ...(track.durationSec ? { durationSec: track.durationSec } : {}),
        ...(track.audioFilename ? { audioFilename: track.audioFilename } : {}),
        renderCount: Array.isArray(track.renders) ? track.renders.length : 0,
        updatedAt: track.updatedAt || track.createdAt,
      };
    });
    const sqlDawRows = await db.listDawTrackSummaries();
    const projectedDawLibrary = sqlDawRows.map((track) => {
      const language = normalizeCodeLang(track.codeLanguage) || undefined;
      return {
        trackId: track.id,
        title: track.title,
        ...(track.artist ? { artist: track.artist } : {}),
        ...(language ? { language } : {}),
        ...(track.engine ? { engine: track.engine } : {}),
        ...(track.durationSec ? { durationSec: track.durationSec } : {}),
        ...(track.audioFilename ? { audioFilename: track.audioFilename } : {}),
        renderCount: track.renderCount,
        updatedAt: track.updatedAt || track.createdAt,
      };
    });
    expect(projectedDawLibrary).toEqual(expectedDawLibrary);
    expect(sqlDawRows.find((r) => r.id === 'track-missing-renders')?.renderCount).toBe(0);
    expect(sqlDawRows.find((r) => r.id === 'track-legacy-pointer')?.renderCount).toBe(1);
    expect(sqlDawRows.find((r) => r.id === 'track-bad-renders')?.renderCount).toBe(0);
    for (const row of sqlDawRows) {
      expect(row).not.toHaveProperty('renders');
      expect(row).not.toHaveProperty('codeProvenance');
      expect(row).not.toHaveProperty('lyrics');
      expect(row).not.toHaveProperty('chiptuneScore');
      expect(row).not.toHaveProperty('waveSketch');
    }
  });
});
