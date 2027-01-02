/**
 * Track file-backend store — CRUD + LWW merge outcomes.
 *
 * Covers the CRUD round-trip + `mergeTracksFromSync` LWW outcomes plus the sync
 * side effects that make federation safe: base-hash seeding and conflict
 * journaling before overwrite. tmpdir-backed.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TEST_DATA_ROOT = mkdtempSync(join(tmpdir(), 'tracks-file-test-'));

vi.mock('../../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, PATHS: { ...actual.PATHS, data: TEST_DATA_ROOT } };
});

vi.mock('../sharing/recordEvents.js', async (importOriginal) => ({
  ...(await importOriginal()),
  emitRecordUpdated: () => {},
  autoSubscribeRecordToAllPeers: async () => {},
}));

const file = await import('./file.js');
const { appendActiveTake, createTrack, getTrack } = await import('./index.js');
const { attachAudioAsRender } = await import('../trackAudioAttach.js');
const cj = await import('../../lib/conflictJournal.js');

function reset() {
  rmSync(join(TEST_DATA_ROOT, 'tracks.json'), { force: true });
  rmSync(join(TEST_DATA_ROOT, 'sharing'), { recursive: true, force: true });
  rmSync(join(TEST_DATA_ROOT, 'conflict-journal'), { recursive: true, force: true });
  cj.__resetBaseHashCacheForTests();
}

const journalEntries = () => cj.conflictJournalStore().loadAll();

// chiptuneScore/chiptunePrompt/waveSketch/waveSketchPrompt default to sanitizeTrack's own untouched shape
// (null/'') so a fixture that omits them hashes identically to what
// mergeTracksFromSync actually persists (the fields participate in the
// content hash as of #2912 — see conflictJournal.js HASH_FIELDS).
const track = (id, extra = {}) => ({
  id, title: id, albumId: '', artistId: '', artist: '', concept: '', lyrics: '', prompt: '',
  engine: '', modelId: '', durationSec: null, audioFilename: '',
  chiptuneScore: null, chiptunePrompt: '', waveSketch: null, waveSketchPrompt: '',
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  deleted: false, deletedAt: null, ...extra,
});

beforeEach(reset);
afterAll(() => rmSync(TEST_DATA_ROOT, { recursive: true, force: true }));

describe('tracks file backend — CRUD', () => {
  it('retains all 20 takes when offline renders and library attaches overlap', async () => {
    const track = await createTrack({ title: 'Fictional draft' });
    const filenames = Array.from({ length: 10 }, (_, i) => [`render-${i}.wav`, `upload-${i}.wav`]);
    await Promise.all(filenames.flatMap(([render, upload]) => [
      appendActiveTake(track.id, { audioFilename: render, engine: 'waveform' }),
      attachAudioAsRender(track.id, upload),
    ]));
    const updated = await getTrack(track.id);
    expect(updated.renders.map((take) => take.audioFilename).sort()).toEqual(filenames.flat().sort());
  });

  it('preserves authored concept, description and lyrics across draft save/read', async () => {
    const authored = { concept: '  Paper moons\n ', prompt: ' \nSoft piano\t ', lyrics: '  [verse]\nKeep the spaces\n  ' };
    const created = await file.createTrack({ title: 'Fictional draft', ...authored });
    expect(await file.getTrack(created.id)).toMatchObject(authored);
    const edited = { concept: ' \nNew concept\t ', prompt: '  New arrangement\n ' };
    await file.updateTrack(created.id, edited);
    expect(await file.getTrack(created.id)).toMatchObject({ ...authored, ...edited });
  });

  it('creates, reads, updates and soft-deletes a track', async () => {
    const created = await file.createTrack({ title: 'Intro', audioFilename: 'music-1.mp3' });
    expect(created.id).toMatch(/^track-/);
    expect((await file.getTrack(created.id)).audioFilename).toBe('music-1.mp3');

    const updated = await file.updateTrack(created.id, { audioFilename: '' });
    expect(updated.audioFilename).toBe('');

    await file.deleteTrack(created.id);
    expect(await file.getTrack(created.id)).toBeNull();
    expect(await file.listTracks()).toHaveLength(0);
  });
});

describe('tracks file backend — listTrackSummaries', () => {
  it('returns picker rows with only selected take details and no lyrics, skipping tombstones', async () => {
    const kept = await createTrack({ title: 'Kept', artist: 'Fictional Band', lyrics: 'la la', audioFilename: 'kept.wav' });
    const gone = await createTrack({ title: 'Gone' });
    await file.deleteTrack(gone.id);
    const rows = await file.listTrackSummaries();
    expect(rows).toEqual([{
      id: kept.id, title: 'Kept', artist: 'Fictional Band', durationSec: null, audioFilename: 'kept.wav', createdAt: kept.createdAt, updatedAt: kept.updatedAt,
      activeTake: { audioFilename: 'kept.wav', createdAt: kept.renders[0].createdAt },
    }]);
  });
});

describe('tracks file backend — listTrackSearchRows', () => {
  it('adds bounded lyrics to the summary fields without takes, skipping tombstones', async () => {
    const kept = await createTrack({ title: 'Kept', artist: 'Fictional Band', lyrics: 'la la', audioFilename: 'kept.wav' });
    const long = await createTrack({ title: 'Long', lyrics: `${'x'.repeat(4000)}tail` });
    const gone = await createTrack({ title: 'Gone' });
    await file.deleteTrack(gone.id);
    const rows = await file.listTrackSearchRows();
    expect(rows.map(r => r.id)).toEqual([kept.id, long.id]);
    expect(rows[0]).toEqual({ id: kept.id, title: 'Kept', artist: 'Fictional Band', lyrics: 'la la', createdAt: kept.createdAt });
    expect(rows[1].lyrics).toBe('x'.repeat(4000));
  });
});

describe('tracks file backend — projection helpers', () => {
  it('projects DAW summaries, code songs, library names, and rated takes while skipping tombstones', async () => {
    const codeTrack = await file.createTrack({
      title: 'Synth Drive',
      artist: 'Fictional Band',
      engine: 'code',
      durationSec: 42,
      audioFilename: 'synth-2.wav',
      renders: [
        {
          id: 'r-old',
          audioFilename: 'synth-1.wav',
          title: 'Early',
          engine: 'code',
          durationSec: 30,
          createdAt: '2026-01-01T00:00:00.000Z',
          codeProvenance: { language: 'strudel', source: 's("bd")', settings: { tempoBpm: 110, durationSec: 30 } },
          rating: 'down',
          note: 'muddy',
          prompt: 'raw synth',
        },
        {
          id: 'r-new',
          audioFilename: 'synth-2.wav',
          title: 'Final',
          engine: 'code',
          durationSec: 42,
          createdAt: '2026-01-02T00:00:00.000Z',
          codeProvenance: { language: 'synth', source: 'export default song({})', settings: { tempoBpm: 124, durationSec: 42 } },
          rating: 'up',
          note: 'crisp',
          authoredPrompt: 'bright lead',
          lyrics: 'la la',
        },
      ],
    });
    const dead = await file.createTrack({
      title: 'Deleted Song',
      audioFilename: 'dead.wav',
      renders: [{
        id: 'r-dead',
        audioFilename: 'dead.wav',
        rating: 'up',
        createdAt: '2026-01-03T00:00:00.000Z',
        codeProvenance: { language: 'synth', source: 'dead code' },
      }],
    });
    await file.deleteTrack(dead.id);

    const dawRows = await file.listDawTrackSummaries();
    expect(dawRows).toEqual([{
      id: codeTrack.id,
      title: 'Synth Drive',
      artist: 'Fictional Band',
      engine: 'code',
      durationSec: 42,
      audioFilename: 'synth-2.wav',
      createdAt: codeTrack.createdAt,
      updatedAt: codeTrack.updatedAt,
      renderCount: 2,
      codeLanguage: 'synth',
    }]);

    expect(await file.listCodeSongRows()).toEqual([{
      trackId: codeTrack.id,
      renderId: 'r-new',
      title: 'Synth Drive',
      language: 'synth',
      tempoBpm: 124,
      durationSec: 42,
      savedAt: '2026-01-02T00:00:00.000Z',
    }]);
    expect(await file.listCodeSongRows({ language: 'strudel' })).toEqual([]);
    expect(await file.listCodeSongRows({ q: 'drive synth' })).toHaveLength(1);

    expect(await file.listTrackLibraryNames()).toEqual([{
      title: 'Synth Drive',
      artist: 'Fictional Band',
      audioFilename: 'synth-2.wav',
      durationSec: 42,
      renders: [
        { audioFilename: 'synth-1.wav', title: 'Early', durationSec: 30 },
        { audioFilename: 'synth-2.wav', title: 'Final', durationSec: 42 },
      ],
    }]);

    const rated = await file.listRatedTakeRows();
    expect(rated.map((r) => [r.renderId, r.rating, r.style])).toEqual([
      ['r-new', 'up', 'bright lead'],
      ['r-old', 'down', 'raw synth'],
    ]);
    expect((await file.listRatedTakeRows({ rating: 'up' })).map((r) => r.renderId)).toEqual(['r-new']);
  });
});

describe('tracks content hash', () => {
  it('excludes the render history (additive backfilled field stays base-hash compatible)', () => {
    // A pre-renders track and the same track carrying a render history must hash
    // identically, so backfilling renders onto existing synced tracks can't
    // invalidate stored base hashes and journal a false conflict on first edit.
    const base = track('track-h', { audioFilename: 'a.wav', engine: 'musicgen', durationSec: 12 });
    const withRenders = { ...base, renders: [
      { id: 'r1', audioFilename: 'a.wav', engine: 'musicgen', durationSec: 12, prompt: 'x', lyrics: '', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'r2', audioFilename: 'b.wav', engine: 'audioldm2', durationSec: 20, prompt: 'y', lyrics: '', createdAt: '2026-01-02T00:00:00.000Z' },
    ] };
    expect(cj.contentHashForRecord('track', withRenders)).toBe(cj.contentHashForRecord('track', base));
  });
});

describe('tracks file backend — mergeTracksFromSync (LWW outcomes)', () => {
  it('revokes bundle ownership on local edits and deletes, and on equal, older or newer direct sync', async () => {
    const ids = ['edit', 'delete', 'equal', 'older', 'newer'];
    await file.mergeTracksFromSync(ids.map((id) => track(id)), { bundledByPeerId: 'peer-a' });
    await file.updateTrack('edit', { title: 'Local edit', bundledByPeerId: 'peer-b' });
    await file.deleteTrack('delete');
    for (const [id, updatedAt] of [
      ['equal', '2026-01-01T00:00:00.000Z'], ['older', '2025-01-01T00:00:00.000Z'], ['newer', '2027-01-01T00:00:00.000Z'],
    ]) {
      const direct = track(id, { updatedAt, title: 'Direct', bundledByPeerId: 'untrusted' });
      expect((await file.mergeTracksFromSync([direct])).applied).toBe(id === 'newer');
      expect((await file.getTrack(id)).title).toBe(id === 'newer' ? 'Direct' : id);
    }
    for (const id of ids) expect(await file.getTrack(id, { includeDeleted: true })).not.toHaveProperty('bundledByPeerId');
  });

  it('inserts, then newer wins / older no-ops', async () => {
    expect(await file.mergeTracksFromSync([track('track-1', { prompt: 'v1', updatedAt: '2026-02-01T00:00:00.000Z' })]))
      .toEqual({ applied: true, count: 1 });
    expect(await file.mergeTracksFromSync([track('track-1', { prompt: 'v2', updatedAt: '2026-03-01T00:00:00.000Z' })]))
      .toEqual({ applied: true, count: 1 });
    expect((await file.getTrack('track-1')).prompt).toBe('v2');
    expect(await file.mergeTracksFromSync([track('track-1', { prompt: 'stale', updatedAt: '2020-01-01T00:00:00.000Z' })]))
      .toEqual({ applied: false, count: 0 });
  });

  it('pruneTombstonedTracks hard-removes an old tombstone', async () => {
    await file.mergeTracksFromSync([track('track-dead', { deleted: true, deletedAt: '2020-01-01T00:00:00.000Z', updatedAt: '2020-01-01T00:00:00.000Z' })]);
    expect(await file.pruneTombstonedTracks(Date.parse('2030-01-01T00:00:00.000Z'))).toEqual({ pruned: 1 });
    expect(await file.getTrack('track-dead', { includeDeleted: true })).toBeNull();
  });

  it('seeds the base hash on first insert of a remote track', async () => {
    const remote = track('track-2', { prompt: 'inserted' });
    expect(await cj.getSyncBaseHash('track', 'track-2')).toBeNull();
    await file.mergeTracksFromSync([remote]);
    expect(await cj.getSyncBaseHash('track', 'track-2'))
      .toBe(cj.contentHashForRecord('track', remote));
  });

  it('journals the losing local track on true 3-way divergence', async () => {
    const local = track('track-3', { prompt: 'local prompt', updatedAt: '2026-02-01T00:00:00.000Z' });
    await file.mergeTracksFromSync([local]);
    const base = track('track-3', { prompt: 'common prompt', updatedAt: '2026-01-01T00:00:00.000Z' });
    await cj.setSyncBaseHash('track', 'track-3', cj.contentHashForRecord('track', base));

    const remoteWinner = track('track-3', { prompt: 'remote prompt', updatedAt: '2026-03-01T00:00:00.000Z' });
    await file.mergeTracksFromSync([remoteWinner], { source: { via: 'peer-push', peerId: 'peer-A' } });

    const entry = (await journalEntries()).find((e) => e.recordKind === 'track' && e.recordId === 'track-3');
    expect(entry).toBeTruthy();
    expect(entry.source.peerId).toBe('peer-A');
    expect(entry.localSnapshot.prompt).toBe('local prompt');
    expect(entry.remoteSnapshot.prompt).toBe('remote prompt');
    expect((await file.getTrack('track-3')).prompt).toBe('remote prompt');
    expect(await cj.getSyncBaseHash('track', 'track-3'))
      .toBe(cj.contentHashForRecord('track', remoteWinner));
  });

  it('pruneTombstonedTracks evicts the base hash for a hard-pruned tombstone', async () => {
    await file.mergeTracksFromSync([
      track('track-dead-base', { deleted: true, deletedAt: '2020-01-01T00:00:00.000Z', updatedAt: '2020-01-01T00:00:00.000Z' }),
    ]);
    expect(await cj.getSyncBaseHash('track', 'track-dead-base')).not.toBeNull();
    await file.pruneTombstonedTracks(Date.parse('2030-01-01T00:00:00.000Z'));
    expect(await cj.getSyncBaseHash('track', 'track-dead-base')).toBeNull();
  });
});
