import { describe, it, expect } from 'vitest';
import {
  mergeObjectLWW,
  unionByKey,
  mergeTaste,
  mergeMeta,
  mergeConfidence,
  mergeSocialAccounts,
  mergeAutobiographyStories,
  mergeTasteObserved,
  mergeChronotypeObserved,
  safeMdName,
  TEST_HISTORY_KEYS,
} from './digital-twin-sync.js';
import { documentContentStamp } from '../../lib/digitalTwin/syncMerge.js';

// Minimal shape of a digital-twin evaluation-run history entry — the real
// schemas (digitalTwinValidation.js) key each run on `runId`, never `id`.
const run = (runId, timestamp) => ({ runId, timestamp, providerId: 'example-provider', model: 'example-model', score: 0.5 });

describe('mergeObjectLWW', () => {
  it('takes remote when local is missing', () => {
    expect(mergeObjectLWW(null, { updatedAt: '2026-01-01' })).toEqual({
      merged: { updatedAt: '2026-01-01' },
      changed: true,
    });
  });
  it('keeps local when remote is missing/invalid', () => {
    expect(mergeObjectLWW({ updatedAt: '2026-01-01' }, null).changed).toBe(false);
  });
  it('remote wins only when strictly newer', () => {
    const local = { v: 'L', updatedAt: '2026-01-02' };
    expect(mergeObjectLWW(local, { v: 'R', updatedAt: '2026-01-01' }).merged.v).toBe('L');
    expect(mergeObjectLWW(local, { v: 'R', updatedAt: '2026-01-03' }).merged.v).toBe('R');
    expect(mergeObjectLWW(local, { v: 'R', updatedAt: '2026-01-02' }).changed).toBe(false);
  });
  it('federates observed evidence (#2156) LWW on derivedAt — newest observation wins', () => {
    // taste-observed.json / chronotype-observed.json are regenerated derived
    // records, so the sync merges them wholesale on the derivedAt stamp.
    const local = { source: 'observed', derivedAt: '2026-07-01T00:00:00Z', observedType: 'morning' };
    const remote = { source: 'observed', derivedAt: '2026-07-05T00:00:00Z', observedType: 'evening' };
    expect(mergeObjectLWW(local, remote, 'derivedAt').merged.observedType).toBe('evening');
    expect(mergeObjectLWW(remote, local, 'derivedAt').merged.observedType).toBe('evening');
    // A peer that sends no observed evidence can't blank the local record.
    expect(mergeObjectLWW(local, null, 'derivedAt')).toEqual({ merged: local, changed: false });
  });
});

describe('mergeTasteObserved (#2156 — preserve user AI interpretation across LWW)', () => {
  // Signal = a populated month window; empty = zeroed rollups (idle peer).
  const withSignal = (derivedAt, extra = {}) => ({
    source: 'observed', derivedAt,
    windows: { month: { listen: { total: 5 }, watch: { total: 0 } } },
    ...extra,
  });
  const empty = (derivedAt, extra = {}) => ({
    source: 'observed', derivedAt,
    windows: { month: { listen: { total: 0 }, watch: { total: 0 } } },
    ...extra,
  });
  const body = (derivedAt, extra = {}) => withSignal(derivedAt, extra);
  const interp = (generatedAt, text = 'x') => ({ text, generatedAt });

  it('LWW on derivedAt for the rollup body when both sides have signal', () => {
    const local = withSignal('2026-07-01T00:00:00Z', { windows: { month: { listen: { total: 1 }, watch: { total: 0 } } } });
    const remote = withSignal('2026-07-05T00:00:00Z', { windows: { month: { listen: { total: 9 }, watch: { total: 0 } } } });
    expect(mergeTasteObserved(local, remote).merged.windows.month.listen.total).toBe(9);
  });

  it('a populated record is never clobbered by a newer EMPTY one (idle peer)', () => {
    const local = withSignal('2026-07-01T00:00:00Z');
    const remoteEmptyNewer = empty('2026-07-09T00:00:00Z'); // newer, but no signal
    const { merged, changed } = mergeTasteObserved(local, remoteEmptyNewer);
    expect(merged.derivedAt).toBe('2026-07-01T00:00:00Z'); // local (populated) kept
    expect(changed).toBe(false);
  });

  it('a populated remote replaces an empty local regardless of recency', () => {
    const localEmptyNewer = empty('2026-07-09T00:00:00Z');
    const remotePopulatedOlder = withSignal('2026-07-01T00:00:00Z');
    expect(mergeTasteObserved(localEmptyNewer, remotePopulatedOlder).merged.windows.month.listen.total).toBe(5);
  });

  it('keeps the local interpretation when a newer remote recompute carries none', () => {
    // The exact drop bug: peer recompute wins the body but must NOT lose the
    // user's interpretation.
    const local = body('2026-07-01T00:00:00Z', { interpretation: interp('2026-07-02T00:00:00Z', 'mine') });
    const remote = body('2026-07-05T00:00:00Z'); // newer body, no interpretation
    const { merged, changed } = mergeTasteObserved(local, remote);
    expect(merged.derivedAt).toBe('2026-07-05T00:00:00Z'); // remote body won
    expect(merged.interpretation.text).toBe('mine');       // interpretation survived
    expect(changed).toBe(true);
  });

  it('takes the newer interpretation regardless of which body won', () => {
    const local = body('2026-07-05T00:00:00Z', { interpretation: interp('2026-07-01T00:00:00Z', 'old') });
    const remote = body('2026-07-01T00:00:00Z', { interpretation: interp('2026-07-06T00:00:00Z', 'new') });
    const merged = mergeTasteObserved(local, remote).merged;
    expect(merged.derivedAt).toBe('2026-07-05T00:00:00Z'); // local body won (newer)
    expect(merged.interpretation.text).toBe('new');        // remote interpretation is newer
  });

  it('is a no-op when neither side has an interpretation and the body is unchanged', () => {
    const local = body('2026-07-05T00:00:00Z');
    const remote = body('2026-07-01T00:00:00Z');
    expect(mergeTasteObserved(local, remote).changed).toBe(false);
  });

  it('prevents an older populated remote and its interpretation from resurrecting erased evidence', () => {
    const clearedLocal = empty('2026-07-10T00:00:00Z', { observedClearedAt: '2026-07-10T00:00:00Z' });
    const staleRemote = withSignal('2026-07-05T00:00:00Z', {
      interpretation: interp('2026-07-06T00:00:00Z', 'stale prose'),
    });
    const { merged, changed } = mergeTasteObserved(clearedLocal, staleRemote);
    expect(changed).toBe(false);
    expect(merged).toEqual(clearedLocal);
    expect(merged.interpretation).toBeUndefined();
  });

  it('propagates a remote observedClearedAt erasure over older local evidence and interpretation', () => {
    const staleLocal = withSignal('2026-07-05T00:00:00Z', {
      interpretation: interp('2026-07-06T00:00:00Z', 'stale prose'),
    });
    const clearedRemote = empty('2026-07-10T00:00:00Z', { observedClearedAt: '2026-07-10T00:00:00Z' });
    const { merged, changed } = mergeTasteObserved(staleLocal, clearedRemote);
    expect(changed).toBe(true);
    expect(merged).toEqual(clearedRemote);
    expect(merged.interpretation).toBeUndefined();
  });

  it('suppresses a pre-erasure interpretation even when a post-erasure rollup body wins, while allowing post-erasure interpretations', () => {
    const clearedRemote = empty('2026-07-10T00:00:00Z', { observedClearedAt: '2026-07-10T00:00:00Z' });
    const newerBodyStaleInterp = withSignal('2026-07-12T00:00:00Z', {
      interpretation: interp('2026-07-06T00:00:00Z', 'pre-erasure prose'),
    });
    const stripped = mergeTasteObserved(newerBodyStaleInterp, clearedRemote);
    expect(stripped.changed).toBe(true);
    expect(stripped.merged.derivedAt).toBe('2026-07-12T00:00:00Z');
    expect(stripped.merged.observedClearedAt).toBe('2026-07-10T00:00:00Z');
    expect(stripped.merged.interpretation).toBeUndefined();

    const postErasure = withSignal('2026-07-12T00:00:00Z', {
      interpretation: interp('2026-07-12T01:00:00Z', 'fresh prose'),
    });
    const kept = mergeTasteObserved(clearedRemote, postErasure);
    expect(kept.changed).toBe(true);
    expect(kept.merged.derivedAt).toBe('2026-07-12T00:00:00Z');
    expect(kept.merged.observedClearedAt).toBe('2026-07-10T00:00:00Z');
    expect(kept.merged.interpretation?.text).toBe('fresh prose');
  });
});

describe('mergeChronotypeObserved (#2156 — signal-aware LWW)', () => {
  const rec = (derivedAt, sampleSize, observedType, extra = {}) => ({
    source: 'observed', derivedAt, sampleSize, observedType, ...extra,
  });
  it('LWW on derivedAt when both sides have activity', () => {
    const local = rec('2026-07-01T00:00:00Z', 40, 'morning');
    const remote = rec('2026-07-05T00:00:00Z', 60, 'evening');
    expect(mergeChronotypeObserved(local, remote).merged.observedType).toBe('evening');
  });
  it('a populated histogram is not clobbered by a newer empty one (sampleSize 0)', () => {
    const local = rec('2026-07-01T00:00:00Z', 40, 'morning');
    const remoteEmpty = rec('2026-07-09T00:00:00Z', 0, null);
    expect(mergeChronotypeObserved(local, remoteEmpty).merged.observedType).toBe('morning');
  });
  it('honors observedClearedAt in both directions and allows newer post-erasure observations', () => {
    const stale = rec('2026-07-01T00:00:00Z', 40, 'morning');
    const cleared = rec('2026-07-10T00:00:00Z', 0, null, { observedClearedAt: '2026-07-10T00:00:00Z' });
    expect(mergeChronotypeObserved(cleared, stale)).toEqual({ merged: cleared, changed: false });
    expect(mergeChronotypeObserved(stale, cleared)).toEqual({ merged: cleared, changed: true });

    const postErasure = rec('2026-07-12T00:00:00Z', 15, 'evening');
    const resynced = mergeChronotypeObserved(cleared, postErasure);
    expect(resynced.changed).toBe(true);
    expect(resynced.merged).toEqual({ ...postErasure, observedClearedAt: '2026-07-10T00:00:00Z' });
  });
});

describe('unionByKey', () => {
  it('adds remote records not present locally; keeps local on conflict (add-only)', () => {
    const { merged, changed } = unionByKey(
      [{ id: 'a', v: 'L' }],
      [{ id: 'a', v: 'R' }, { id: 'b', v: 'R' }],
      'id'
    );
    expect(merged).toHaveLength(2);
    expect(merged.find((x) => x.id === 'a').v).toBe('L');
    expect(changed).toBe(true);
  });
  it('LWW on conflict when a timestampField is provided', () => {
    const { merged } = unionByKey(
      [{ id: 'a', v: 'L', updatedAt: '2026-01-01' }],
      [{ id: 'a', v: 'R', updatedAt: '2026-01-09' }],
      'id',
      'updatedAt'
    );
    expect(merged[0].v).toBe('R');
  });
  it('tolerates non-array inputs', () => {
    expect(unionByKey(null, undefined, 'id')).toEqual({ merged: [], changed: false });
  });

  // Regression guard for the whole class of bug behind #3529: a keyField that
  // no record actually carries must not silently collapse the array.
  it('keeps every record when NONE of them carry the key field', () => {
    const { merged } = unionByKey(
      [{ runId: 'a' }, { runId: 'b' }],
      [{ runId: 'c' }],
      'nonexistentKey'
    );
    expect(merged.map((x) => x.runId).sort()).toEqual(['a', 'b', 'c']);
  });

  it('treats a blank-string key as unkeyed rather than collapsing on it', () => {
    const { merged } = unionByKey([{ id: '', v: 1 }, { id: '', v: 2 }], [], 'id');
    expect(merged).toHaveLength(2);
  });

  it('is idempotent for unkeyed records — re-merging the same remote adds nothing', () => {
    const local = [{ runId: 'a' }];
    const remote = [{ runId: 'b' }];
    const first = unionByKey(local, remote, 'nonexistentKey');
    const second = unionByKey(first.merged, remote, 'nonexistentKey');
    expect(second.merged).toHaveLength(2);
    expect(second.changed).toBe(false);
  });

  it('signature-matches unkeyed records regardless of property order', () => {
    const { merged, changed } = unionByKey([{ a: 1, b: 2 }], [{ b: 2, a: 1 }], 'id');
    expect(merged).toHaveLength(1);
    expect(changed).toBe(false);
  });
});

describe('mergeTaste', () => {
  it('keeps skipped follow-ups across peers and accepts profiles without skip state', () => {
    const onPeer = (skippedFollowUpIds) => ({
      sections: { food: { status: 'in_progress', responses: [], summary: null, skippedFollowUpIds } },
    });
    const remote = onPeer(['food-fu-spice']);
    const first = mergeTaste(onPeer(undefined), remote);
    expect(first.changed).toBe(true);
    expect(first.merged.sections.food.skippedFollowUpIds).toEqual(['food-fu-spice']);
    const second = mergeTaste(first.merged, onPeer(['food-fu-umami']));
    expect(second.merged.sections.food.skippedFollowUpIds).toEqual(['food-fu-spice', 'food-fu-umami']);
    expect(mergeTaste(second.merged, remote).changed).toBe(false);
    expect(mergeTaste(second.merged, onPeer(undefined)).changed).toBe(false);
  });

  it('unions responses across machines so no answer is lost', () => {
    const local = {
      updatedAt: '2026-03-01',
      sections: { movies: { status: 'in_progress', responses: [{ questionId: 'movies-core-1', answer: 'A', answeredAt: '2026-02-01' }], summary: null } },
    };
    const remote = {
      updatedAt: '2026-03-02',
      sections: { movies: { status: 'in_progress', responses: [{ questionId: 'movies-core-2', answer: 'B', answeredAt: '2026-02-02' }], summary: null } },
    };
    const { merged, changed } = mergeTaste(local, remote);
    const ids = merged.sections.movies.responses.map((r) => r.questionId).sort();
    expect(ids).toEqual(['movies-core-1', 'movies-core-2']);
    expect(changed).toBe(true);
  });

  it('LWW per response by updatedAt||answeredAt', () => {
    const local = { updatedAt: '2026-03-01', sections: { music: { status: 'in_progress', responses: [{ questionId: 'q', answer: 'old', answeredAt: '2026-01-01' }], summary: null } } };
    const remote = { updatedAt: '2026-03-01', sections: { music: { status: 'in_progress', responses: [{ questionId: 'q', answer: 'new', updatedAt: '2026-02-01' }], summary: null } } };
    const { merged } = mergeTaste(local, remote);
    expect(merged.sections.music.responses[0].answer).toBe('new');
  });

  it('adds a whole section the local profile is missing', () => {
    const local = { updatedAt: '2026-03-01', sections: { movies: { status: 'completed', responses: [], summary: 'm' } } };
    const remote = { updatedAt: '2026-03-01', sections: { food: { status: 'in_progress', responses: [{ questionId: 'food-core-1', answer: 'x' }], summary: null } } };
    const { merged, changed } = mergeTaste(local, remote);
    expect(merged.sections.food).toBeDefined();
    expect(merged.sections.movies).toBeDefined();
    expect(changed).toBe(true);
  });

  it('takes the more-complete section status and fills a missing summary', () => {
    const local = { updatedAt: '2026-03-01', sections: { art: { status: 'in_progress', responses: [], summary: null } } };
    const remote = { updatedAt: '2026-03-01', sections: { art: { status: 'completed', responses: [], summary: 'done' } } };
    const { merged } = mergeTaste(local, remote);
    expect(merged.sections.art.status).toBe('completed');
    expect(merged.sections.art.summary).toBe('done');
  });

  it('does not clobber a local summary with remote', () => {
    const local = { updatedAt: '2026-03-01', sections: { art: { status: 'completed', responses: [], summary: 'mine' } } };
    const remote = { updatedAt: '2026-03-09', sections: { art: { status: 'completed', responses: [], summary: 'theirs' } } };
    const { merged } = mergeTaste(local, remote);
    expect(merged.sections.art.summary).toBe('mine');
  });

  it('takes remote profileSummary only when the file is newer', () => {
    const base = { sections: {} };
    expect(mergeTaste({ ...base, updatedAt: '2026-03-09', profileSummary: 'L' }, { ...base, updatedAt: '2026-03-01', profileSummary: 'R' }).merged.profileSummary).toBe('L');
    expect(mergeTaste({ ...base, updatedAt: '2026-03-01', profileSummary: 'L' }, { ...base, updatedAt: '2026-03-09', profileSummary: 'R' }).merged.profileSummary).toBe('R');
  });

  it('takes remote wholesale when local is absent', () => {
    const remote = { updatedAt: '2026-03-01', sections: { movies: { status: 'in_progress', responses: [], summary: null } } };
    expect(mergeTaste(null, remote)).toEqual({ merged: remote, changed: true });
  });

  it('sorts merged responses by questionId (stable on-disk order)', () => {
    const local = { updatedAt: '2026-03-01', sections: { movies: { status: 'in_progress', responses: [{ questionId: 'movies-core-3', answer: 'c' }], summary: null } } };
    const remote = { updatedAt: '2026-03-01', sections: { movies: { status: 'in_progress', responses: [{ questionId: 'movies-core-1', answer: 'a' }, { questionId: 'movies-core-2', answer: 'b' }], summary: null } } };
    const { merged } = mergeTaste(local, remote);
    expect(merged.sections.movies.responses.map((r) => r.questionId)).toEqual(['movies-core-1', 'movies-core-2', 'movies-core-3']);
  });
});

describe('mergeMeta', () => {
  it('never adopts a remote includePrivacyContext (machine-local) and keeps the local value', () => {
    const remote = { settings: { includePrivacyContext: true, maxContextTokens: 1 } };
    const off = mergeMeta({ settings: { maxContextTokens: 2 } }, remote).merged;
    expect(off.settings.includePrivacyContext ?? false).toBe(false);
    const on = mergeMeta({ settings: { includePrivacyContext: true } }, { settings: { includePrivacyContext: false } }).merged;
    expect(on.settings.includePrivacyContext).toBe(true);
  });

  it('unions documents by filename and keeps the local settings when neither side dated them', () => {
    const local = { documents: [{ id: '1', filename: 'SOUL.md', weight: 9 }] };
    const remote = { documents: [{ id: '1', filename: 'SOUL.md', weight: 1 }, { id: '2', filename: 'FAVORITES.md', weight: 5 }] };
    const { merged, changed } = mergeMeta(local, remote);
    expect(merged.documents).toHaveLength(2);
    expect(merged.documents.find((d) => d.filename === 'SOUL.md').weight).toBe(9);
    expect(changed).toBe(true);
  });

  describe('document settings', () => {
    const base = { id: 'local', filename: 'PRIVATE.md', title: 'Private', category: 'core', enabled: true, weight: 5, priority: 50, createdAt: '2026-01-01T00:00:00.000Z' };
    const settings = { title: 'Diary', category: 'lifestyle', enabled: false, weight: 2, priority: 70 };
    const mergedDocument = (local, remote) => {
      const { merged } = mergeMeta({ documents: [local] }, { documents: [remote] });
      return merged.documents[0];
    };

    it('takes all five from the side that changed them last, in both directions, and passes the date on', () => {
      const changed = { ...base, id: 'peer', ...settings, updatedAt: '2026-02-01T00:00:00.000Z', contentUpdatedAt: base.createdAt, settingsUpdatedAt: '2026-02-01T00:00:00.000Z' };
      const received = mergedDocument(base, changed);
      expect(received).toMatchObject({ ...settings, id: 'local', settingsUpdatedAt: changed.settingsUpdatedAt });
      expect(mergedDocument(changed, base)).toEqual(changed);
      expect(mergedDocument({ ...base, id: 'third' }, received)).toMatchObject({ ...settings, id: 'third' });
      const again = { ...changed, enabled: true, settingsUpdatedAt: '2026-03-01T00:00:00.000Z' };
      expect(mergedDocument(received, again).enabled).toBe(true);
      expect(mergedDocument(again, received).enabled).toBe(true);
    });

    it.each(['2026-01-15T00:00:00.000Z', '2026-03-01T00:00:00.000Z'])('keeps a switch on one side and an edit of the text at %s on the other', (editedAt) => {
      const switched = { ...base, enabled: false, updatedAt: '2026-02-01T00:00:00.000Z', contentUpdatedAt: base.createdAt, settingsUpdatedAt: '2026-02-01T00:00:00.000Z' };
      const edited = { ...base, id: 'peer', updatedAt: editedAt };
      for (const document of [mergedDocument(switched, edited), mergedDocument(edited, switched)]) {
        expect(document.enabled).toBe(false);
        expect(documentContentStamp(document)).toBe(editedAt);
      }
    });
  });

  it('unions all four test histories by runId and personas by id', () => {
    const local = { testHistory: [run('t1', '2026-01-01T00:00:00.000Z')], personas: [{ id: 'p1' }] };
    const remote = {
      testHistory: [run('t2', '2026-01-02T00:00:00.000Z')],
      valuesTestHistory: [run('v1', '2026-01-01T00:00:00.000Z')],
      adversarialTestHistory: [run('a1', '2026-01-01T00:00:00.000Z')],
      multiTurnTestHistory: [run('m1', '2026-01-01T00:00:00.000Z')],
      personas: [{ id: 'p2' }],
    };
    const { merged } = mergeMeta(local, remote);
    expect(merged.testHistory.map((x) => x.runId).sort()).toEqual(['t1', 't2']);
    expect(merged.valuesTestHistory).toHaveLength(1);
    expect(merged.adversarialTestHistory).toHaveLength(1);
    expect(merged.multiTurnTestHistory).toHaveLength(1);
    expect(merged.personas.map((x) => x.id).sort()).toEqual(['p1', 'p2']);
  });

  // #3529: these arrays were unioned on 'id', which no run entry carries, so
  // every entry collided on the `undefined` map key and the merge collapsed
  // each history down to a single record on the FIRST peer sync.
  it('preserves multi-entry test histories from BOTH peers without collapsing', () => {
    const local = Object.fromEntries(TEST_HISTORY_KEYS.map((key) => [key, [
      run(`${key}-L1`, '2026-01-03T00:00:00.000Z'),
      run(`${key}-L2`, '2026-01-01T00:00:00.000Z'),
    ]]));
    const remote = Object.fromEntries(TEST_HISTORY_KEYS.map((key) => [key, [
      run(`${key}-R1`, '2026-01-04T00:00:00.000Z'),
      run(`${key}-R2`, '2026-01-02T00:00:00.000Z'),
    ]]));

    const { merged, changed } = mergeMeta(local, remote);
    expect(changed).toBe(true);
    for (const key of TEST_HISTORY_KEYS) {
      expect(merged[key].map((x) => x.runId).sort()).toEqual(
        [`${key}-L1`, `${key}-L2`, `${key}-R1`, `${key}-R2`].sort()
      );
    }
  });

  it('re-sorts a merged history newest-first so the readers\' slice(0, N) stays "most recent N"', () => {
    const local = { testHistory: [run('L1', '2026-01-03T00:00:00.000Z'), run('L2', '2026-01-01T00:00:00.000Z')] };
    const remote = { testHistory: [run('R1', '2026-01-04T00:00:00.000Z'), run('R2', '2026-01-02T00:00:00.000Z')] };
    const { merged } = mergeMeta(local, remote);
    expect(merged.testHistory.map((x) => x.runId)).toEqual(['R1', 'L1', 'R2', 'L2']);
  });

  it('orders same-timestamp runs identically on both peers (runId tiebreak)', () => {
    const a = run('aaa', '2026-01-01T00:00:00.000Z');
    const b = run('bbb', '2026-01-01T00:00:00.000Z');
    const onPeerA = mergeMeta({ testHistory: [a] }, { testHistory: [b] }).merged.testHistory;
    const onPeerB = mergeMeta({ testHistory: [b] }, { testHistory: [a] }).merged.testHistory;
    expect(onPeerA.map((x) => x.runId)).toEqual(['aaa', 'bbb']);
    expect(onPeerB.map((x) => x.runId)).toEqual(onPeerA.map((x) => x.runId));
  });

  it('sorts timestamp-less legacy runs last instead of ahead of dated ones', () => {
    const local = { testHistory: [{ runId: 'legacy' }] };
    const remote = { testHistory: [run('R1', '2026-01-04T00:00:00.000Z')] };
    const { merged } = mergeMeta(local, remote);
    expect(merged.testHistory.map((x) => x.runId)).toEqual(['R1', 'legacy']);
  });

  it('keeps the local copy of a run that both peers already have (add-only)', () => {
    const local = { testHistory: [{ ...run('shared', '2026-01-01T00:00:00.000Z'), score: 0.9 }] };
    const remote = { testHistory: [{ ...run('shared', '2026-01-01T00:00:00.000Z'), score: 0.1 }] };
    const { merged, changed } = mergeMeta(local, remote);
    expect(merged.testHistory).toHaveLength(1);
    expect(merged.testHistory[0].score).toBe(0.9);
    expect(changed).toBe(false);
  });

  // #3530: documents unioned add-only with no deletion tracking, so a peer that
  // still held a document the user deleted re-inserted its metadata entry (and
  // applyDocuments re-wrote the .md file) on every subsequent sync.
  describe('deleted-document tombstones (#3530)', () => {
    const DELETED_AT = '2026-02-01T00:00:00.000Z';
    const tomb = (filename, deletedAt = DELETED_AT) => ({ filename, deletedAt });
    const doc = (filename, extra = {}) => ({ id: `id-${filename}`, filename, weight: 5, ...extra });

    it('does not resurrect a document the local machine deleted', () => {
      const local = { documents: [doc('SOUL.md')], deletedDocuments: [tomb('CUSTOM_ROUTINE.md')] };
      const remote = { documents: [doc('SOUL.md'), doc('CUSTOM_ROUTINE.md', { createdAt: '2026-01-01T00:00:00.000Z' })] };
      const { merged, changed } = mergeMeta(local, remote);
      expect(merged.documents.map((d) => d.filename)).toEqual(['SOUL.md']);
      expect(changed).toBe(false);
    });

    it('suppresses a resurrected document that carries no creation stamp (legacy entry)', () => {
      const local = { documents: [], deletedDocuments: [tomb('CUSTOM_ROUTINE.md')] };
      const { merged, changed } = mergeMeta(local, { documents: [doc('CUSTOM_ROUTINE.md')] });
      expect(merged.documents ?? []).toEqual([]);
      expect(changed).toBe(false);
    });

    it('propagates a peer\'s delete: drops the local entry and adopts the tombstone', () => {
      const local = { documents: [doc('CUSTOM_ROUTINE.md', { createdAt: '2026-01-01T00:00:00.000Z' })], deletedDocuments: [] };
      const remote = { documents: [], deletedDocuments: [tomb('CUSTOM_ROUTINE.md')] };
      const { merged, changed } = mergeMeta(local, remote);
      expect(merged.documents).toEqual([]);
      expect(merged.deletedDocuments).toEqual([tomb('CUSTOM_ROUTINE.md')]);
      expect(changed).toBe(true);
    });

    it('does NOT suppress a document re-created after the delete, and prunes the stale tombstone', () => {
      const recreated = doc('CUSTOM_ROUTINE.md', { createdAt: '2026-03-01T00:00:00.000Z' });
      // The peer still holds the tombstone from the earlier delete.
      const local = { documents: [recreated], deletedDocuments: [] };
      const remote = { documents: [], deletedDocuments: [tomb('CUSTOM_ROUTINE.md')] };
      const { merged, changed } = mergeMeta(local, remote);
      expect(merged.documents ?? local.documents).toEqual([recreated]);
      expect(merged.deletedDocuments ?? []).toEqual([]);
      expect(changed).toBe(false);
      // …and the peer receiving the re-created doc accepts it, dropping its own tombstone.
      const onPeer = mergeMeta(remote, local);
      expect(onPeer.merged.documents).toEqual([recreated]);
      expect(onPeer.merged.deletedDocuments).toEqual([]);
      expect(onPeer.changed).toBe(true);
    });

    it('keeps the newer of two competing deletes and converges in both directions', () => {
      const a = { documents: [], deletedDocuments: [tomb('A.md', '2026-01-01T00:00:00.000Z')] };
      const b = { documents: [], deletedDocuments: [tomb('A.md', '2026-05-01T00:00:00.000Z'), tomb('B.md')] };
      expect(mergeMeta(a, b).merged.deletedDocuments)
        .toEqual(mergeMeta(b, a).merged.deletedDocuments ?? b.deletedDocuments);
      expect(mergeMeta(a, b).merged.deletedDocuments).toEqual([tomb('A.md', '2026-05-01T00:00:00.000Z'), tomb('B.md')]);
    });

    it('adopts the peer\'s newer creation stamp so a third peer\'s tombstone can\'t reap the re-created doc', () => {
      // This machine has the ORIGINAL entry; the peer re-created the document
      // after a delete. Without propagating the newer stamp, the stale local
      // entry would later be reaped by a third peer still holding the tombstone.
      const local = { documents: [doc('CUSTOM_ROUTINE.md', { createdAt: '2026-01-01T00:00:00.000Z', weight: 9 })] };
      const remote = { documents: [doc('CUSTOM_ROUTINE.md', { createdAt: '2026-03-01T00:00:00.000Z', weight: 1 })] };
      const { merged, changed } = mergeMeta(local, remote);
      expect(changed).toBe(true);
      expect(merged.documents[0].createdAt).toBe('2026-03-01T00:00:00.000Z');
      expect(merged.documents[0].weight).toBe(9); // the rest of the entry stays add-only

      // …and that refreshed entry now survives the stale tombstone.
      const third = { documents: [], deletedDocuments: [tomb('CUSTOM_ROUTINE.md')] };
      expect(mergeMeta(merged, third).merged.documents).toEqual(merged.documents);
    });

    it('does not reap a document edited after another machine deleted it', () => {
      const edited = doc('CUSTOM_ROUTINE.md', { createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-03-01T00:00:00.000Z' });
      const { merged } = mergeMeta({ documents: [edited] }, { documents: [], deletedDocuments: [tomb('CUSTOM_ROUTINE.md')] });
      expect(merged.documents ?? [edited]).toEqual([edited]);
      // …and the superseded tombstone is pruned rather than retried every cycle.
      expect(merged.deletedDocuments ?? []).toEqual([]);
    });

    it('still reaps a document whose last edit predates the delete', () => {
      const stale = doc('CUSTOM_ROUTINE.md', { createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-15T00:00:00.000Z' });
      const { merged } = mergeMeta({ documents: [stale] }, { documents: [], deletedDocuments: [tomb('CUSTOM_ROUTINE.md')] });
      expect(merged.documents).toEqual([]);
      expect(merged.deletedDocuments).toEqual([tomb('CUSTOM_ROUTINE.md')]);
    });

    it('leaves local tombstones untouched when an older peer sends none (key-presence guarded)', () => {
      const local = { documents: [doc('SOUL.md')], deletedDocuments: [tomb('GONE.md')] };
      const { merged, changed } = mergeMeta(local, { documents: [doc('SOUL.md')] });
      expect(merged.deletedDocuments ?? local.deletedDocuments).toEqual([tomb('GONE.md')]);
      expect(changed).toBe(false);
    });
  });

  it('leaves histories the peer did not send untouched (key-presence guarded)', () => {
    const local = { testHistory: [run('L1', '2026-01-01T00:00:00.000Z'), run('L2', '2026-01-02T00:00:00.000Z')] };
    const { merged, changed } = mergeMeta(local, { documents: [] });
    expect(merged.testHistory.map((x) => x.runId)).toEqual(['L1', 'L2']);
    expect(changed).toBe(false);
  });

  it('deep-unions enrichment (categories, max question counts, newest session)', () => {
    const local = { enrichment: { completedCategories: ['core'], lastSession: '2026-01-01', questionsAnswered: { core: 3 } } };
    const remote = { enrichment: { completedCategories: ['social'], lastSession: '2026-02-01', questionsAnswered: { core: 5, social: 2 } } };
    const { merged } = mergeMeta(local, remote);
    expect(merged.enrichment.completedCategories).toEqual(['core', 'social']);
    expect(merged.enrichment.lastSession).toBe('2026-02-01');
    expect(merged.enrichment.questionsAnswered).toEqual({ core: 5, social: 2 });
  });

  it('converges on the same ordered traits and enrichment in both directions', () => {
    const older = {
      traits: {
        lastAnalyzed: '2026-01-01T00:00:00Z',
        bigFive: { O: 0.8 },
        valuesHierarchy: [{ value: 'Curiosity', priority: 3 }],
      },
      enrichment: {
        completedCategories: ['favorite_movies'],
        lastSession: '2026-01-03',
        scaleQuestionsAnswered: { 'bf-o-2': 2, 'bf-o-1': 5 },
        listItems: { favorite_movies: [{ title: 'Example movie' }], favorite_books: [{ title: 'Old book' }] },
      },
    };
    const newer = {
      traits: {
        communicationProfile: { verbosity: 7, formality: 4 },
        bigFive: { O: 0.4 },
        lastAnalyzed: '2026-01-02T00:00:00Z',
      },
      enrichment: {
        listItems: { favorite_books: [{ title: 'New book' }] },
        lastSession: '2026-01-04',
        completedCategories: ['favorite_books'],
        scaleQuestionsAnswered: { 'bf-o-3': 3, 'bf-o-1': 1 },
      },
    };
    const a = mergeMeta(older, newer);
    const b = mergeMeta(newer, older);
    expect(a.changed).toBe(true);
    expect(b.changed).toBe(true);
    expect(JSON.stringify(a.merged.traits)).toBe(JSON.stringify(b.merged.traits));
    expect(JSON.stringify(a.merged.enrichment)).toBe(JSON.stringify(b.merged.enrichment));
    expect(a.merged.traits).toEqual({ ...newer.traits, valuesHierarchy: older.traits.valuesHierarchy });
    expect(a.merged.enrichment).toEqual({
      completedCategories: ['favorite_books', 'favorite_movies'],
      lastSession: newer.enrichment.lastSession,
      listItems: { ...older.enrichment.listItems, ...newer.enrichment.listItems },
      scaleQuestionsAnswered: { 'bf-o-1': 1, 'bf-o-2': 2, 'bf-o-3': 3 },
    });
    expect(mergeMeta(a.merged, b.merged).changed).toBe(false);
  });

  it('keeps the local list on a session tie and retains explicit empty values', () => {
    const local = {
      traits: { lastAnalyzed: '2026-01-02', valuesHierarchy: [] },
      enrichment: { completedCategories: [], lastSession: null, listItems: { favorite_books: [] } },
    };
    const remote = {
      traits: { lastAnalyzed: '2026-01-01', valuesHierarchy: [{ value: 'Curiosity', priority: 3 }] },
      enrichment: { listItems: { favorite_books: [{ title: 'Example book' }] } },
    };
    expect(mergeMeta(local, remote)).toEqual({ merged: local, changed: false });
  });

  it('converges for conflicting traits and scale answers without timestamps', () => {
    const a = {
      traits: { bigFive: { O: 0.4 } },
      enrichment: { scaleQuestionsAnswered: { 'bf-o-1': 5 } },
    };
    const b = {
      traits: { bigFive: { O: 0.7 } },
      enrichment: { scaleQuestionsAnswered: { 'bf-o-1': 2 } },
    };
    const merged = mergeMeta(a, b).merged;
    expect(mergeMeta(b, a).merged).toEqual(merged);
    expect(merged.traits).toEqual(b.traits);
    expect(merged.enrichment.scaleQuestionsAnswered).toEqual(a.enrichment.scaleQuestionsAnswered);
  });

  it('preserves traits, scale answers, and lists when an older peer omits them', () => {
    const local = {
      traits: { bigFive: { O: 0.5 } },
      enrichment: {
        completedCategories: [],
        lastSession: '2026-01-01',
        scaleQuestionsAnswered: { 'bf-o-1': 4 },
        listItems: { favorite_books: [{ title: 'Example book' }] },
      },
    };
    const legacy = { enrichment: { lastSession: '2026-01-02', completedCategories: [] } };
    const expected = { ...local, enrichment: { ...local.enrichment, ...legacy.enrichment } };
    expect(mergeMeta(local, legacy)).toEqual({ merged: expected, changed: true });
    expect(mergeMeta(legacy, local)).toEqual({ merged: expected, changed: true });
  });

  it('fills missing settings keys but keeps local values', () => {
    const local = { settings: { maxContextTokens: 8000 } };
    const remote = { settings: { maxContextTokens: 4000, activePersonaId: null } };
    const { merged } = mergeMeta(local, remote);
    expect(merged.settings).toEqual({ maxContextTokens: 8000, activePersonaId: null });
  });

  it('takes remote wholesale when local meta is absent', () => {
    const remote = { documents: [{ id: '1', filename: 'SOUL.md' }] };
    expect(mergeMeta(null, remote)).toEqual({ merged: remote, changed: true });
  });
});

describe('mergeAutobiographyStories', () => {
  it('unions stories by id and unions usedPrompts', () => {
    const local = { stories: [{ id: 's1', content: 'L', createdAt: '2026-01-01' }], usedPrompts: ['childhood-0'] };
    const remote = { stories: [{ id: 's2', content: 'R', createdAt: '2026-01-02' }], usedPrompts: ['family-0'] };
    const { merged, changed } = mergeAutobiographyStories(local, remote);
    expect(merged.stories.map((s) => s.id).sort()).toEqual(['s1', 's2']);
    expect(merged.usedPrompts.sort()).toEqual(['childhood-0', 'family-0']);
    expect(changed).toBe(true);
  });

  it('LWW on a shared story by updatedAt||createdAt', () => {
    const local = { stories: [{ id: 's1', content: 'old', createdAt: '2026-01-01' }] };
    const remote = { stories: [{ id: 's1', content: 'new', createdAt: '2026-01-01', updatedAt: '2026-02-01' }] };
    const { merged } = mergeAutobiographyStories(local, remote);
    expect(merged.stories[0].content).toBe('new');
  });

  it('keeps a score and follow-up questions beside a newer edit from the other machine, and brings them there', () => {
    const story = { id: 's1', content: 'Old', createdAt: '2026-01-01' };
    const scored = { ...story, evaluation: { overallScore: 5, evaluatedAt: '2026-01-02' }, followUpPrompts: ['Why?'], followUpsGeneratedAt: '2026-01-02' };
    const edited = { ...story, content: 'New', updatedAt: '2026-01-03' };
    const { content: _old, ...made } = scored;
    for (const [local, remote] of [[scored, edited], [edited, scored]]) {
      expect(mergeAutobiographyStories({ stories: [local] }, { stories: [remote] }).merged.stories[0]).toEqual({ ...made, ...edited });
    }
    const { merged, changed } = mergeAutobiographyStories({ stories: [story] }, { stories: [scored] });
    expect([merged.stories[0], changed]).toEqual([scored, true]);
    const rescored = { ...scored, evaluation: { overallScore: 7, evaluatedAt: '2026-01-04' } };
    expect(mergeAutobiographyStories({ stories: [rescored] }, { stories: [scored] }).merged.stories[0].evaluation.overallScore).toBe(7);
  });

  it('is a no-op when remote has nothing new', () => {
    const local = { stories: [{ id: 's1', createdAt: '2026-01-01' }], usedPrompts: ['a'] };
    expect(mergeAutobiographyStories(local, { stories: [{ id: 's1', createdAt: '2026-01-01' }], usedPrompts: ['a'] }).changed).toBe(false);
  });

  it('reports a change when the peer brings only a tombstone for a story we never held', () => {
    const local = { stories: [{ id: 's1', createdAt: '2026-01-01' }], usedPrompts: [] };
    const remote = { stories: [{ id: 's1', createdAt: '2026-01-01' }], usedPrompts: [], deletedStories: [{ id: 'gone', deletedAt: '2026-03-01T00:00:00.000Z' }] };
    const { merged, changed } = mergeAutobiographyStories(local, remote);
    expect(changed).toBe(true);
    expect(merged.deletedStories).toEqual([{ id: 'gone', deletedAt: '2026-03-01T00:00:00.000Z' }]);
  });

  it('sorts merged stories by id (stable on-disk order for checksum convergence)', () => {
    const local = { stories: [{ id: 's3', createdAt: '2026-01-03' }], usedPrompts: ['z'] };
    const remote = { stories: [{ id: 's1', createdAt: '2026-01-01' }, { id: 's2', createdAt: '2026-01-02' }], usedPrompts: ['a'] };
    const { merged } = mergeAutobiographyStories(local, remote);
    expect(merged.stories.map((s) => s.id)).toEqual(['s1', 's2', 's3']);
    expect(merged.usedPrompts).toEqual(['a', 'z']);
  });
});

describe('mergeConfidence (analyzed personality traits)', () => {
  it('takes remote when local is missing/invalid', () => {
    const remote = { dimensions: { openness: 0.6 }, overall: 0.6, gaps: [], lastCalculated: '2026-02-01' };
    expect(mergeConfidence(null, remote)).toEqual({ merged: remote, changed: true });
    expect(mergeConfidence(undefined, remote).changed).toBe(true);
  });

  it('keeps local and reports no change when remote is missing/empty', () => {
    const local = { dimensions: { openness: 0.6 }, overall: 0.6, gaps: [], lastCalculated: '2026-02-01' };
    expect(mergeConfidence(local, null).changed).toBe(false);
    expect(mergeConfidence(local, undefined).merged).toBe(local);
  });

  // The higher score per dimension used to win, so a removed document's points came back with the next sync.
  it('gives both machines the newer estimate, also when it is lower', () => {
    const older = { dimensions: { openness: 0.8, extraversion: 0.2 }, overall: 0.5, gaps: [], lastCalculated: '2026-01-01' };
    const newer = { dimensions: { openness: 0.4, extraversion: 0.2 }, overall: 0.3, gaps: [{ dimension: 'openness' }], lastCalculated: '2026-02-01' };
    expect(mergeConfidence(older, newer)).toEqual({ merged: newer, changed: true });
    expect(mergeConfidence(newer, older)).toEqual({ merged: newer, changed: false });
    expect(mergeConfidence(newer, { ...newer }).changed).toBe(false);
  });
});

describe('mergeConfidence between a model\'s scores and the local estimate (#26667)', () => {
  const estimate = { dimensions: { openness: 0.9 }, overall: 0.9, gaps: [], lastCalculated: '2026-01-01' };
  const scored = { dimensions: { openness: 0.4 }, overall: 0.4, gaps: [], lastCalculated: '2026-01-01', source: 'model' };
  it.each([
    ['a newer model result', estimate, { ...scored, lastCalculated: '2026-02-01' }],
    ['a newer local estimate', scored, { ...estimate, lastCalculated: '2026-02-01' }],
    ['a model result of the same time', estimate, scored],
  ])('gives both machines %s, unmixed', (_name, loser, winner) => {
    expect(mergeConfidence(loser, winner)).toEqual({ merged: winner, changed: true });
    expect(mergeConfidence(winner, loser)).toEqual({ merged: winner, changed: false });
  });
});

describe('mergeConfidence between two model runs (#26708)', () => {
  const run = (openness, scoredAt, extra) => ({ dimensions: { openness, values: 0.4 }, overall: 0, gaps: [], source: 'model', lastCalculated: scoredAt ?? '2026-01-01', ...(scoredAt && { scoredAt }), ...extra });

  it('keeps the lower score of the newer run on both machines', () => {
    const older = run(0.8, '2026-01-01', { lastCalculated: '2026-03-01' });
    const newer = run(0.3, '2026-02-01');
    expect(mergeConfidence(older, newer)).toEqual({ merged: newer, changed: true });
    expect(mergeConfidence(newer, older)).toEqual({ merged: newer, changed: false });
  });

  it('keeps the answers given on both machines after one run', () => {
    const a = run(0.45, '2026-01-01', { lastCalculated: '2026-01-02' });
    const b = { ...run(0.3, '2026-01-01', { lastCalculated: '2026-01-03' }), dimensions: { openness: 0.3, values: 0.55 } };
    const { merged } = mergeConfidence(a, b);
    expect(merged).toMatchObject({ dimensions: { openness: 0.45, values: 0.55 }, overall: 0.5, scoredAt: '2026-01-01' });
    expect(mergeConfidence(b, a).merged).toEqual(merged);
    expect(mergeConfidence(merged, b).changed).toBe(false);
  });

  it('accepts a block without the time and gives both sides the known one', () => {
    const timed = run(0.3, '2026-02-01');
    const untimed = run(0.8, undefined);
    const { merged } = mergeConfidence(timed, untimed);
    expect(merged).toMatchObject({ dimensions: { openness: 0.8 }, scoredAt: '2026-02-01' });
    expect(mergeConfidence(untimed, timed).merged).toEqual(merged);
  });
});

describe('mergeMeta wires confidence', () => {
  it('brings over a peer\'s analyzed traits into a fresh local meta', () => {
    const local = { documents: [], confidence: { dimensions: {}, overall: 0, gaps: [], lastCalculated: '' } };
    const remote = { documents: [], confidence: { dimensions: { openness: 0.7 }, overall: 0.7, gaps: [], lastCalculated: '2026-03-01' } };
    const { merged, changed } = mergeMeta(local, remote);
    expect(changed).toBe(true);
    expect(merged.confidence.dimensions.openness).toBe(0.7);
    expect(merged.confidence.lastCalculated).toBe('2026-03-01');
  });

  it('does not blank local confidence when the peer sends none', () => {
    const local = { documents: [], confidence: { dimensions: { openness: 0.7 }, overall: 0.7, lastCalculated: '2026-03-01' } };
    const { merged } = mergeMeta(local, { documents: [] });
    expect(merged.confidence.dimensions.openness).toBe(0.7);
  });
});

describe('mergeSocialAccounts', () => {
  it('takes remote when local is missing/invalid', () => {
    const remote = { accounts: { a1: { platform: 'github', updatedAt: '2026-01-01' } } };
    expect(mergeSocialAccounts(null, remote)).toEqual({ merged: remote, changed: true });
  });

  it('keeps local and reports no change when remote is missing', () => {
    const local = { accounts: { a1: { platform: 'github' } } };
    expect(mergeSocialAccounts(local, null).changed).toBe(false);
  });

  it('unions accounts by id, keeping each side\'s unique entries', () => {
    const local = { accounts: { a1: { platform: 'github', updatedAt: '2026-01-01' } } };
    const remote = { accounts: { a2: { platform: 'x', updatedAt: '2026-01-02' } } };
    const { merged, changed } = mergeSocialAccounts(local, remote);
    expect(Object.keys(merged.accounts).sort()).toEqual(['a1', 'a2']);
    expect(changed).toBe(true);
  });

  it('reports a change when the peer brings only a tombstone for an account we never held', () => {
    const local = { accounts: { a1: { platform: 'github', updatedAt: '2026-01-01' } } };
    const remote = { accounts: { a1: { platform: 'github', updatedAt: '2026-01-01' } }, deletedAccounts: [{ id: 'gone', deletedAt: '2026-03-01T00:00:00.000Z' }] };
    const { merged, changed } = mergeSocialAccounts(local, remote);
    expect(changed).toBe(true);
    expect(merged.deletedAccounts).toEqual([{ id: 'gone', deletedAt: '2026-03-01T00:00:00.000Z' }]);
  });

  it('LWW on a shared account by updatedAt', () => {
    const local = { accounts: { a1: { username: 'old', updatedAt: '2026-01-01' } } };
    const remote = { accounts: { a1: { username: 'new', updatedAt: '2026-02-01' } } };
    expect(mergeSocialAccounts(local, remote).merged.accounts.a1.username).toBe('new');
    const older = { accounts: { a1: { username: 'older', updatedAt: '2025-12-01' } } };
    expect(mergeSocialAccounts(local, older).merged.accounts.a1.username).toBe('old');
    expect(mergeSocialAccounts(local, older).changed).toBe(false);
  });
});

describe('safeMdName (path-traversal guard)', () => {
  it('accepts a plain .md basename', () => {
    expect(safeMdName('SOUL.md')).toBe('SOUL.md');
    expect(safeMdName('My_Doc.MD')).toBe('My_Doc.MD');
  });
  it('rejects traversal, nested paths, dotfiles, and non-md', () => {
    expect(safeMdName('../evil.md')).toBeNull();
    expect(safeMdName('sub/dir/x.md')).toBeNull();
    expect(safeMdName('/abs/x.md')).toBeNull();
    expect(safeMdName('.hidden.md')).toBeNull();
    expect(safeMdName('notes.txt')).toBeNull();
    expect(safeMdName(42)).toBeNull();
  });
});

describe('LWW compares instants, not strings (#23800)', () => {
  // 10:00-07:00 is 17:00Z: the NEWER instant, yet it sorts lexicographically
  // BEFORE the "16:00:00Z" string, so a string compare picks the wrong winner.
  const OFFSET_NEWER = '2026-03-01T10:00:00-07:00';
  const Z_OLDER = '2026-03-01T16:00:00Z';
  // Same instant-order trap via fractional seconds: ".500Z" is newer than "Z"
  // of the same second but a string compare ranks "Z" (0x5A) above ".".
  const FRACTION_NEWER = '2026-03-01T16:00:00.500Z';
  const WHOLE_OLDER = '2026-03-01T16:00:00Z';

  describe('mergeSocialAccounts', () => {
    const acct = (updatedAt, handle) => ({ id: 'a1', handle, createdAt: '2026-01-01T00:00:00Z', updatedAt });
    const run = (localStamp, remoteStamp) => mergeSocialAccounts(
      { accounts: { a1: acct(localStamp, 'local') } },
      { accounts: { a1: acct(remoteStamp, 'remote') } },
    );

    it('remote with a newer instant under a different offset wins', () => {
      const r = run(Z_OLDER, OFFSET_NEWER);
      expect(r.merged.accounts.a1.handle).toBe('remote');
      expect(r.changed).toBe(true);
    });
    it('local with a newer instant under a different offset is kept', () => {
      const r = run(OFFSET_NEWER, Z_OLDER);
      expect(r.merged.accounts.a1.handle).toBe('local');
    });
    it('fractional seconds order correctly', () => {
      expect(run(WHOLE_OLDER, FRACTION_NEWER).merged.accounts.a1.handle).toBe('remote');
      expect(run(FRACTION_NEWER, WHOLE_OLDER).merged.accounts.a1.handle).toBe('local');
    });
  });

  describe('mergeAutobiographyStories', () => {
    const story = (updatedAt, title) => ({ id: 's1', title, createdAt: '2026-01-01T00:00:00Z', updatedAt });
    const run = (localStamp, remoteStamp) => mergeAutobiographyStories(
      { stories: [story(localStamp, 'local')], usedPrompts: [], deletedStories: [] },
      { stories: [story(remoteStamp, 'remote')], usedPrompts: [], deletedStories: [] },
    );

    it('remote with a newer instant under a different offset wins', () => {
      expect(run(Z_OLDER, OFFSET_NEWER).merged.stories[0].title).toBe('remote');
    });
    it('local with a newer instant under a different offset is kept', () => {
      expect(run(OFFSET_NEWER, Z_OLDER).merged.stories[0].title).toBe('local');
    });
    it('fractional seconds order correctly', () => {
      expect(run(WHOLE_OLDER, FRACTION_NEWER).merged.stories[0].title).toBe('remote');
      expect(run(FRACTION_NEWER, WHOLE_OLDER).merged.stories[0].title).toBe('local');
    });
  });
});
