import { describe, it, expect } from 'vitest';
import {
  sanitizeTrack, buildTrackRecord, applyTrackPatch, mergeTrackRecord, trackAudioFilename,
  sanitizeRender, makeRender, summarizeTrack, codeSongRow, selectRenderPatch, deleteRenderPatch,
  TITLE_MAX, CONCEPT_MAX, LYRICS_MAX, DURATION_MIN_SEC, DURATION_MAX_SEC, RENDERS_MAX,
} from './logic.js';

describe('tracks logic', () => {
  describe('summarizeTrack', () => {
    it('keeps exactly the picker fields and agrees with sanitizeTrack on each', () => {
      const raw = {
        id: 'track-1', title: '  Intro  ', artist: ' Fictional Band ', engine: 'ace', durationSec: 61.4, audioFilename: ' intro.wav ',
        createdAt: '2026-01-02T00:00:00.000Z', lyrics: 'la la', prompt: 'p', renders: [{ id: 'r1', audioFilename: 'intro.wav' }],
      };
      const full = sanitizeTrack(raw);
      const summary = summarizeTrack(raw);
      expect(Object.keys(summary).sort()).toEqual(['artist', 'audioFilename', 'createdAt', 'durationSec', 'id', 'title']);
      for (const key of Object.keys(summary)) expect(summary[key]).toBe(full[key]);
    });

    it('projects updated and exact active take metadata without unrelated history or lyrics', () => {
      const activeTake = { audioFilename: 'chosen.wav', title: 'Chosen mix', source: 'suno', sunoSongId: '00000000-0000-4000-8000-000000000001', createdAt: '2026-01-03T00:00:00Z' };
      const raw = { id: 'track', title: 'Song', audioFilename: activeTake.audioFilename, updatedAt: '2026-01-04T00:00:00Z', createdAt: '2026-01-01T00:00:00Z',
        renders: [{ ...activeTake, lyrics: 'private lyrics' }, { audioFilename: 'later.wav', createdAt: '2026-01-05T00:00:00Z' }] };
      const summary = summarizeTrack(raw);
      expect(summary).toMatchObject({ updatedAt: raw.updatedAt, activeTake });
      expect(summary.activeTake).toEqual(activeTake);
      expect(summary).not.toHaveProperty('renders');
      expect(summarizeTrack({ ...raw, renders: undefined, activeTake })).toEqual(summary);
      expect(summarizeTrack({ ...raw, audioFilename: 'missing.wav' })).not.toHaveProperty('activeTake');
      expect(summarizeTrack({ ...raw, renders: [...raw.renders, activeTake] })).not.toHaveProperty('activeTake');
      expect(summarizeTrack({ ...raw, renders: undefined, activeTake: { ...activeTake, audioFilename: 'other.wav' } })).not.toHaveProperty('activeTake');
      expect(summarizeTrack({ ...raw, updatedAt: 'invalid' })).not.toHaveProperty('updatedAt');
    });

    it('drops what sanitizeTrack drops and normalizes an out-of-range duration to null', () => {
      expect(summarizeTrack(null)).toBeNull();
      expect(summarizeTrack({ id: 'track-1', title: '   ' })).toBeNull();
      expect(summarizeTrack({ id: 'track-1', title: 'T', durationSec: DURATION_MAX_SEC + 1000 }).durationSec).toBeNull();
    });
  });

  describe('sanitizeTrack', () => {
    it('drops records without an id or title', () => {
      expect(sanitizeTrack(null)).toBeNull();
      expect(sanitizeTrack({})).toBeNull();
      expect(sanitizeTrack({ id: 'track-1' })).toBeNull();
      expect(sanitizeTrack({ id: 'track-1', title: '  ' })).toBeNull();
    });

    it('trims fields and normalizes the shape', () => {
      const t = sanitizeTrack({
        id: 'track-1',
        title: `  ${'t'.repeat(TITLE_MAX + 50)}  `,
        albumId: '  album-9  ',
        artistId: '  artist-9  ',
        artist: '  Nova  ',
        concept: `  ${'c'.repeat(CONCEPT_MAX + 10)}  `,
        lyrics: `  ${'l'.repeat(LYRICS_MAX + 10)}  `,
        prompt: '  warm folk  ',
        engine: '  acestep  ',
        modelId: '  ace-v1  ',
        durationSec: 180,
        audioFilename: '  music-abc.mp3  ',
      });
      expect(t.title.length).toBe(TITLE_MAX);
      expect(t.albumId).toBe('album-9');
      expect(t.artistId).toBe('artist-9');
      expect(t.artist).toBe('Nova');
      expect(t.concept.length).toBe(CONCEPT_MAX);
      expect(t.lyrics.length).toBe(LYRICS_MAX);
      expect(t.engine).toBe('acestep');
      expect(t.modelId).toBe('ace-v1');
      expect(t.durationSec).toBe(180);
      expect(t.audioFilename).toBe('music-abc.mp3');
    });

    it('clamps a garbage duration to null', () => {
      expect(sanitizeTrack({ id: 'track-1', title: 'X', durationSec: 0 }).durationSec).toBeNull();
      expect(sanitizeTrack({ id: 'track-1', title: 'X', durationSec: DURATION_MAX_SEC + 1 }).durationSec).toBeNull();
      expect(sanitizeTrack({ id: 'track-1', title: 'X', durationSec: 'long' }).durationSec).toBeNull();
      expect(sanitizeTrack({ id: 'track-1', title: 'X', durationSec: DURATION_MIN_SEC }).durationSec).toBe(DURATION_MIN_SEC);
    });
  });

  describe('applyTrackPatch', () => {
    const base = buildTrackRecord({ title: 'Intro', lyrics: 'la la' }, { id: 'track-1', now: '2026-06-14T00:00:00.000Z' });
    it('overwrites present keys, preserves absent, applies clear', () => {
      const next = applyTrackPatch(base, { title: 'Intro (Reprise)', lyrics: '' });
      expect(next.title).toBe('Intro (Reprise)');
      expect(next.lyrics).toBe('');
    });

    it('preserves a saved concept until it is explicitly replaced or cleared', () => {
      const next = applyTrackPatch(base, { concept: 'A dusk-time pulse' });
      expect(next.concept).toBe('A dusk-time pulse');
      expect(applyTrackPatch(next, { concept: '' }).concept).toBe('');
    });
  });

  describe('mergeTrackRecord (LWW)', () => {
    const local = buildTrackRecord({ title: 'Local' }, { id: 'track-1', now: '2026-06-01T00:00:00.000Z' });
    it('inserts / newer-wins / older-loses', () => {
      expect(mergeTrackRecord(null, { ...local, title: 'R' }).inserted).toBe(true);
      expect(mergeTrackRecord(local, { ...local, title: 'New', updatedAt: '2099-01-01T00:00:00.000Z' }).remoteWins).toBe(true);
      expect(mergeTrackRecord(local, { ...local, title: 'Old', updatedAt: '2000-01-01T00:00:00.000Z' }).remoteWins).toBe(false);
    });

    it('keeps exact caption provenance from a sender-behind track edit without restoring deleted takes', () => {
      const addition = { id: 'instrumental-only', label: 'Instrumental only', text: 'No vocals.' };
      const local = buildTrackRecord({ title: 'Local', lyrics: '  [verse]\nKeep the spaces \n', renders: [
        { id: 'r-kept', audioFilename: 'kept.wav', sentPrompt: '  **folk**\nNo vocals.\n', promptAdditions: [addition], sentLyrics: '  [verse]\nKeep spaces \n[outro]', lyricAdditions: [{ id: 'closing-section', label: 'Closing section', text: '[outro]' }] },
        { id: 'r-deleted', audioFilename: 'deleted.wav', sentPrompt: 'deleted' },
      ] }, { id: 'track-1', now: '2026-06-01T00:00:00.000Z' });
      const remote = { ...local, title: 'Remote edit', updatedAt: '2099-01-01T00:00:00.000Z', renders: [
        { id: 'r-kept', audioFilename: 'kept.wav' },
      ] };
      const merged = mergeTrackRecord(local, remote).next;
      expect(merged.lyrics).toBe('  [verse]\nKeep the spaces \n');
      expect(merged.renders).toHaveLength(1);
      expect(merged.renders[0]).toMatchObject({ sentPrompt: local.renders[0].sentPrompt, promptAdditions: [addition], sentLyrics: local.renders[0].sentLyrics, lyricAdditions: local.renders[0].lyricAdditions });
      expect(sanitizeTrack(merged).renders[0]).toEqual(merged.renders[0]);
    });

    it('keeps a Suno song id when an older peer edits the take without that field', () => {
      const id = '11111111-2222-4333-8444-555555555555';
      const local = buildTrackRecord({ title: 'Local', renders: [
        { id: 'r-kept', audioFilename: 'kept.mp3', source: 'suno', sunoSongId: id },
        { id: 'r-gone', audioFilename: 'gone.mp3', source: 'suno', sunoSongId: id },
      ] }, { id: 'track-1', now: '2026-06-01T00:00:00.000Z' });
      const remote = {
        ...local, title: 'Remote edit', updatedAt: '2099-01-01T00:00:00.000Z',
        renders: [{ id: 'r-kept', audioFilename: 'kept.mp3', source: 'suno' }],
      };
      const merged = mergeTrackRecord(local, remote).next;
      expect(merged.renders).toHaveLength(1);
      expect(merged.renders[0].sunoSongId).toBe(id);
    });

    it('keeps take ratings and notes an older peer omits, and applies a current peer\'s clears', () => {
      const rated = { id: 'r-rated', audioFilename: 'rated.mp3', rating: 'up', note: 'keep this', title: 'Take one' };
      const local = buildTrackRecord({ title: 'Local', renders: [rated] }, { id: 'track-1', now: '2026-06-01T00:00:00.000Z' });
      const from = (render) => ({ ...local, updatedAt: '2099-01-01T00:00:00.000Z', renders: [render] });

      const older = mergeTrackRecord(local, from({ id: 'r-rated', audioFilename: 'rated.mp3' })).next;
      expect(older.renders[0]).toMatchObject({ rating: 'up', note: 'keep this', title: 'Take one' });

      const current = mergeTrackRecord(local, from({ ...rated, rating: null, note: '', title: '' })).next;
      expect(current.renders[0]).toMatchObject({ rating: null, note: '', title: '' });

      // A rating arrives on a fresh peer through the same wire record.
      expect(mergeTrackRecord(null, from(rated)).next.renders[0]).toMatchObject(rated);
    });

    it('dates a take judgement an older peer changed by its edit, and keeps the local stamp otherwise', () => {
      const rated = { id: 'r-1', audioFilename: 'one.mp3', rating: 'up', note: 'bright', title: 'One', ratedAt: '2026-06-01T00:00:00.000Z' };
      const fresh = { id: 'r-2', audioFilename: 'two.mp3', createdAt: '2020-01-01T00:00:00.000Z' };
      const local = buildTrackRecord({ title: 'Local', renders: [rated, fresh] }, { id: 'track-1', now: '2026-06-01T00:00:00.000Z' });
      const edit = '2099-01-01T00:00:00.000Z';
      // A ≤v14 payload: no `ratedAt` key on any take.
      const older = (one, two) => ({ ...local, updatedAt: edit, renders: [{ id: 'r-1', audioFilename: 'one.mp3', ...one }, { id: 'r-2', audioFilename: 'two.mp3', createdAt: fresh.createdAt, ...two }] });
      const takes = (payload) => Object.fromEntries(mergeTrackRecord(local, payload).next.renders.map((take) => [take.id, take]));

      const changed = takes(older({ rating: 'down', note: 'bright' }, { rating: 'up' }));
      expect(changed['r-1']).toMatchObject({ rating: 'down', ratedAt: edit });
      // An old take judged for the first time on the older peer is dated by that edit, not its creation.
      expect(changed['r-2']).toMatchObject({ rating: 'up', ratedAt: edit });

      const unchanged = takes(older({ rating: 'up', note: 'bright' }, {}));
      expect(unchanged['r-1'].ratedAt).toBe(rated.ratedAt);
      expect(unchanged['r-2']).not.toHaveProperty('ratedAt');
      // A rename alone, or an omitted judgement, is not a new judgement.
      expect(takes(older({ title: 'Renamed' }, {}))['r-1']).toMatchObject({ rating: 'up', title: 'Renamed', ratedAt: rated.ratedAt });
      // A current peer's own stamp wins as sent.
      expect(takes({ ...older({}, {}), renders: [{ ...rated, rating: null, ratedAt: '2098-01-01T00:00:00.000Z' }] })['r-1']).toMatchObject({ rating: null, ratedAt: '2098-01-01T00:00:00.000Z' });
    });

    it('preserves a local concept when an older peer omits the additive field', () => {
      const authored = buildTrackRecord({ title: 'Local', concept: 'A dusk-time pulse' }, { id: 'track-1', now: '2026-06-01T00:00:00.000Z' });
      const remote = { ...authored, title: 'Remote', updatedAt: '2099-01-01T00:00:00.000Z' };
      delete remote.concept;
      expect(mergeTrackRecord(authored, remote).next).toMatchObject({ concept: 'A dusk-time pulse', updatedAt: '2099-01-01T00:00:00.001Z' });
    });
  });

  describe('render history', () => {
    it('backfills a legacy single-pointer track with one render (stable id, track createdAt)', () => {
      const t = sanitizeTrack({
        id: 'track-1', title: 'X', audioFilename: 'music-abc.wav',
        engine: 'musicgen', modelId: 'musicgen-medium', durationSec: 12, prompt: 'warm folk',
        createdAt: '2026-01-02T00:00:00.000Z',
      });
      expect(t.renders).toHaveLength(1);
      expect(t.renders[0]).toMatchObject({
        audioFilename: 'music-abc.wav', engine: 'musicgen', modelId: 'musicgen-medium', durationSec: 12, prompt: 'warm folk',
        authoredPrompt: 'warm folk', instrumentalOnly: null,
        createdAt: '2026-01-02T00:00:00.000Z',
      });
      // Deterministic id derived from the filename — re-sanitizing (the DB read
      // path) yields the SAME id, no drift.
      expect(sanitizeTrack(t).renders[0].id).toBe(t.renders[0].id);
    });

    it('no audio → empty render history (no synthesized entry)', () => {
      expect(sanitizeTrack({ id: 'track-1', title: 'X' }).renders).toEqual([]);
    });

    it('sanitizes, de-dups by id, and caps the render list to RENDERS_MAX (newest kept)', () => {
      const renders = [];
      for (let i = 0; i < RENDERS_MAX + 5; i += 1) {
        renders.push({ id: `render-${i}`, audioFilename: `music-${i}.wav`, createdAt: `2026-01-01T00:00:0${i % 10}.000Z` });
      }
      renders.push({ id: 'render-0', audioFilename: 'music-dupe.wav' }); // duplicate id dropped
      renders.push({ id: 'render-x', audioFilename: '' }); // no audio dropped
      const t = sanitizeTrack({ id: 'track-1', title: 'X', renders });
      expect(t.renders).toHaveLength(RENDERS_MAX);
      // Oldest fell off the front; the newest pushed entry survived.
      expect(t.renders.some((r) => r.id === 'render-x')).toBe(false);
      expect(t.renders[t.renders.length - 1].id).toBe(`render-${RENDERS_MAX + 4}`);
    });

    it('keeps SuperCollider fractional BPM and part-mix settings in take provenance', () => {
      const partMix = [{ index: 0, gain: 1.5, muted: false }, { index: 1, gain: 1, muted: true }];
      const take = sanitizeRender({
        audioFilename: 'music-mix.wav',
        codeProvenance: { language: 'supercollider', source: 'Ppar([])', settings: { tempoBpm: 92.5, partMix } },
      });
      expect(take.codeProvenance.settings).toMatchObject({ tempoBpm: 92.5, partMix });
      expect(sanitizeRender(take)).toEqual(take);
    });

    it('sanitizeRender drops entries without usable audio bytes', () => {
      expect(sanitizeRender({ id: 'r1' })).toBeNull();
      expect(sanitizeRender({ id: 'r1', audioFilename: '../x.wav' })).toBeNull();
      const legacy = sanitizeRender({ audioFilename: 'a.wav' });
      expect(legacy.id).toMatch(/^r-/); // deterministic fallback id
      expect(legacy.instrumentalOnly).toBeNull();
      expect(legacy.source).toBe(''); // provenance unrecorded, not guessed
    });

    it('sanitizeRender keeps a provenance slug and blanks a malformed one', () => {
      expect(sanitizeRender({ audioFilename: 'a.mp3', source: 'suno' }).source).toBe('suno');
      expect(sanitizeRender({ audioFilename: 'a.mp3', source: 'Suno API!' }).source).toBe('');
      expect(sanitizeRender({ audioFilename: 'a.mp3', source: 42 }).source).toBe('');
    });

    it('sanitizeRender keeps a valid Suno song id, lower-cases it, and drops a malformed one', () => {
      const id = '11111111-2222-4333-8444-555555555555';
      expect(sanitizeRender({ audioFilename: 'a.mp3', sunoSongId: id.toUpperCase() }).sunoSongId).toBe(id);
      expect(sanitizeRender({ audioFilename: 'a.mp3', sunoSongId: `  ${id}  ` }).sunoSongId).toBe(id);
      for (const bad of ['song-a', `https://suno.com/song/${id}`, '', '   ', 42, null]) {
        expect('sunoSongId' in sanitizeRender({ audioFilename: 'a.mp3', sunoSongId: bad })).toBe(false);
      }
      const plain = sanitizeRender({ audioFilename: 'a.mp3', source: 'suno' });
      expect(plain.source).toBe('suno');
      expect('sunoSongId' in plain).toBe(false);
    });

    it('makeRender stamps the caller-supplied id + now', () => {
      const r = makeRender({
        audioFilename: 'a.wav', engine: 'musicgen', authoredPrompt: 'source prompt', instrumentalOnly: true,
        executionProfile: 'cuda-bf16-component-offload',
      }, { id: 'render-7', now: '2026-03-03T00:00:00.000Z' });
      expect(r).toMatchObject({
        id: 'render-7', audioFilename: 'a.wav', engine: 'musicgen', authoredPrompt: 'source prompt',
        instrumentalOnly: true, executionProfile: 'cuda-bf16-component-offload',
        createdAt: '2026-03-03T00:00:00.000Z',
      });
    });

    it('selectRenderPatch points the active fields at the chosen render, not prompt/lyrics', () => {
      const track = sanitizeTrack({
        id: 'track-1', title: 'X', audioFilename: 'b.wav', lyrics: 'keep me',
        renders: [
          { id: 'r-a', audioFilename: 'a.wav', engine: 'musicgen', modelId: 'm1', durationSec: 10 },
          { id: 'r-b', audioFilename: 'b.wav', engine: 'audioldm2', modelId: 'm2', durationSec: 20 },
        ],
      });
      const patch = selectRenderPatch(track, 'r-a');
      expect(patch).toEqual({ audioFilename: 'a.wav', engine: 'musicgen', modelId: 'm1', durationSec: 10 });
      expect(patch).not.toHaveProperty('lyrics');
      expect(selectRenderPatch(track, 'missing')).toBeNull();
    });

    it('deleteRenderPatch re-points active to newest remaining when the active take is removed', () => {
      const track = sanitizeTrack({
        id: 'track-1', title: 'X', audioFilename: 'b.wav', engine: 'audioldm2', modelId: 'm2', durationSec: 20,
        renders: [
          { id: 'r-a', audioFilename: 'a.wav', engine: 'musicgen', modelId: 'm1', durationSec: 10 },
          { id: 'r-b', audioFilename: 'b.wav', engine: 'audioldm2', modelId: 'm2', durationSec: 20 },
        ],
      });
      const patch = deleteRenderPatch(track, 'r-b'); // remove the active render
      expect(patch.renders.map((r) => r.id)).toEqual(['r-a']);
      expect(patch).toMatchObject({ audioFilename: 'a.wav', engine: 'musicgen', modelId: 'm1', durationSec: 10 });
    });

    it('deleteRenderPatch leaves the active pointer alone when a non-active take is removed', () => {
      const track = sanitizeTrack({
        id: 'track-1', title: 'X', audioFilename: 'b.wav',
        renders: [
          { id: 'r-a', audioFilename: 'a.wav' },
          { id: 'r-b', audioFilename: 'b.wav' },
        ],
      });
      const patch = deleteRenderPatch(track, 'r-a');
      expect(patch).toEqual({ renders: [expect.objectContaining({ id: 'r-b' })] });
      expect(deleteRenderPatch(track, 'missing')).toBeNull();
    });

    it('deleting the last render clears the active pointer', () => {
      const track = sanitizeTrack({ id: 'track-1', title: 'X', audioFilename: 'a.wav', engine: 'musicgen', renders: [{ id: 'r-a', audioFilename: 'a.wav', engine: 'musicgen' }] });
      const patch = deleteRenderPatch(track, 'r-a');
      expect(patch).toMatchObject({ renders: [], audioFilename: '', engine: '', modelId: '', durationSec: null });
    });

    it('renders is patchable so the route can append history', () => {
      const base = buildTrackRecord({ title: 'X' }, { id: 'track-1', now: '2026-01-01T00:00:00.000Z' });
      const r = makeRender({ audioFilename: 'a.wav', engine: 'musicgen' }, { id: 'render-1', now: '2026-01-01T00:00:00.000Z' });
      const next = applyTrackPatch(base, { renders: [r], audioFilename: 'a.wav' });
      expect(next.renders).toHaveLength(1);
      expect(next.renders[0].id).toBe('render-1');
    });
  });

  describe('trackAudioFilename', () => {
    it('returns a bare filename, null for blank or path-ish input', () => {
      expect(trackAudioFilename('music-abc.mp3')).toBe('music-abc.mp3');
      expect(trackAudioFilename('')).toBeNull();
      expect(trackAudioFilename('../escape.mp3')).toBeNull();
      expect(trackAudioFilename('sub/dir.mp3')).toBeNull();
    });
  });

  describe('chiptune fields (#2911)', () => {
    const score = {
      version: 1, bpm: 120, stepsPerBeat: 4, beatsPerBar: 4,
      channels: [{ id: 'pulse1', wave: 'square' }],
      patterns: { A: { bars: 1, notes: { pulse1: [{ step: 0, pitch: 'C5', len: 4 }] } } },
      order: ['A'],
    };

    it('sanitizes a valid score, nulls an invalid one, keeps the prompt', () => {
      const track = sanitizeTrack({ id: 'track-1', title: 'X', chiptuneScore: score, chiptunePrompt: 'farm loop' });
      expect(track.chiptuneScore).toMatchObject({ bpm: 120 });
      expect(track.chiptunePrompt).toBe('farm loop');
      const bad = sanitizeTrack({ id: 'track-1', title: 'X', chiptuneScore: { version: 99 } });
      expect(bad.chiptuneScore).toBeNull();
    });

    it('is patchable — absent preserves, present overwrites', () => {
      const base = sanitizeTrack({ id: 'track-1', title: 'X', chiptuneScore: score, chiptunePrompt: 'v1' });
      const untouched = applyTrackPatch(base, { title: 'Y' });
      expect(untouched.chiptuneScore).toMatchObject({ bpm: 120 });
      expect(untouched.chiptunePrompt).toBe('v1');
      const cleared = applyTrackPatch(base, { chiptuneScore: null, chiptunePrompt: '' });
      expect(cleared.chiptuneScore).toBeNull();
      expect(cleared.chiptunePrompt).toBe('');
    });

    it('merge preserves the local score when a winning remote payload lacks the keys entirely', () => {
      // A ≤v2 (chiptune-unaware) peer's payload has no chiptune keys — its
      // newer unrelated edit must not erase the local composition.
      const local = sanitizeTrack({ id: 'track-1', title: 'X', chiptuneScore: score, chiptunePrompt: 'v1', updatedAt: '2026-01-01T00:00:00.000Z' });
      const behindPeer = { id: 'track-1', title: 'Renamed', updatedAt: '2026-02-01T00:00:00.000Z' };
      const merged = mergeTrackRecord(local, behindPeer);
      expect(merged.remoteWins).toBe(true);
      expect(merged.next.title).toBe('Renamed');
      expect(merged.next.chiptuneScore).toMatchObject({ bpm: 120 });
      expect(merged.next.chiptunePrompt).toBe('v1');
    });

    it('merge applies an explicit remote clear (key present with null/empty)', () => {
      const local = sanitizeTrack({ id: 'track-1', title: 'X', chiptuneScore: score, chiptunePrompt: 'v1', updatedAt: '2026-01-01T00:00:00.000Z' });
      const v3Clear = { id: 'track-1', title: 'X', chiptuneScore: null, chiptunePrompt: '', updatedAt: '2026-02-01T00:00:00.000Z' };
      const merged = mergeTrackRecord(local, v3Clear);
      expect(merged.remoteWins).toBe(true);
      expect(merged.next.chiptuneScore).toBeNull();
      expect(merged.next.chiptunePrompt).toBe('');
      expect(merged.next.updatedAt).toBe(v3Clear.updatedAt);
    });
  });

  describe('drawn wave sketch fields (#8376)', () => {
    const sketch = {
      version: 1, title: 'Glass Tide', durationSec: 2,
      shapes: { glass: [0, 0.8, 1, 0.3, 0, -0.5, -1, -0.2] },
      voices: [{ name: 'lead', shape: 'glass', notes: [{ t: 0, d: 1, pitch: 'A4' }] }],
    };
    const local = () => sanitizeTrack({
      id: 'track-1', title: 'X', waveSketch: sketch, waveSketchPrompt: 'glassy', updatedAt: '2026-01-01T00:00:00.000Z',
    });

    it('normalizes a stored sketch and sanitizes an invalid one to null', () => {
      expect(local().waveSketch).toMatchObject({ title: 'Glass Tide', voices: [{ notes: [{ hz: 440 }] }] });
      expect(local().waveSketchPrompt).toBe('glassy');
      // Nothing playable (unknown shape) and a non-object both collapse to null.
      expect(sanitizeTrack({ id: 'track-1', title: 'X', waveSketch: { voices: [{ shape: 'nope', notes: [] }] } }).waveSketch).toBeNull();
      expect(sanitizeTrack({ id: 'track-1', title: 'X', waveSketch: 'draw me' }).waveSketch).toBeNull();
      expect(sanitizeTrack({ id: 'track-1', title: 'X' })).toMatchObject({ waveSketch: null, waveSketchPrompt: '' });
    });

    it('merge keeps the local drawing when a winning v6 peer payload lacks the keys', () => {
      const merged = mergeTrackRecord(local(), { id: 'track-1', title: 'Renamed', updatedAt: '2026-02-01T00:00:00.000Z' });
      expect(merged.remoteWins).toBe(true);
      expect(merged.next.title).toBe('Renamed');
      expect(merged.next.waveSketch).toEqual(local().waveSketch);
      expect(merged.next.waveSketchPrompt).toBe('glassy');
    });

    it('merge applies an explicit remote clear', () => {
      const merged = mergeTrackRecord(local(), {
        id: 'track-1', title: 'X', waveSketch: null, waveSketchPrompt: '', updatedAt: '2026-02-01T00:00:00.000Z',
      });
      expect(merged.next.waveSketch).toBeNull();
      expect(merged.next.waveSketchPrompt).toBe('');
    });
  });
});

describe('sanitizeRender codeProvenance (#9414)', () => {
  const provenance = {
    language: 'supercollider', source: 'Pbind(\\degree, 0)', sourceHash: 'b'.repeat(64), seed: 42,
    runtimeVersion: '3.14.1-portos.1', policyVersion: 1,
    settings: { durationSec: 8, sampleRate: 48000, channels: 2, tempoBpm: 120 },
  };

  it('keeps a reproducibility record and leaves older renders without one', () => {
    expect(sanitizeRender({ audioFilename: 'a.wav', codeProvenance: provenance }).codeProvenance).toEqual({ ...provenance, policyVersion: '1' });
    expect('codeProvenance' in sanitizeRender({ audioFilename: 'a.wav' })).toBe(false);
  });

  it('drops a record without usable source rather than half-persisting it', () => {
    expect('codeProvenance' in sanitizeRender({ audioFilename: 'a.wav', codeProvenance: { ...provenance, source: '  ' } })).toBe(false);
    expect(sanitizeRender({ audioFilename: 'a.wav', codeProvenance: { ...provenance, sourceHash: 'nope', seed: -1 } }).codeProvenance)
      .toMatchObject({ sourceHash: '', seed: null });
  });
});

it('retains the duration of a long Synth take through track readback', () => {
  const render = { engine: 'code', audioFilename: 'long.wav', durationSec: 4000 };
  const codeProvenance = { language: 'synth', source: 'song', settings: { durationSec: 4000 } };
  const track = sanitizeTrack({ id: 't', title: 'Long', ...render, renders: [{ ...render, codeProvenance }] });
  expect(track.durationSec).toBe(4000);
  expect(track.renders[0]).toMatchObject({ durationSec: 4000, codeProvenance });
});

describe('codeSongRow', () => {
  it('drops rows whose audioFilename fails trackAudioFilename even when renderId is valid', () => {
    expect(codeSongRow({
      trackId: 'track-1',
      renderId: 'r-valid',
      title: 'Broken Take',
      language: 'synth',
      audioFilename: '../missing.wav',
      savedAt: '2026-01-05T00:00:00.000Z',
    })).toBeNull();
    expect(codeSongRow({
      trackId: 'track-1',
      renderId: 'r-valid',
      title: 'Blank Audio',
      language: 'synth',
      audioFilename: '   ',
      savedAt: '2026-01-05T00:00:00.000Z',
    })).toBeNull();
    expect(codeSongRow({
      trackId: 'track-1',
      renderId: '',
      title: 'Valid Legacy ID',
      language: 'strudel',
      audioFilename: '  take.wav  ',
      savedAt: '2026-01-05T00:00:00.000Z',
    })).toMatchObject({
      trackId: 'track-1',
      renderId: 'r-take-wav',
      language: 'strudel',
    });
  });
});
