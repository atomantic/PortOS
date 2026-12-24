import { describe, it, expect } from 'vitest';
import {
  mergeObjectLWW,
  unionByKey,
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

describe('mergeMeta saved enrichment lists (#26798)', () => {
  const day = (n) => `2026-01-0${n}T00:00:00.000Z`;
  const titles = (...names) => names.map((title) => ({ title }));
  // `lists` is { category: [items, savedAt] }; no `savedAt` is a list from an older version.
  const twin = (lastSession, lists) => ({
    enrichment: {
      completedCategories: [], lastSession,
      questionsAnswered: Object.fromEntries(Object.entries(lists).map(([key, [items]]) => [key, items.length])),
      listItems: Object.fromEntries(Object.entries(lists).map(([key, [items]]) => [key, items])),
      ...(Object.values(lists).some(([, savedAt]) => savedAt) && {
        listItemsUpdatedAt: Object.fromEntries(Object.entries(lists).filter(([, [, savedAt]]) => savedAt).map(([key, [, savedAt]]) => [key, savedAt])),
      }),
    },
  });
  const expectMerged = (a, b, lists, counts) => {
    const { merged } = mergeMeta(a, b);
    expect(merged.enrichment.listItems).toEqual(lists);
    expect(merged.enrichment.questionsAnswered).toEqual(counts);
    expect(mergeMeta(b, a).merged).toEqual(merged);
    expect(mergeMeta(merged, a).changed).toBe(false);
    expect(mergeMeta(merged, b).changed).toBe(false);
  };
  const long = titles('One', 'Two', 'Three');
  const short = titles('One');

  it('keeps the list saved last when another answer moved the session of the other machine', () => {
    expectMerged(twin(day(3), { favorite_books: [long, day(3)] }), twin(day(4), { favorite_books: [short, day(1)] }),
      { favorite_books: long }, { favorite_books: 3 });
  });

  it('keeps two different lists changed on two machines', () => {
    expectMerged(
      twin(day(3), { favorite_books: [long, day(3)], favorite_movies: [short, day(1)] }),
      twin(day(4), { favorite_books: [short, day(1)], favorite_movies: [long, day(4)] }),
      { favorite_books: long, favorite_movies: long }, { favorite_books: 3, favorite_movies: 3 },
    );
  });

  it.each([['a stamped', day(1)], ['an older', undefined]])('keeps a shortened list and its count against %s copy', (_name, savedAt) => {
    expectMerged(twin(day(3), { favorite_books: [short, day(3)] }), twin(day(2), { favorite_books: [long, savedAt] }),
      { favorite_books: short }, { favorite_books: 1 });
  });

  it('merges two copies without stamps by session, with the higher count', () => {
    expectMerged(twin(day(3), { favorite_books: [short] }), twin(day(2), { favorite_books: [long] }),
      { favorite_books: short }, { favorite_books: 3 });
  });
});

describe('mergeMeta answers of a deleted Enrich document (#26712)', () => {
  const answered = {
    completedCategories: ['communication', 'values'], lastSession: null,
    questionsAnswered: { values: 4, communication: 3 }, answeredQuestions: { values: [0, 1, 2], communication: [0, 1, 2] },
    redirectedAnswers: { values: { boundaries: 1 } }, scaleQuestionsAnswered: { 'val-1': 4 },
  };
  const doc = { id: 'd', filename: 'VALUES.md', createdAt: '2026-01-01T00:00:00.000Z' };
  const deleted = {
    documents: [], deletedDocuments: [{ filename: 'VALUES.md', deletedAt: '2026-02-01T00:00:00.000Z' }],
    enrichment: {
      completedCategories: ['communication'], lastSession: null, questionsAnswered: { values: 1, communication: 3 },
      answeredQuestions: { communication: [0, 1, 2] }, redirectedAnswers: {}, scaleQuestionsAnswered: { 'val-1': 4 },
    },
  };

  it('does not take them back from a peer, and drops them there', () => {
    const peer = { documents: [doc], enrichment: answered };
    expect(mergeMeta(deleted, peer)).toMatchObject({ changed: false, merged: { enrichment: deleted.enrichment } });
    expect(mergeMeta(peer, deleted).merged.enrichment).toEqual(deleted.enrichment);
  });

  it('keeps them once the document exists again', () => {
    const again = { documents: [{ ...doc, createdAt: '2026-03-01T00:00:00.000Z' }], enrichment: answered };
    expect(mergeMeta(deleted, again).merged.enrichment.questionsAnswered.values).toBe(4);
  });
});

describe('mergeMeta answered enrichment questions (#26299)', () => {
  const twin = (count, answered) => ({
    enrichment: {
      completedCategories: [], lastSession: null, questionsAnswered: { values: count },
      ...(answered ? { answeredQuestions: { values: answered } } : {}),
    },
  });

  it.each([
    ['both lists', twin(1, [2]), twin(1, [0]), [0, 2]],
    ['a list and the higher count of an older twin', twin(1, [2]), twin(2), [0, 1, 2]],
    // An older peer copies this count without the list, so it does not say which question it was.
    ['a list and the same count of an older twin', twin(1, [2]), twin(1), [2]],
  ])('joins %s, in both directions', (_name, a, b, expected) => {
    const merged = mergeMeta(a, b).merged;
    expect(merged.enrichment.answeredQuestions).toEqual({ values: expected });
    expect(mergeMeta(b, a).merged).toEqual(merged);
    expect(mergeMeta(merged, a).changed).toBe(false);
  });

  it('adds no list when neither side has one', () => {
    expect(mergeMeta(twin(1), twin(2)).merged.enrichment).not.toHaveProperty('answeredQuestions');
  });
});

describe('mergeMeta redirected answer counts', () => {
  it('keeps the higher count per dimension', () => {
    const twin = (redirected) => ({ enrichment: { redirectedAnswers: { personality_assessments: redirected } } });
    const { merged } = mergeMeta(twin({ extraversion: 2, neuroticism: 1 }), twin({ extraversion: 1, agreeableness: 3 }));
    expect(merged.enrichment.redirectedAnswers.personality_assessments)
      .toEqual({ extraversion: 2, neuroticism: 1, agreeableness: 3 });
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

describe('mergeTaste section reset', () => {
  const RESET = '2026-03-01T00:00:00.000Z';
  const answer = (questionId, answeredAt) => ({ questionId, answer: questionId, answeredAt });
  const profile = (section) => ({ sections: { s: section } });
  const reset = () => profile({ status: 'pending', responses: [], summary: null, resetAt: RESET });
  const stale = () => profile({
    status: 'completed', summary: 'old', skippedFollowUpIds: ['s-fu-a'],
    responses: [answer('old', '2026-02-01T00:00:00.000Z')],
  });

  it('leaves the section empty in both directions', () => {
    for (const [local, remote] of [[reset(), stale()], [stale(), reset()]]) {
      const { merged } = mergeTaste(local, remote);
      expect(merged.sections.s).toMatchObject({ status: 'pending', responses: [], summary: null, resetAt: RESET });
      expect(merged.sections.s.skippedFollowUpIds ?? []).toEqual([]);
    }
    expect(mergeTaste(reset(), stale()).changed).toBe(false);
  });

  it('keeps an answer given on the other machine after the reset', () => {
    const other = stale();
    other.sections.s.responses.push(answer('new', '2026-04-01T00:00:00.000Z'));
    for (const [local, remote] of [[reset(), other], [other, reset()]]) {
      const { merged, changed } = mergeTaste(local, remote);
      expect(changed).toBe(true);
      expect(merged.sections.s.responses.map((r) => r.questionId)).toEqual(['new']);
      expect(merged.sections.s).toMatchObject({ status: 'in_progress', summary: null, resetAt: RESET });
    }
  });
});

describe('mergeTaste summary time', () => {
  const profile = (section) => ({ updatedAt: '2026-01-01', sections: { s: { status: 'completed', responses: [], ...section } } });

  it('takes the time with a summary filled from the peer, and none from another summary', () => {
    const theirs = profile({ summary: 'theirs', summaryAt: '2026-01-02' });
    expect(mergeTaste(profile({ summary: null }), theirs).merged.sections.s).toMatchObject({ summary: 'theirs', summaryAt: '2026-01-02' });
    expect(mergeTaste(profile({ summary: 'ours' }), theirs).changed).toBe(false);
    expect(mergeTaste(profile({ summary: 'theirs' }), theirs).merged.sections.s.summaryAt).toBe('2026-01-02');
  });

  // Machine B kept its old text and went on asking for a new one (#26708).
  it('takes the newer of two summaries with its time, in both directions', () => {
    const answer = { questionId: 'q', answer: 'new', answeredAt: '2026-02-01' };
    const old = profile({ summary: 'old', summaryAt: '2026-01-02', responses: [answer] });
    const fresh = profile({ summary: 'fresh', summaryAt: '2026-02-02', responses: [answer] });

    expect(mergeTaste(old, fresh).merged.sections.s).toMatchObject({ summary: 'fresh', summaryAt: '2026-02-02' });
    expect(mergeTaste(fresh, old).changed).toBe(false);
    expect(mergeTaste(mergeTaste(old, fresh).merged, fresh).changed).toBe(false);
  });

  it('keeps the local summary when only one has a time', () => {
    const timed = profile({ summary: 'timed', summaryAt: '2026-02-02' });
    expect(mergeTaste(timed, profile({ summary: 'untimed' })).changed).toBe(false);
    expect(mergeTaste(profile({ summary: 'untimed' }), timed).changed).toBe(false);
  });
});
