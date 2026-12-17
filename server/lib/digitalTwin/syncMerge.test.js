import { describe, it, expect } from 'vitest';
import {
  mergeObjectLWW,
  unionByKey,
  mergeFeedback,
  mergeTaste,
  mergeMeta,
  mergeConfidence,
} from './syncMerge.js';

// Mixed-offset and fractional-second stamps: the lexicographic order of these
// strings disagrees with their chronological order, so each site must parse.
const LOCAL_Z = '2026-01-01T12:00:00Z';           // 12:00Z
const REMOTE_OFFSET = '2026-01-01T10:00:00-07:00'; // 17:00Z (newer, but sorts first as a string)
const EARLY_Z = '2026-01-01T10:00:00Z';
const EARLY_FRACTIONAL = '2026-01-01T10:00:00.500Z'; // 0.5s newer; '.' sorts before 'Z'

describe('mergeObjectLWW', () => {
  it('takes a remote stamp with a later instant under a different offset', () => {
    const r = mergeObjectLWW({ updatedAt: LOCAL_Z, v: 'local' }, { updatedAt: REMOTE_OFFSET, v: 'remote' });
    expect(r.merged.v).toBe('remote');
    expect(r.changed).toBe(true);
  });

  it('takes a fractional-second remote stamp over a whole-second local one', () => {
    const r = mergeObjectLWW({ updatedAt: EARLY_Z, v: 'local' }, { updatedAt: EARLY_FRACTIONAL, v: 'remote' });
    expect(r.merged.v).toBe('remote');
  });

  it('keeps local on an equal instant written as .000Z vs Z (tie keeps local)', () => {
    const r = mergeObjectLWW({ updatedAt: '2026-01-01T10:00:00.000Z', v: 'local' }, { updatedAt: EARLY_Z, v: 'remote' });
    expect(r.merged.v).toBe('local');
    expect(r.changed).toBe(false);
  });
});

describe('unionByKey with timestampField', () => {
  it('replaces a collision with a later-instant record under a different offset', () => {
    const local = [{ id: 'a', updatedAt: LOCAL_Z, v: 'local' }];
    const remote = [{ id: 'a', updatedAt: REMOTE_OFFSET, v: 'remote' }];
    const { merged, changed } = unionByKey(local, remote, 'id', 'updatedAt');
    expect(merged[0].v).toBe('remote');
    expect(changed).toBe(true);
  });

  it('replaces a collision with a fractional-second newer record', () => {
    const local = [{ id: 'a', updatedAt: EARLY_Z, v: 'local' }];
    const remote = [{ id: 'a', updatedAt: EARLY_FRACTIONAL, v: 'remote' }];
    const { merged } = unionByKey(local, remote, 'id', 'updatedAt');
    expect(merged[0].v).toBe('remote');
  });
});

describe('mergeFeedback', () => {
  const entry = (id, createdAt, validation = 'sounds_like_me') => ({ id, createdAt, validation });

  it('replaces a duplicate-id entry when the remote createdAt is later under a different offset', () => {
    const local = { entries: [entry('a', LOCAL_Z)], stats: {} };
    const remote = { entries: [entry('a', REMOTE_OFFSET, 'doesnt_sound_like_me')] };
    const { merged, changed } = mergeFeedback(local, remote);
    expect(changed).toBe(true);
    expect(merged.entries).toHaveLength(1);
    expect(merged.entries[0].validation).toBe('doesnt_sound_like_me');
  });

  it('replaces a duplicate-id entry with a fractional-second newer createdAt', () => {
    const local = { entries: [entry('a', EARLY_Z)] };
    const remote = { entries: [entry('a', EARLY_FRACTIONAL, 'doesnt_sound_like_me')] };
    const { merged } = mergeFeedback(local, remote);
    expect(merged.entries[0].validation).toBe('doesnt_sound_like_me');
  });

  it('evicts the chronologically oldest entry when over the 500 cap, not the newest', () => {
    // 500 local entries at 12:00:00Z+i seconds; the remote entry is 17:00Z
    // (newest) but sorts lexicographically before every local one.
    const base = Date.parse(LOCAL_Z);
    const local = { entries: Array.from({ length: 500 }, (_, i) =>
      entry(`e${i}`, new Date(base + i * 1000).toISOString())) };
    const remote = { entries: [entry('newest', REMOTE_OFFSET)] };
    const { merged } = mergeFeedback(local, remote);
    expect(merged.entries).toHaveLength(500);
    expect(merged.entries.map((e) => e.id)).toContain('newest');
    expect(merged.entries.map((e) => e.id)).not.toContain('e0');
    expect(merged.entries[merged.entries.length - 1].id).toBe('newest');
  });

  it('picks the chronologically newer updatedAt across offsets', () => {
    const local = { entries: [], updatedAt: LOCAL_Z };
    const remote = { entries: [entry('x', EARLY_Z)], updatedAt: REMOTE_OFFSET };
    const { merged } = mergeFeedback(local, remote);
    expect(merged.updatedAt).toBe(REMOTE_OFFSET);
  });

  it('takes the remote weight source when lastCalculatedAt is later under a different offset', () => {
    const local = { entries: [], lastCalculatedAt: LOCAL_Z, documentWeightAdjustments: { local: 1 } };
    const remote = { entries: [entry('x', EARLY_Z)], lastCalculatedAt: REMOTE_OFFSET, documentWeightAdjustments: { remote: 1 } };
    const { merged } = mergeFeedback(local, remote);
    expect(merged.documentWeightAdjustments).toEqual({ remote: 1 });
    expect(merged.lastCalculatedAt).toBe(REMOTE_OFFSET);
  });

  it('takes the remote weight source on a fractional-second recalculation stamp', () => {
    const local = { entries: [], lastCalculatedAt: EARLY_Z, documentWeightAdjustments: { local: 1 } };
    const remote = { entries: [entry('x', EARLY_Z)], lastCalculatedAt: EARLY_FRACTIONAL, documentWeightAdjustments: { remote: 1 } };
    const { merged } = mergeFeedback(local, remote);
    expect(merged.documentWeightAdjustments).toEqual({ remote: 1 });
  });
});

describe('mergeTaste', () => {
  const section = (responses) => ({ responses, status: 'pending', summary: null });

  it('takes the remote response when its updatedAt is later under a different offset', () => {
    const local = { sections: { s: section([{ questionId: 'q1', updatedAt: LOCAL_Z, answer: 'local' }]) } };
    const remote = { sections: { s: section([{ questionId: 'q1', updatedAt: REMOTE_OFFSET, answer: 'remote' }]) } };
    const { merged, changed } = mergeTaste(local, remote);
    expect(changed).toBe(true);
    expect(merged.sections.s.responses[0].answer).toBe('remote');
  });

  it('takes the remote response on a fractional-second newer answeredAt', () => {
    const local = { sections: { s: section([{ questionId: 'q1', answeredAt: EARLY_Z, answer: 'local' }]) } };
    const remote = { sections: { s: section([{ questionId: 'q1', answeredAt: EARLY_FRACTIONAL, answer: 'remote' }]) } };
    const { merged } = mergeTaste(local, remote);
    expect(merged.sections.s.responses[0].answer).toBe('remote');
  });

  it('takes the remote file-level profileSummary and updatedAt when later under a different offset', () => {
    const local = { updatedAt: LOCAL_Z, profileSummary: 'local', sections: {} };
    const remote = { updatedAt: REMOTE_OFFSET, profileSummary: 'remote', sections: {} };
    const { merged, changed } = mergeTaste(local, remote);
    expect(changed).toBe(true);
    expect(merged.profileSummary).toBe('remote');
    expect(merged.updatedAt).toBe(REMOTE_OFFSET);
  });

  it('takes the remote file-level updatedAt on a fractional-second newer stamp', () => {
    const local = { updatedAt: EARLY_Z, profileSummary: 'local', sections: {} };
    const remote = { updatedAt: EARLY_FRACTIONAL, profileSummary: 'remote', sections: {} };
    const { merged } = mergeTaste(local, remote);
    expect(merged.profileSummary).toBe('remote');
  });

  it('takes the remote lastSessionAt when later under a different offset', () => {
    const local = { updatedAt: EARLY_Z, lastSessionAt: LOCAL_Z, sections: {} };
    const remote = { updatedAt: EARLY_FRACTIONAL, lastSessionAt: REMOTE_OFFSET, sections: {} };
    const { merged } = mergeTaste(local, remote);
    expect(merged.lastSessionAt).toBe(REMOTE_OFFSET);
  });

  it('takes the remote lastSessionAt on a fractional-second newer stamp', () => {
    const local = { updatedAt: EARLY_Z, lastSessionAt: EARLY_Z, sections: {} };
    const remote = { updatedAt: EARLY_FRACTIONAL, lastSessionAt: EARLY_FRACTIONAL, sections: {} };
    const { merged } = mergeTaste(local, remote);
    expect(merged.lastSessionAt).toBe(EARLY_FRACTIONAL);
  });
});

describe('mergeMeta enrichment (mergeEnrichment remoteNewer on lastSession)', () => {
  it('treats a later-instant remote lastSession as newer under a different offset', () => {
    const local = { enrichment: { lastSession: LOCAL_Z, scaleQuestionsAnswered: { q: 5 } } };
    const remote = { enrichment: { lastSession: REMOTE_OFFSET, scaleQuestionsAnswered: { q: 3 } } };
    const { merged } = mergeMeta(local, remote);
    expect(merged.enrichment.lastSession).toBe(REMOTE_OFFSET);
    expect(merged.enrichment.scaleQuestionsAnswered.q).toBe(3);
  });

  it('treats a fractional-second remote lastSession as newer', () => {
    const local = { enrichment: { lastSession: EARLY_Z } };
    const remote = { enrichment: { lastSession: EARLY_FRACTIONAL } };
    const { merged } = mergeMeta(local, remote);
    expect(merged.enrichment.lastSession).toBe(EARLY_FRACTIONAL);
  });
});

describe('mergeMeta test histories (sortRunsNewestFirst)', () => {
  it('orders runs newest-first by instant across offsets', () => {
    const local = { testHistory: [{ runId: 'a', timestamp: LOCAL_Z }] };
    const remote = { testHistory: [{ runId: 'b', timestamp: REMOTE_OFFSET }] };
    const { merged } = mergeMeta(local, remote);
    expect(merged.testHistory.map((r) => r.runId)).toEqual(['b', 'a']);
  });

  it('orders runs newest-first across fractional-second stamps', () => {
    const local = { testHistory: [{ runId: 'a', timestamp: EARLY_Z }] };
    const remote = { testHistory: [{ runId: 'b', timestamp: EARLY_FRACTIONAL }] };
    const { merged } = mergeMeta(local, remote);
    expect(merged.testHistory.map((r) => r.runId)).toEqual(['b', 'a']);
  });

  it('sorts runs with no usable timestamp last', () => {
    const local = { testHistory: [{ runId: 'none' }] };
    const remote = { testHistory: [{ runId: 'dated', timestamp: EARLY_Z }] };
    const { merged } = mergeMeta(local, remote);
    expect(merged.testHistory.map((r) => r.runId)).toEqual(['dated', 'none']);
  });
});

describe('mergeConfidence lastCalculated', () => {
  it('takes the remote gaps and stamp when later under a different offset', () => {
    const local = { dimensions: { a: 0.5 }, lastCalculated: LOCAL_Z, gaps: ['local'] };
    const remote = { dimensions: { a: 0.5 }, lastCalculated: REMOTE_OFFSET, gaps: ['remote'] };
    const { merged } = mergeConfidence(local, remote);
    expect(merged.lastCalculated).toBe(REMOTE_OFFSET);
    expect(merged.gaps).toEqual(['remote']);
  });

  it('takes the remote stamp on a fractional-second newer lastCalculated', () => {
    const local = { dimensions: { a: 0.5 }, lastCalculated: EARLY_Z, gaps: ['local'] };
    const remote = { dimensions: { a: 0.5 }, lastCalculated: EARLY_FRACTIONAL, gaps: ['remote'] };
    const { merged } = mergeConfidence(local, remote);
    expect(merged.lastCalculated).toBe(EARLY_FRACTIONAL);
  });
});
