/**
 * Unit tests for twin enrichment (Phase 7, #2156): deterministic rollup math,
 * novelty ratio, hourly histogram bucketing (with timezone edge cases),
 * observed-chronotype classification and stated-vs-observed comparison.
 */
import { beforeEach, describe, it, expect, vi } from 'vitest';

const ioState = vi.hoisted(() => ({
  files: new Map(),
  dbRows: [],
}));

vi.mock('../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    PATHS: { ...actual.PATHS, digitalTwin: '/tw', data: '/tw' },
    ensureDir: vi.fn(async () => {}),
    readJSONFile: vi.fn(async (p, fallback) => (ioState.files.has(p) ? structuredClone(ioState.files.get(p)) : fallback)),
    readJSONFileStrict: vi.fn(async (p, fallback) => ({ ok: true, value: ioState.files.has(p) ? structuredClone(ioState.files.get(p)) : fallback })),
    atomicWrite: vi.fn(async (p, value) => {
      ioState.files.set(p, structuredClone(value));
    }),
  };
});
vi.mock('../lib/db.js', () => ({
  ensureSchema: vi.fn(async () => {}),
  query: vi.fn(async (_sql, params) => {
    const [sinceIso, kinds] = params || [];
    const rows = ioState.dbRows.filter((row) =>
      row.happened_at >= sinceIso && (!Array.isArray(kinds) || kinds.includes(row.kind)),
    );
    return { rows };
  }),
}));
const forgetSentPrompts = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('./digitalTwin/tasteMemory.js', () => ({ forgetSentPrompts }));
vi.mock('./userTimezone.js', () => ({
  getUserTimezone: vi.fn(async () => 'UTC'),
}));
import {
  topCounts,
  noveltyRatio,
  listenArtistNames,
  listenTrackEntries,
  listenGenreNames,
  topTrackCounts,
  rollupListen,
  rollupWatch,
  chronotypeHistogram,
  getObservedEvidence,
  peakHour,
  classifyObservedChronotype,
  compareChronotype,
  buildConsumptionBrief,
  aggregateTwinEvidence,
} from './twinEnrichment.js';

describe('topCounts', () => {
  it('counts and sorts by frequency, then alphabetically for ties', () => {
    const out = topCounts(['b', 'a', 'b', 'c', 'a', 'a']);
    expect(out).toEqual([
      { name: 'a', count: 3 },
      { name: 'b', count: 2 },
      { name: 'c', count: 1 },
    ]);
  });
  it('skips blank/nullish keys and trims', () => {
    expect(topCounts([' x ', '', null, undefined, 'x'])).toEqual([{ name: 'x', count: 2 }]);
  });
  it('respects the limit', () => {
    expect(topCounts(['a', 'b', 'c', 'd'], 2)).toHaveLength(2);
  });
  it('breaks equal-count ties by name (stable federation order)', () => {
    // z and a both appear once — alphabetical keeps checksums convergent.
    expect(topCounts(['z', 'a']).map((x) => x.name)).toEqual(['a', 'z']);
  });
});

describe('noveltyRatio', () => {
  it('returns null ratio for an empty window (no signal ≠ 0% novel)', () => {
    expect(noveltyRatio([])).toEqual({ total: 0, distinct: 0, repeats: 0, noveltyRatio: null });
  });
  it('is 1.0 when nothing repeats', () => {
    expect(noveltyRatio(['a', 'b', 'c'])).toEqual({ total: 3, distinct: 3, repeats: 0, noveltyRatio: 1 });
  });
  it('drops as items repeat', () => {
    // 4 plays, 2 distinct → 0.5 novel, 2 repeats.
    expect(noveltyRatio(['a', 'a', 'b', 'b'])).toEqual({ total: 4, distinct: 2, repeats: 2, noveltyRatio: 0.5 });
  });
});

describe('listenArtistNames / listenGenreNames', () => {
  it('reads structured artist objects', () => {
    expect(listenArtistNames({ metadata: { artists: [{ name: 'Boards of Canada' }, { name: 'Aphex Twin' }] } }))
      .toEqual(['Boards of Canada', 'Aphex Twin']);
  });
  it('accepts bare-string artists', () => {
    expect(listenArtistNames({ metadata: { artists: ['Solo'] } })).toEqual(['Solo']);
  });
  it('reads the import shape (metadata.artist single string) without leaking the album', () => {
    // spotifyImport stores metadata.artist + a "Artist — Album" summary; the
    // artist tally must be just the artist, never "Artist — Album".
    expect(listenArtistNames({ metadata: { artist: 'Radiohead' }, summary: 'Radiohead — OK Computer' }))
      .toEqual(['Radiohead']);
  });
  it('falls back to the comma-joined summary line when metadata is lean', () => {
    expect(listenArtistNames({ summary: 'A, B , C' })).toEqual(['A', 'B', 'C']);
  });
  it('returns [] when there is nothing usable', () => {
    expect(listenArtistNames({})).toEqual([]);
    expect(listenGenreNames({})).toEqual([]);
  });
  it('reads genres when present (future-proof)', () => {
    expect(listenGenreNames({ metadata: { genres: ['ambient', { name: 'idm' }] } })).toEqual(['ambient', 'idm']);
  });
});

describe('listenTrackEntries / topTrackCounts', () => {
  it('normalizes live Spotify and extended-history track shapes', () => {
    expect(listenTrackEntries({ metadata: { trackName: 'Track A', artists: [{ name: 'Artist A' }] } }))
      .toEqual([{ name: 'Track A', artist: 'Artist A' }]);
    expect(listenTrackEntries({ title: 'Track B', metadata: { artist: 'Artist B', trackUri: 'spotify:track:2' } }))
      .toEqual([{ name: 'Track B', artist: 'Artist B' }]);
    expect(listenTrackEntries({ title: 'Example Episode', metadata: { type: 'episode' } })).toEqual([]);
  });

  it('counts tracks by name and artist with deterministic tie ordering', () => {
    expect(topTrackCounts([
      { name: 'Track B', artist: 'Artist B' },
      { name: 'Track A', artist: 'Artist A' },
      { name: 'Track B', artist: 'Artist B' },
    ])).toEqual([
      { name: 'Track B', artist: 'Artist B', count: 2 },
      { name: 'Track A', artist: 'Artist A', count: 1 },
    ]);
  });
});

describe('rollupListen / rollupWatch', () => {
  const listens = [
    { kind: 'media.listen', title: 'T1', metadata: { trackId: 't1', artists: [{ name: 'A' }], genres: ['ambient'] } },
    { kind: 'media.listen', title: 'T1', metadata: { trackId: 't1', artists: [{ name: 'A' }], genres: ['ambient'] } },
    { kind: 'media.listen', title: 'T2', metadata: { trackId: 't2', artists: [{ name: 'B' }] } },
    { kind: 'media.watch', title: 'V1', metadata: { videoId: 'v1', channel: 'Chan' } }, // ignored by listen rollup
  ];
  it('rolls up only media.listen events', () => {
    const r = rollupListen(listens);
    expect(r.total).toBe(3);
    expect(r.topArtists).toEqual([{ name: 'A', count: 2 }, { name: 'B', count: 1 }]);
    expect(r.topTracks).toEqual([
      { name: 'T1', artist: 'A', count: 2 },
      { name: 'T2', artist: 'B', count: 1 },
    ]);
    expect(r.topGenres).toEqual([{ name: 'ambient', count: 2 }]);
    // 3 plays, t1 twice → 2 distinct.
    expect(r.novelty).toEqual({ total: 3, distinct: 2, repeats: 1, noveltyRatio: 0.667 });
  });
  it('handles imported listens (metadata.artist + trackUri) — artist tally + novelty by uri', () => {
    // Two DIFFERENT tracks that happen to share a title must not collapse as a
    // repeat — novelty keys on trackUri, not the title.
    const imported = [
      { kind: 'media.listen', title: 'Intro', metadata: { artist: 'A', trackUri: 'spotify:track:1' }, summary: 'A — Album1' },
      { kind: 'media.listen', title: 'Intro', metadata: { artist: 'B', trackUri: 'spotify:track:2' }, summary: 'B — Album2' },
      { kind: 'media.listen', title: 'Intro', metadata: { artist: 'A', trackUri: 'spotify:track:1' }, summary: 'A — Album1' },
    ];
    const r = rollupListen(imported);
    expect(r.total).toBe(3);
    expect(r.topArtists).toEqual([{ name: 'A', count: 2 }, { name: 'B', count: 1 }]);
    // 3 plays, 2 distinct URIs → not collapsed by shared title.
    expect(r.novelty).toEqual({ total: 3, distinct: 2, repeats: 1, noveltyRatio: 0.667 });
  });
  it('counts a live trackId and an imported trackUri for the same track as one identity', () => {
    const mixed = [
      { kind: 'media.listen', title: 'Song', metadata: { trackId: 'example123' } },
      { kind: 'media.listen', title: 'Song', metadata: { trackUri: 'spotify:track:example123' } },
      { kind: 'media.listen', title: 'Song', metadata: { trackId: 'other456' } },
      { kind: 'media.listen', title: 'Ep', metadata: { trackUri: 'spotify:episode:example123' } },
      { kind: 'media.listen', title: 'Ep', metadata: { trackId: 'example123', trackUri: 'spotify:episode:example123' } },
    ];
    expect(rollupListen(mixed.slice(0, 2)).novelty).toEqual({ total: 2, distinct: 1, repeats: 1, noveltyRatio: 0.5 });
    // Same title, different id stays distinct; an episode never collides with a track.
    expect(rollupListen(mixed).novelty).toEqual({ total: 5, distinct: 3, repeats: 2, noveltyRatio: 0.6 });
  });
  it('rolls up only media.watch events with channels + novelty', () => {
    const watches = [
      { kind: 'media.watch', title: 'V1', metadata: { videoId: 'v1', channel: 'Chan', topics: ['tech'] } },
      { kind: 'media.watch', title: 'V2', metadata: { videoId: 'v2', channel: 'Chan' } },
      { kind: 'media.listen', title: 'T', metadata: { trackId: 't' } },
    ];
    const r = rollupWatch(watches);
    expect(r.total).toBe(2);
    expect(r.topChannels).toEqual([{ name: 'Chan', count: 2 }]);
    expect(r.topTopics).toEqual([{ name: 'tech', count: 1 }]);
    expect(r.novelty.distinct).toBe(2);
  });
});

describe('chronotypeHistogram — timezone bucketing', () => {
  it('keeps day-only watches in taste evidence and counts exact watches by local hour', () => {
    const events = [
      { kind: 'media.watch', happenedAt: '2001-02-04T08:00:00Z', metadata: { scraped: true, channel: 'Example channel' } },
      { kind: 'media.watch', happenedAt: '2001-02-05T04:30:00Z', metadata: { channel: 'Example channel' } },
    ];
    const histogram = chronotypeHistogram(events, 'America/Los_Angeles');
    expect(histogram[0]).toMatchObject({ media: 0, total: 0 });
    expect(histogram[20]).toMatchObject({ media: 1, total: 1 });
    expect(rollupWatch(events)).toMatchObject({ total: 2, topChannels: [{ name: 'Example channel', count: 2 }] });
  });

  it('buckets by LOCAL hour, not UTC', () => {
    // 2026-07-04T02:30:00Z = 19:30 the previous day in America/Los_Angeles (-07).
    const events = [{ kind: 'message.sent', happenedAt: '2026-07-04T02:30:00Z' }];
    const hist = chronotypeHistogram(events, 'America/Los_Angeles');
    expect(hist[19].messages).toBe(1);
    expect(hist[19].total).toBe(1);
    // Same instant in UTC lands at hour 2.
    const utc = chronotypeHistogram(events, 'UTC');
    expect(utc[2].messages).toBe(1);
  });
  it('separates categories and counts only outbound messages', () => {
    const events = [
      { kind: 'message.sent', happenedAt: '2026-07-04T15:00:00Z' },
      { kind: 'message.received', happenedAt: '2026-07-04T15:00:00Z' }, // not a self-timing signal
      { kind: 'calendar.event', happenedAt: '2026-07-04T15:00:00Z' },
      { kind: 'media.listen', happenedAt: '2026-07-04T15:00:00Z' },
      { kind: 'media.watch', happenedAt: '2026-07-04T15:00:00Z' },
    ];
    const hist = chronotypeHistogram(events, 'UTC');
    expect(hist[15]).toMatchObject({ messages: 1, meetings: 1, media: 2 });
    // message.received is excluded entirely (reflects others' timing, not the
    // user's) — total is the sum of the three signal categories.
    expect(hist[15].total).toBe(4);
  });
  it('handles a DST spring-forward instant without crashing', () => {
    // 2026-03-08 09:30Z is ~01:30 local before the 02:00 PST→PDT jump.
    const events = [{ kind: 'media.listen', happenedAt: '2026-03-08T09:30:00Z' }];
    const hist = chronotypeHistogram(events, 'America/Los_Angeles');
    const active = hist.filter((s) => s.total > 0);
    expect(active).toHaveLength(1);
    expect(active[0].media).toBe(1);
  });
  it('skips invalid timestamps', () => {
    const hist = chronotypeHistogram([{ kind: 'message.sent', happenedAt: 'nonsense' }], 'UTC');
    expect(hist.every((s) => s.total === 0)).toBe(true);
  });
});

describe('peakHour', () => {
  it('returns the busiest hour for a field, or null when empty', () => {
    const hist = chronotypeHistogram([
      { kind: 'message.sent', happenedAt: '2026-07-04T09:00:00Z' },
      { kind: 'message.sent', happenedAt: '2026-07-04T09:30:00Z' },
      { kind: 'message.sent', happenedAt: '2026-07-04T14:00:00Z' },
    ], 'UTC');
    expect(peakHour(hist, 'messages')).toBe(9);
    expect(peakHour(hist, 'media')).toBe(null);
  });
});

describe('classifyObservedChronotype', () => {
  const at = (hourUtc, kind = 'media.listen') => ({ kind, happenedAt: `2026-07-04T${String(hourUtc).padStart(2, '0')}:00:00Z` });
  it('returns null type below the minimum sample size', () => {
    const hist = chronotypeHistogram([at(9), at(9)], 'UTC');
    expect(classifyObservedChronotype(hist).type).toBe(null);
  });
  it('classifies an early cluster as morning', () => {
    const events = [6, 7, 7, 8, 8, 9].map((h) => at(h));
    const hist = chronotypeHistogram(events, 'UTC');
    expect(classifyObservedChronotype(hist).type).toBe('morning');
  });
  it('classifies a late cluster as evening', () => {
    const events = [18, 19, 20, 20, 21, 22].map((h) => at(h));
    const hist = chronotypeHistogram(events, 'UTC');
    expect(classifyObservedChronotype(hist).type).toBe('evening');
  });
  it('uses a circular mean so a midnight-wrapped night-owl classifies as evening, not morning', () => {
    // Active 22:00–02:00 — a linear mean would land near noon (wrong); the
    // circular mean wraps the center near midnight, and the small-hours band
    // must then read as evening (a night owl), never 'morning'.
    const events = [22, 23, 0, 1, 2, 23].map((h) => at(h));
    const hist = chronotypeHistogram(events, 'UTC');
    const { type, centerHour } = classifyObservedChronotype(hist);
    expect(centerHour).not.toBeGreaterThan(3); // wrapped near midnight, not ~12
    expect(type).toBe('evening');
  });
  it('classifies a small-hours center (night owl) as evening', () => {
    const events = [23, 0, 0, 1, 1, 2].map((h) => at(h));
    const { type } = classifyObservedChronotype(chronotypeHistogram(events, 'UTC'));
    expect(type).toBe('evening');
  });
});

describe('compareChronotype — divergence is signal, not error', () => {
  it('agrees when both match', () => {
    expect(compareChronotype('morning', 'morning')).toMatchObject({ agree: true, divergence: 'none' });
  });
  it('flags adjacent types as mild divergence', () => {
    expect(compareChronotype('morning', 'intermediate')).toMatchObject({ agree: false, divergence: 'mild', distance: 1 });
  });
  it('flags morning-vs-evening as strong divergence', () => {
    expect(compareChronotype('morning', 'evening')).toMatchObject({ agree: false, divergence: 'strong', distance: 2 });
  });
  it('returns unknown (never a false divergence) when a side is missing', () => {
    expect(compareChronotype(null, 'evening')).toMatchObject({ agree: null, divergence: 'unknown' });
    expect(compareChronotype('morning', null)).toMatchObject({ agree: null, divergence: 'unknown' });
  });
});

describe('provenance — observed evidence supplements, never overwrites stated', () => {
  it('observed evidence records carry source: observed and never mutate a stated object', () => {
    // The comparison surfaces both values side by side; the stated value is
    // passed through untouched regardless of what was observed.
    const stated = Object.freeze({ type: 'morning' });
    const cmp = compareChronotype(stated.type, 'evening');
    expect(stated.type).toBe('morning'); // unchanged (frozen would throw on mutation)
    expect(cmp.statedType).toBe('morning');
    expect(cmp.observedType).toBe('evening');
  });
});

describe('getObservedEvidence', () => {
  beforeEach(() => {
    ioState.files.clear();
    ioState.files.set('/tw/chronotype-observed.json', { observedType: 'evening' });
  });

  it('has no stated chronotype and no divergence for the default record a read has saved (#26607)', async () => {
    ioState.files.set('/tw/chronotype.json', { type: 'intermediate', confidence: 0, derivedAt: '2026-01-01T00:00:00.000Z' });
    expect(await getObservedEvidence()).toMatchObject({
      chronotype: { observedType: 'evening' },
      statedChronotype: null,
      chronotypeComparison: { divergence: 'unknown' },
    });
  });

  it('compares a chronotype that rests on saved times', async () => {
    ioState.files.set('/tw/chronotype.json', { type: 'morning', confidence: 0.3, derivedAt: '2026-01-01T00:00:00.000Z' });
    expect(await getObservedEvidence()).toMatchObject({
      statedChronotype: { type: 'morning', confidence: 0.3 },
      chronotypeComparison: { divergence: 'strong' },
    });
  });
});

describe('buildConsumptionBrief', () => {
  it('renders numbers only — no invented interpretation', () => {
    const taste = {
      windows: {
        month: {
          days: 30,
          listen: { total: 5, topArtists: [{ name: 'A', count: 3 }], topGenres: [], novelty: { noveltyRatio: 0.6, distinct: 3, total: 5 } },
          watch: { total: 2, topChannels: [{ name: 'Chan', count: 2 }], topTopics: [] },
        },
      },
    };
    const brief = buildConsumptionBrief(taste);
    expect(brief).toContain('A (3)');
    expect(brief).toContain('Chan (2)');
    expect(brief).toContain('Novelty ratio: 0.6');
  });
  it('is safe on empty/absent evidence', () => {
    expect(buildConsumptionBrief(null)).toBe('');
  });
});

describe('aggregateTwinEvidence — erasure cascade', () => {
  const TASTE_PATH = '/tw/taste-observed.json';
  const CHRONO_PATH = '/tw/chronotype-observed.json';
  const eraseNow = Date.parse('2026-07-10T12:00:00.000Z');
  const laterNow = Date.parse('2026-07-11T12:00:00.000Z');
  const priorInterpretation = {
    text: 'My listening leans toward synthwave.',
    provider: 'example-provider',
    providerName: 'Example Provider',
    model: 'example-model',
    usedFallback: false,
    generatedAt: '2026-07-05T00:00:00.000Z',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    ioState.files.clear();
    ioState.dbRows = [];
  });

  it('refreshes taste and chronotype evidence, clears stale interpretation, and stamps observedClearedAt on erasure', async () => {
    ioState.files.set(TASTE_PATH, {
      source: 'observed',
      derivedAt: '2026-07-05T00:00:00.000Z',
      windows: { month: { listen: { total: 12 }, watch: { total: 0 } } },
      interpretation: priorInterpretation,
    });
    ioState.files.set(CHRONO_PATH, {
      source: 'observed',
      derivedAt: '2026-07-05T00:00:00.000Z',
      sampleSize: 12,
      observedType: 'evening',
    });

    await aggregateTwinEvidence({ now: eraseNow, erased: true });

    const taste = ioState.files.get(TASTE_PATH);
    const chronotype = ioState.files.get(CHRONO_PATH);
    expect(taste.derivedAt).toBe('2026-07-10T12:00:00.000Z');
    expect(taste.observedClearedAt).toBe('2026-07-10T12:00:00.000Z');
    expect(taste.interpretation).toBeUndefined();
    expect(taste.windows.month.listen.total).toBe(0);
    expect(taste.windows.month.watch.total).toBe(0);
    expect(chronotype.derivedAt).toBe('2026-07-10T12:00:00.000Z');
    expect(chronotype.observedClearedAt).toBe('2026-07-10T12:00:00.000Z');
    expect(chronotype.sampleSize).toBe(0);
    expect(chronotype.observedType).toBeNull();
  });

  it('clears stale interpretation on partial erasure while keeping remaining media evidence', async () => {
    ioState.files.set(TASTE_PATH, {
      source: 'observed',
      derivedAt: '2026-07-05T00:00:00.000Z',
      interpretation: priorInterpretation,
    });
    ioState.dbRows = [
      {
        kind: 'media.watch',
        source: 'youtube',
        happened_at: '2026-07-09T20:00:00.000Z',
        title: 'Example Video',
        summary: 'Example Channel',
        dedupe_key: 'yt:v1:2026-07-09',
        metadata: { videoId: 'v1', channel: 'Example Channel' },
      },
    ];

    await aggregateTwinEvidence({ now: eraseNow, erased: true });

    const taste = ioState.files.get(TASTE_PATH);
    expect(taste.observedClearedAt).toBe('2026-07-10T12:00:00.000Z');
    expect(taste.interpretation).toBeUndefined();
    expect(taste.windows.month.listen.total).toBe(0);
    expect(taste.windows.month.watch.total).toBe(1);
  });

  it('forgets the saved taste prompts only when the erase removed something (#26116)', async () => {
    await aggregateTwinEvidence({ now: laterNow });
    await aggregateTwinEvidence({ now: eraseNow, erased: true, deleted: 0 });
    expect(forgetSentPrompts).not.toHaveBeenCalled();
    await aggregateTwinEvidence({ now: eraseNow, erased: true, deleted: 3 });
    expect(forgetSentPrompts).toHaveBeenCalledTimes(1);
  });

  it('preserves observedClearedAt and post-erasure interpretation across subsequent normal recomputes', async () => {
    await aggregateTwinEvidence({ now: eraseNow, erased: true });
    ioState.files.set(TASTE_PATH, {
      ...ioState.files.get(TASTE_PATH),
      interpretation: { ...priorInterpretation, generatedAt: '2026-07-10T18:00:00.000Z', text: 'Fresh reflection.' },
    });

    await aggregateTwinEvidence({ now: laterNow });

    const taste = ioState.files.get(TASTE_PATH);
    const chronotype = ioState.files.get(CHRONO_PATH);
    expect(taste.observedClearedAt).toBe('2026-07-10T12:00:00.000Z');
    expect(taste.interpretation?.text).toBe('Fresh reflection.');
    expect(chronotype.observedClearedAt).toBe('2026-07-10T12:00:00.000Z');
  });
});
