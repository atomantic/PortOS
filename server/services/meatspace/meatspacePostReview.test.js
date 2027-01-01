import { describe, it, expect, vi, beforeEach } from 'vitest';

// Mock file I/O so the store tests stay pure — one in-memory schedule the mock
// reads/writes, so applySession* → getDueReviews round-trips without touching disk.
let store = { skills: {} };
vi.mock('../../lib/fileUtils.js', () => ({
  atomicWrite: vi.fn((path, data) => { store = data; return Promise.resolve(); }),
  PATHS: { meatspace: '/tmp/test-meatspace' },
  ensureDir: vi.fn().mockResolvedValue(undefined),
  readJSONFile: vi.fn(() => Promise.resolve(structuredClone(store))),
}));

import {
  REVIEW_INTERVALS_DAYS,
  PERMANENT_MASTERY_PASSES,
  REFRESH_INTERVAL_DAYS,
  defaultReviewEntry,
  isReviewDue,
  reviewState,
  applyReviewResult,
  applyPractice,
  retentionForEntry,
  applySessionToReviewSchedule,
  getReviewSchedule,
  getDueReviews,
  getRetentionReport,
  removeMemoryReviewEntries,
} from './meatspacePostReview.js';

const DAY = 86400000;
const skill = (over = {}) => ({ skillId: 'multiplication:L0', kind: 'multiplication', label: 'Multiplication 1×1-digit', drillType: 'multiplication', level: 0, factors: [1, 1], ...over });

beforeEach(() => {
  store = { skills: {} };
  vi.clearAllMocks();
});

describe('defaultReviewEntry', () => {
  it('schedules the first review one (7-day) interval out and starts fresh', () => {
    const now = new Date('2026-07-01T00:00:00.000Z');
    const entry = defaultReviewEntry(skill(), now);
    expect(entry.status).toBe('fresh');
    expect(entry.reviewStage).toBe(0);
    expect(entry.masteredAt).toBe(now.toISOString());
    expect(Date.parse(entry.nextReviewAt) - now.getTime()).toBe(REVIEW_INTERVALS_DAYS[0] * DAY);
    expect(entry.reviewsTaken).toBe(0);
    expect(entry.verificationPasses).toBe(0);
  });
});

describe('isReviewDue / reviewState', () => {
  const now = new Date('2026-07-10T00:00:00.000Z');
  it('fresh before nextReviewAt, due after', () => {
    const fresh = { nextReviewAt: new Date(now.getTime() + DAY).toISOString(), status: 'fresh' };
    const overdue = { nextReviewAt: new Date(now.getTime() - DAY).toISOString(), status: 'fresh' };
    expect(isReviewDue(fresh, now)).toBe(false);
    expect(reviewState(fresh, now)).toBe('fresh');
    expect(isReviewDue(overdue, now)).toBe(true);
    expect(reviewState(overdue, now)).toBe('due');
  });
  it('needs-refresh state wins over fresh/due classification', () => {
    const entry = { nextReviewAt: new Date(now.getTime() + DAY).toISOString(), status: 'needs-refresh' };
    expect(reviewState(entry, now)).toBe('needs-refresh');
  });
  it('treats a missing/invalid nextReviewAt as due', () => {
    expect(isReviewDue({}, now)).toBe(true);
  });
  it('never resurfaces permanent mastery', () => {
    const entry = { nextReviewAt: null, status: 'permanent' };
    expect(isReviewDue(entry, now)).toBe(false);
    expect(reviewState(entry, now)).toBe('permanent');
  });
});

describe('applyReviewResult — expanding intervals', () => {
  const now = new Date('2026-07-15T00:00:00.000Z');
  it('a passed review advances the stage and pushes the next review FURTHER out', () => {
    const entry = defaultReviewEntry(skill(), new Date('2026-07-01T00:00:00.000Z'));
    const after = applyReviewResult(entry, true, now);
    expect(after.status).toBe('fresh');
    expect(after.reviewStage).toBe(1);
    expect(Date.parse(after.nextReviewAt) - now.getTime()).toBe(REVIEW_INTERVALS_DAYS[1] * DAY);
    expect(after.reviewsPassed).toBe(1);
    expect(after.reviewsTaken).toBe(1);
  });
  it('three successful reviews make mastery permanent', () => {
    let entry = defaultReviewEntry(skill(), now);
    entry = applyReviewResult(entry, true, now); // stage 1
    entry = applyReviewResult(entry, true, now); // stage 2
    entry = applyReviewResult(entry, true, now); // permanent
    expect(entry.reviewsPassed).toBe(PERMANENT_MASTERY_PASSES);
    expect(entry.verificationPasses).toBe(PERMANENT_MASTERY_PASSES);
    expect(entry.reviewStage).toBe(REVIEW_INTERVALS_DAYS.length - 1);
    expect(entry.status).toBe('permanent');
    expect(entry.nextReviewAt).toBeNull();
    expect(entry.permanentAt).toBe(now.toISOString());
  });
  it('a failed review flips to needs-refresh and schedules a SOONER re-review, resetting the stage', () => {
    let entry = defaultReviewEntry(skill(), now);
    entry = applyReviewResult(entry, true, now); // stage 1
    const failed = applyReviewResult(entry, false, now);
    expect(failed.status).toBe('needs-refresh');
    expect(failed.reviewStage).toBe(0);
    expect(Date.parse(failed.nextReviewAt) - now.getTime()).toBe(REFRESH_INTERVAL_DAYS * DAY);
    expect(REFRESH_INTERVAL_DAYS).toBeLessThan(REVIEW_INTERVALS_DAYS[0]);
    expect(failed.reviewsPassed).toBe(1); // the earlier pass still counted
    expect(failed.reviewsTaken).toBe(2);
    expect(failed.verificationPasses).toBe(0);
  });
  it('never carries a floorLevel field — demotion is out of scope for the scheduler', () => {
    const entry = defaultReviewEntry(skill(), now);
    const failed = applyReviewResult(entry, false, now);
    expect(failed).not.toHaveProperty('floorLevel');
  });
  it('treats permanent mastery as terminal even when a stale review result arrives', () => {
    const permanent = { ...defaultReviewEntry(skill(), now), status: 'permanent', nextReviewAt: null };
    expect(applyReviewResult(permanent, true, now)).toBe(permanent);
    expect(applyReviewResult(permanent, false, now)).toBe(permanent);
  });
  it('records refresh metadata and refresh interval on recovery attempts after a failure', () => {
    let entry = defaultReviewEntry(skill(), now);
    entry = applyReviewResult(entry, false, new Date(now.getTime() + 7 * DAY));
    expect(entry.reviewHistory.at(-1)).toMatchObject({ passed: false, stage: 0, intervalDays: 7 });

    const failedRetry = applyReviewResult(entry, false, new Date(now.getTime() + 10 * DAY));
    expect(failedRetry.reviewHistory.at(-1)).toEqual({
      date: new Date(now.getTime() + 10 * DAY).toISOString(),
      passed: false,
      refresh: true,
      intervalDays: REFRESH_INTERVAL_DAYS,
    });
    expect(failedRetry.reviewHistory.at(-1)).not.toHaveProperty('stage');

    const passedRetryAt = new Date(now.getTime() + 13 * DAY);
    const passedRetry = applyReviewResult(failedRetry, true, passedRetryAt);
    expect(passedRetry.status).toBe('fresh');
    expect(passedRetry.reviewStage).toBe(0);
    expect(passedRetry.verificationPasses).toBe(0);
    expect(Date.parse(passedRetry.nextReviewAt) - passedRetryAt.getTime()).toBe(REVIEW_INTERVALS_DAYS[0] * DAY);
    expect(passedRetry.reviewHistory.at(-1)).toEqual({
      date: passedRetryAt.toISOString(),
      passed: true,
      refresh: true,
      intervalDays: REFRESH_INTERVAL_DAYS,
    });
    expect(passedRetry.reviewHistory.at(-1)).not.toHaveProperty('stage');

    // Recovery requires all three full-horizon passes (7d -> 30d -> 90d) before permanent mastery.
    const pass7d = applyReviewResult(passedRetry, true, new Date(passedRetryAt.getTime() + 7 * DAY));
    expect(pass7d.status).toBe('fresh');
    expect(pass7d.reviewStage).toBe(1);
    expect(pass7d.verificationPasses).toBe(1);
    const pass30d = applyReviewResult(pass7d, true, new Date(passedRetryAt.getTime() + 37 * DAY));
    expect(pass30d.status).toBe('fresh');
    expect(pass30d.reviewStage).toBe(2);
    expect(pass30d.verificationPasses).toBe(2);
    const pass90d = applyReviewResult(pass30d, true, new Date(passedRetryAt.getTime() + 127 * DAY));
    expect(pass90d.status).toBe('permanent');
    expect(pass90d.verificationPasses).toBe(PERMANENT_MASTERY_PASSES);
  });
});

describe('applyPractice — gated normal practice', () => {
  it('updates lastPracticedAt before nextReviewAt without pushing nextReviewAt forward (pass or fail)', () => {
    const masteredAt = new Date('2026-07-01T00:00:00.000Z');
    const entry = defaultReviewEntry(skill(), masteredAt);
    const beforeDue = new Date('2026-07-05T00:00:00.000Z');

    const afterPass = applyPractice(entry, beforeDue, { passed: true });
    expect(afterPass.status).toBe('fresh');
    expect(afterPass.nextReviewAt).toBe(entry.nextReviewAt);
    expect(afterPass.reviewStage).toBe(0);
    expect(afterPass.verificationPasses).toBe(0);
    expect(afterPass.reviewsTaken).toBe(0);
    expect(afterPass.lastPracticedAt).toBe(beforeDue.toISOString());

    const afterFail = applyPractice(entry, beforeDue, { passed: false });
    expect(afterFail.status).toBe('fresh');
    expect(afterFail.nextReviewAt).toBe(entry.nextReviewAt);
    expect(afterFail.reviewStage).toBe(0);
    expect(afterFail.verificationPasses).toBe(0);
    expect(afterFail.reviewsTaken).toBe(0);
    expect(afterFail.lastPracticedAt).toBe(beforeDue.toISOString());
  });

  it('settles a due review on passing normal practice, advancing stage and verificationPasses to permanent', () => {
    const masteredAt = new Date('2026-07-01T00:00:00.000Z');
    let entry = defaultReviewEntry(skill(), masteredAt);

    const day7 = new Date('2026-07-08T00:00:00.000Z');
    entry = applyPractice(entry, day7, { passed: true });
    expect(entry.status).toBe('fresh');
    expect(entry.reviewStage).toBe(1);
    expect(entry.verificationPasses).toBe(1);
    expect(entry.reviewsTaken).toBe(1);
    expect(entry.reviewsPassed).toBe(1);
    expect(Date.parse(entry.nextReviewAt) - day7.getTime()).toBe(REVIEW_INTERVALS_DAYS[1] * DAY);

    const day37 = new Date(day7.getTime() + REVIEW_INTERVALS_DAYS[1] * DAY);
    entry = applyPractice(entry, day37, { passed: true });
    expect(entry.status).toBe('fresh');
    expect(entry.reviewStage).toBe(2);
    expect(entry.verificationPasses).toBe(2);
    expect(Date.parse(entry.nextReviewAt) - day37.getTime()).toBe(REVIEW_INTERVALS_DAYS[2] * DAY);

    const day127 = new Date(day37.getTime() + REVIEW_INTERVALS_DAYS[2] * DAY);
    entry = applyPractice(entry, day127, { passed: true });
    expect(entry.status).toBe('permanent');
    expect(entry.verificationPasses).toBe(PERMANENT_MASTERY_PASSES);
    expect(entry.nextReviewAt).toBeNull();
    expect(entry.permanentAt).toBe(day127.toISOString());
  });

  it('marks a due skill needs-refresh with a 3-day retry when normal practice fails', () => {
    const masteredAt = new Date('2026-07-01T00:00:00.000Z');
    const dueAt = new Date('2026-07-08T00:00:00.000Z');
    const entry = defaultReviewEntry(skill(), masteredAt);

    const failed = applyPractice(entry, dueAt, { passed: false });
    expect(failed.status).toBe('needs-refresh');
    expect(failed.reviewStage).toBe(0);
    expect(failed.verificationPasses).toBe(0);
    expect(failed.reviewsTaken).toBe(1);
    expect(failed.reviewsPassed).toBe(0);
    expect(Date.parse(failed.nextReviewAt) - dueAt.getTime()).toBe(REFRESH_INTERVAL_DAYS * DAY);
    expect(failed).not.toHaveProperty('floorLevel');
  });

  it('preserves needs-refresh before retry due date and settles it once due', () => {
    const retryAt = '2026-07-13T00:00:00.000Z';
    const awaitingRefresh = {
      ...defaultReviewEntry(skill(), new Date('2026-07-01T00:00:00.000Z')),
      status: 'needs-refresh',
      reviewStage: 0,
      nextReviewAt: retryAt,
    };
    const beforeDue = applyPractice(awaitingRefresh, new Date('2026-07-11T00:00:00.000Z'), { passed: true });
    expect(beforeDue.status).toBe('needs-refresh');
    expect(beforeDue.nextReviewAt).toBe(retryAt);
    expect(beforeDue.lastPracticedAt).toBe('2026-07-11T00:00:00.000Z');

    const afterDuePass = applyPractice(awaitingRefresh, new Date('2026-07-13T00:00:00.000Z'), { passed: true });
    expect(afterDuePass.status).toBe('fresh');
    expect(afterDuePass.reviewStage).toBe(0);
    expect(afterDuePass.verificationPasses).toBe(0);
    expect(Date.parse(afterDuePass.nextReviewAt) - Date.parse('2026-07-13T00:00:00.000Z')).toBe(REVIEW_INTERVALS_DAYS[0] * DAY);

    const afterDueFail = applyPractice(awaitingRefresh, new Date('2026-07-13T00:00:00.000Z'), { passed: false });
    expect(afterDueFail.status).toBe('needs-refresh');
    expect(Date.parse(afterDueFail.nextReviewAt) - Date.parse('2026-07-13T00:00:00.000Z')).toBe(REFRESH_INTERVAL_DAYS * DAY);
  });

  it('does not push nextReviewAt forward when called without a pass/fail outcome', () => {
    const now = new Date('2026-08-01T00:00:00.000Z');
    const overdue = { ...defaultReviewEntry(skill(), new Date('2026-07-01T00:00:00.000Z')), nextReviewAt: '2026-07-08T00:00:00.000Z' };
    const after = applyPractice(overdue, now);
    expect(after.nextReviewAt).toBe('2026-07-08T00:00:00.000Z');
    expect(after.lastPracticedAt).toBe(now.toISOString());
  });

  it('keeps permanent mastery immutable on normal practice', () => {
    const permanent = { ...defaultReviewEntry(skill()), status: 'permanent', nextReviewAt: null };
    expect(applyPractice(permanent, new Date('2026-08-01T00:00:00.000Z'), { passed: true })).toBe(permanent);
    expect(applyPractice(permanent, new Date('2026-08-01T00:00:00.000Z'), { passed: false })).toBe(permanent);
  });
});

describe('retentionForEntry — 90-day retention %', () => {
  const now = new Date('2026-07-15T00:00:00.000Z');
  it('is passed/taken over the window, null when no in-window reviews', () => {
    expect(retentionForEntry({ reviewHistory: [] }, now).retentionPct).toBeNull();
    const entry = { reviewHistory: [
      { date: new Date(now.getTime() - 10 * DAY).toISOString(), passed: true },
      { date: new Date(now.getTime() - 20 * DAY).toISOString(), passed: false },
      { date: new Date(now.getTime() - 5 * DAY).toISOString(), passed: true },
    ] };
    expect(retentionForEntry(entry, now)).toMatchObject({ reviewsTaken: 3, reviewsPassed: 2, retentionPct: 67 });
  });
  it('excludes reviews older than the window', () => {
    const entry = { reviewHistory: [
      { date: new Date(now.getTime() - 200 * DAY).toISOString(), passed: false },
      { date: new Date(now.getTime() - 1 * DAY).toISOString(), passed: true },
    ] };
    expect(retentionForEntry(entry, now)).toMatchObject({ reviewsTaken: 1, reviewsPassed: 1, retentionPct: 100 });
  });
  it('supports scheduledOnly option to exclude 3-day refresh retries and ambiguous legacy records', () => {
    const entry = {
      reviewHistory: [
        { date: new Date(now.getTime() - 20 * DAY).toISOString(), passed: true, stage: 0, intervalDays: 7 },
        { date: new Date(now.getTime() - 10 * DAY).toISOString(), passed: false, stage: 0, intervalDays: 7 },
        { date: new Date(now.getTime() - 7 * DAY).toISOString(), passed: true, refresh: true, intervalDays: REFRESH_INTERVAL_DAYS },
      ],
    };
    expect(retentionForEntry(entry, now)).toMatchObject({ reviewsTaken: 3, reviewsPassed: 2, retentionPct: 67 });
    expect(retentionForEntry(entry, now, undefined, { scheduledOnly: true })).toEqual({
      reviewsTaken: 2,
      reviewsPassed: 1,
      retentionPct: 50,
    });
  });
});

describe('applySessionToReviewSchedule — session sync', () => {
  it('preserves overlapping mastery additions and reviews', async () => {
    const now = new Date('2026-07-01T00:00:00.000Z');
    const first = skill();
    const second = skill({ skillId: 'multiplication:L1' });
    await applySessionToReviewSchedule({ masteredSkills: [first], now });

    const reviewResults = [{ skillId: first.skillId, passed: true }];
    await Promise.all([
      applySessionToReviewSchedule({ masteredSkills: [second], reviewResults, now }),
      applySessionToReviewSchedule({ reviewResults, now }),
    ]);

    expect(await getReviewSchedule()).toEqual(expect.arrayContaining([
      expect.objectContaining({ skillId: first.skillId, reviewsTaken: 2 }),
      expect.objectContaining({ skillId: second.skillId, reviewsTaken: 0 }),
    ]));
  });

  it('upserts newly-mastered skills (fresh installs: nothing tracked until first mastery)', async () => {
    expect(await getDueReviews(new Date())).toEqual([]); // fresh install → nothing
    const res = await applySessionToReviewSchedule({ masteredSkills: [skill()], now: new Date('2026-07-01T00:00:00.000Z') });
    expect(res.added).toBe(1);
    expect(Object.keys(store.skills)).toEqual(['multiplication:L0']);
    // Not due yet (7d out) → still nothing surfaces.
    expect(await getDueReviews(new Date('2026-07-02T00:00:00.000Z'))).toEqual([]);
  });

  it('does not reset an existing entry\'s schedule on re-mastery, only refreshes metadata', async () => {
    await applySessionToReviewSchedule({ masteredSkills: [skill()], now: new Date('2026-07-01T00:00:00.000Z') });
    const firstNext = store.skills['multiplication:L0'].nextReviewAt;
    await applySessionToReviewSchedule({ masteredSkills: [skill({ label: 'Renamed' })], now: new Date('2026-07-05T00:00:00.000Z') });
    expect(store.skills['multiplication:L0'].nextReviewAt).toBe(firstNext); // schedule preserved
    expect(store.skills['multiplication:L0'].label).toBe('Renamed');       // metadata refreshed
  });

  it('records a failed review as needs-refresh and honors the shorter refresh delay before re-serving', async () => {
    await applySessionToReviewSchedule({ masteredSkills: [skill()], now: new Date('2026-07-01T00:00:00.000Z') });
    const res = await applySessionToReviewSchedule({ reviewResults: [{ skillId: 'multiplication:L0', passed: false }], now: new Date('2026-07-10T00:00:00.000Z') });
    expect(res.reviewed).toBe(1);
    expect(store.skills['multiplication:L0'].status).toBe('needs-refresh');
    // Rescheduled REFRESH_INTERVAL_DAYS out — NOT served again immediately even
    // though it's needs-refresh (the refresh delay must be honored).
    expect(await getDueReviews(new Date('2026-07-10T12:00:00.000Z'))).toEqual([]);
    // ...but it IS served once the (shorter) refresh interval elapses.
    const later = new Date(Date.parse('2026-07-10T00:00:00.000Z') + (REFRESH_INTERVAL_DAYS + 1) * DAY);
    expect((await getDueReviews(later)).map(d => d.skillId)).toEqual(['multiplication:L0']);
  });

  it('settles an overdue review when a passing normal practice drill occurs on or after nextReviewAt', async () => {
    // Mastered long ago and now overdue.
    await applySessionToReviewSchedule({ masteredSkills: [skill()], now: new Date('2026-01-01T00:00:00.000Z') });
    expect((await getDueReviews(new Date('2026-07-01T00:00:00.000Z'))).length).toBe(1);
    const res = await applySessionToReviewSchedule({
      masteredSkills: [skill()],
      practicedSkillIds: ['multiplication:L0'],
      practiceResults: [{ skillId: 'multiplication:L0', passed: true }],
      now: new Date('2026-07-01T00:00:00.000Z'),
    });
    expect(res.reviewed).toBe(1);
    expect(store.skills['multiplication:L0'].reviewStage).toBe(1);
    expect(store.skills['multiplication:L0'].verificationPasses).toBe(1);
    expect((await getDueReviews(new Date('2026-07-01T00:00:00.000Z'))).length).toBe(0);
  });

  it('flags needs-refresh with a 3-day retry when a normal practice drill fails on a due skill', async () => {
    await applySessionToReviewSchedule({ masteredSkills: [skill()], now: new Date('2026-07-01T00:00:00.000Z') });
    const dueAt = new Date('2026-07-08T00:00:00.000Z');
    const res = await applySessionToReviewSchedule({
      masteredSkills: [skill()],
      practicedSkillIds: ['multiplication:L0'],
      practiceResults: [{ skillId: 'multiplication:L0', passed: false }],
      now: dueAt,
    });
    expect(res.reviewed).toBe(1);
    expect(store.skills['multiplication:L0'].status).toBe('needs-refresh');
    expect(store.skills['multiplication:L0'].reviewStage).toBe(0);
    expect(store.skills['multiplication:L0'].verificationPasses).toBe(0);
    expect(Date.parse(store.skills['multiplication:L0'].nextReviewAt) - dueAt.getTime()).toBe(REFRESH_INTERVAL_DAYS * DAY);
  });

  it('lets formal review results take precedence without double-counting when normal practice covers the same skill', async () => {
    await applySessionToReviewSchedule({ masteredSkills: [skill()], now: new Date('2026-07-01T00:00:00.000Z') });
    const dueAt = new Date('2026-07-08T00:00:00.000Z');
    const res = await applySessionToReviewSchedule({
      masteredSkills: [skill()],
      reviewResults: [{ skillId: 'multiplication:L0', passed: true }],
      practicedSkillIds: ['multiplication:L0'],
      practiceResults: [{ skillId: 'multiplication:L0', passed: false }],
      now: dueAt,
    });
    expect(res.reviewed).toBe(1);
    expect(res.refreshed).toBe(0);
    expect(store.skills['multiplication:L0'].status).toBe('fresh');
    expect(store.skills['multiplication:L0'].reviewsTaken).toBe(1);
    expect(store.skills['multiplication:L0'].reviewsPassed).toBe(1);
    expect(store.skills['multiplication:L0'].reviewStage).toBe(1);
  });

  it('keeps a failed skill in needs-refresh before retry due date and settles it when normal practice passes once due', async () => {
    await applySessionToReviewSchedule({ masteredSkills: [skill()], now: new Date('2026-07-01T00:00:00.000Z') });
    await applySessionToReviewSchedule({
      reviewResults: [{ skillId: 'multiplication:L0', passed: false }],
      now: new Date('2026-07-10T00:00:00.000Z'),
    });
    const retryAt = store.skills['multiplication:L0'].nextReviewAt;

    // Normal practice before retryAt updates lastPracticedAt without clearing needs-refresh or delaying retryAt.
    await applySessionToReviewSchedule({
      masteredSkills: [skill()],
      practicedSkillIds: ['multiplication:L0'],
      practiceResults: [{ skillId: 'multiplication:L0', passed: true }],
      now: new Date('2026-07-11T00:00:00.000Z'),
    });
    expect(store.skills['multiplication:L0'].status).toBe('needs-refresh');
    expect(store.skills['multiplication:L0'].nextReviewAt).toBe(retryAt);
    expect(store.skills['multiplication:L0'].lastPracticedAt).toBe('2026-07-11T00:00:00.000Z');

    // Still due once the refresh interval elapses.
    const dueAt = new Date(Date.parse('2026-07-10T00:00:00.000Z') + (REFRESH_INTERVAL_DAYS + 1) * DAY);
    expect((await getDueReviews(dueAt)).map(d => d.skillId)).toEqual(['multiplication:L0']);

    // Passing normal practice once due clears needs-refresh through the review state machine.
    await applySessionToReviewSchedule({
      masteredSkills: [skill()],
      practicedSkillIds: ['multiplication:L0'],
      practiceResults: [{ skillId: 'multiplication:L0', passed: true }],
      now: dueAt,
    });
    expect(store.skills['multiplication:L0'].status).toBe('fresh');
    expect(store.skills['multiplication:L0'].reviewStage).toBe(0);
    expect(store.skills['multiplication:L0'].verificationPasses).toBe(0);
  });

  it('persists config.difficulty for new and updated Applied Numeracy entries without changing storage fields', async () => {
    const masteredAt = new Date('2026-07-01T00:00:00.000Z');
    const numeracyD2 = {
      skillId: 'applied-numeracy:D2',
      kind: 'applied-numeracy',
      label: 'Applied Numeracy level 2',
      drillType: 'applied-numeracy',
      module: 'mental-math',
      config: { difficulty: 2 },
    };
    const numeracyD3 = {
      skillId: 'applied-numeracy:D3',
      kind: 'applied-numeracy',
      label: 'Applied Numeracy level 3',
      drillType: 'applied-numeracy',
      module: 'mental-math',
      config: { difficulty: 3 },
    };

    // Simulate an existing legacy persisted D2 entry lacking config.
    store.skills['applied-numeracy:D2'] = {
      ...defaultReviewEntry({ ...numeracyD2, config: null }, masteredAt),
    };
    expect(store.skills['applied-numeracy:D2'].config).toBeNull();

    // Upserting D2 (updated) and D3 (new) persists config.difficulty on both without adding a top-level difficulty field.
    const updateAt = new Date('2026-07-03T00:00:00.000Z');
    await applySessionToReviewSchedule({
      masteredSkills: [numeracyD2, numeracyD3],
      now: updateAt,
    });

    expect(store.skills['applied-numeracy:D2'].config).toEqual({ difficulty: 2 });
    expect(store.skills['applied-numeracy:D2']).not.toHaveProperty('difficulty');
    expect(store.skills['applied-numeracy:D2'].masteredAt).toBe(masteredAt.toISOString());

    expect(store.skills['applied-numeracy:D3'].config).toEqual({ difficulty: 3 });
    expect(store.skills['applied-numeracy:D3']).not.toHaveProperty('difficulty');
    expect(store.skills['applied-numeracy:D3'].masteredAt).toBe(updateAt.toISOString());
  });

  it('progresses an actively-practiced peak rung through 7d, 30d, and 90d checks to permanent mastery without postponing pre-due', async () => {
    const peakSkill = skill({ skillId: 'multiplication:L7', label: 'Multiplication 3×3-digit', level: 7, factors: [3, 3] });
    const masteredAt = new Date('2026-07-01T00:00:00.000Z');
    await applySessionToReviewSchedule({ masteredSkills: [peakSkill], now: masteredAt });
    const initialDue = store.skills['multiplication:L7'].nextReviewAt;

    // Normal practice 4 days later (before due) updates lastPracticedAt without postponing nextReviewAt.
    const day4 = new Date('2026-07-05T00:00:00.000Z');
    await applySessionToReviewSchedule({
      masteredSkills: [peakSkill],
      practicedSkillIds: ['multiplication:L7'],
      practiceResults: [{ skillId: 'multiplication:L7', passed: true }],
      now: day4,
    });
    expect(store.skills['multiplication:L7'].nextReviewAt).toBe(initialDue);
    expect(store.skills['multiplication:L7'].lastPracticedAt).toBe(day4.toISOString());
    expect(store.skills['multiplication:L7'].reviewStage).toBe(0);
    expect(store.skills['multiplication:L7'].verificationPasses).toBe(0);

    // Passing normal drill at day 7 settles the 7-day check -> stage 1 (30d).
    const day7 = new Date('2026-07-08T00:00:00.000Z');
    await applySessionToReviewSchedule({
      masteredSkills: [peakSkill],
      practicedSkillIds: ['multiplication:L7'],
      practiceResults: [{ skillId: 'multiplication:L7', passed: true }],
      now: day7,
    });
    expect(store.skills['multiplication:L7'].reviewStage).toBe(1);
    expect(store.skills['multiplication:L7'].verificationPasses).toBe(1);

    // Passing normal drill at day 37 settles the 30-day check -> stage 2 (90d).
    const day37 = new Date(day7.getTime() + REVIEW_INTERVALS_DAYS[1] * DAY);
    await applySessionToReviewSchedule({
      masteredSkills: [peakSkill],
      practicedSkillIds: ['multiplication:L7'],
      practiceResults: [{ skillId: 'multiplication:L7', passed: true }],
      now: day37,
    });
    expect(store.skills['multiplication:L7'].reviewStage).toBe(2);
    expect(store.skills['multiplication:L7'].verificationPasses).toBe(2);
    const reportAt37 = await getRetentionReport(day37);
    expect(reportAt37.stages.map(s => s.reviewsPassed)).toEqual([1, 1, 0]);

    // Passing normal drill at day 127 settles the 90-day check -> permanent.
    const day127 = new Date(day37.getTime() + REVIEW_INTERVALS_DAYS[2] * DAY);
    await applySessionToReviewSchedule({
      masteredSkills: [peakSkill],
      practicedSkillIds: ['multiplication:L7'],
      practiceResults: [{ skillId: 'multiplication:L7', passed: true }],
      now: day127,
    });
    expect(store.skills['multiplication:L7'].status).toBe('permanent');
    expect(store.skills['multiplication:L7'].verificationPasses).toBe(PERMANENT_MASTERY_PASSES);
    expect(store.skills['multiplication:L7'].nextReviewAt).toBeNull();

    // Subsequent normal practice (even failing) leaves permanent skill immutable.
    const permanentSnapshot = structuredClone(store.skills['multiplication:L7']);
    await applySessionToReviewSchedule({
      masteredSkills: [peakSkill],
      practicedSkillIds: ['multiplication:L7'],
      practiceResults: [{ skillId: 'multiplication:L7', passed: false }],
      now: new Date(day127.getTime() + 5 * DAY),
    });
    expect(store.skills['multiplication:L7']).toEqual(permanentSnapshot);

    // Retention report at day 127 records 30d and 90d passes in the 90-day window and permanent state.
    const reportAt127 = await getRetentionReport(day127);
    expect(reportAt127.states.permanent).toBe(1);
    expect(reportAt127.stages.map(s => s.reviewsPassed)).toEqual([0, 1, 1]);
  });
});

describe('getDueReviews — caps + ordering', () => {
  it('returns most-overdue first, capped at the limit', async () => {
    const base = new Date('2026-01-01T00:00:00.000Z');
    await applySessionToReviewSchedule({ masteredSkills: [
      skill({ skillId: 'a' }), skill({ skillId: 'b' }), skill({ skillId: 'c' }),
    ], now: base });
    // Force distinct overdue times.
    store.skills.a.nextReviewAt = '2026-03-01T00:00:00.000Z';
    store.skills.b.nextReviewAt = '2026-02-01T00:00:00.000Z';
    store.skills.c.nextReviewAt = '2026-04-01T00:00:00.000Z';
    const due = await getDueReviews(new Date('2026-07-01T00:00:00.000Z'), 2);
    expect(due.map(d => d.skillId)).toEqual(['b', 'a']); // oldest-due first, capped at 2
  });

  it('ignores legacy memory-chunk schedules now owned by the memory item', async () => {
    await applySessionToReviewSchedule({
      masteredSkills: [skill({ skillId: 'memory:item:chunk', kind: 'memory' })],
      now: new Date('2026-01-01T00:00:00.000Z'),
    });
    expect(await getDueReviews(new Date('2026-07-01T00:00:00.000Z'))).toEqual([]);
  });
});

describe('getRetentionReport', () => {
  it('reports per-skill state + an overall 90-day retention %', async () => {
    const now = new Date('2026-07-15T00:00:00.000Z');
    await applySessionToReviewSchedule({ masteredSkills: [skill()], now: new Date('2026-07-01T00:00:00.000Z') });
    store.skills['multiplication:L0'].reviewHistory = [
      { date: new Date(now.getTime() - 2 * DAY).toISOString(), passed: true },
      { date: new Date(now.getTime() - 3 * DAY).toISOString(), passed: false },
    ];
    const report = await getRetentionReport(now);
    expect(report.trackedCount).toBe(1);
    expect(report.retentionPct).toBe(50);
    // Mastered 2026-07-01 with a 7-day first interval → overdue by 2026-07-15.
    expect(report.skills[0]).toMatchObject({ skillId: 'multiplication:L0', state: 'due' });
  });

  it('is empty with null retention on a fresh install', async () => {
    const report = await getRetentionReport(new Date());
    expect(report).toMatchObject({
      trackedCount: 0,
      dueCount: 0,
      reviewsTaken: 0,
      reviewsPassed: 0,
      retentionPct: null,
      states: { fresh: 0, due: 0, 'needs-refresh': 0, permanent: 0 },
      refresh: { reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
      unattributed: { reviewsTaken: 0, reviewsPassed: 0 },
    });
    expect(report.stages).toEqual([
      { stage: 0, intervalDays: 7, tracked: 0, due: 0, reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
      { stage: 1, intervalDays: 30, tracked: 0, due: 0, reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
      { stage: 2, intervalDays: 90, tracked: 0, due: 0, reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
    ]);
  });

  it('buckets skill states and [7, 30, 90]-day stages across review progression', async () => {
    const now = new Date('2026-07-15T00:00:00.000Z');
    await applySessionToReviewSchedule({
      masteredSkills: [
        skill({ skillId: 's-fresh' }),
        skill({ skillId: 's-due' }),
        skill({ skillId: 's-refresh' }),
        skill({ skillId: 's-perm' }),
      ],
      now: new Date('2026-07-12T00:00:00.000Z'),
    });
    store.skills['s-due'].nextReviewAt = '2026-07-10T00:00:00.000Z';
    store.skills['s-due'].reviewStage = 1;
    store.skills['s-due'].reviewHistory = [{ date: '2026-07-14T00:00:00.000Z', passed: true }];
    store.skills['s-refresh'].status = 'needs-refresh';
    store.skills['s-refresh'].reviewStage = 0;
    store.skills['s-refresh'].reviewHistory = [{ date: '2026-07-14T00:00:00.000Z', passed: false }];
    store.skills['s-perm'].status = 'permanent';
    store.skills['s-perm'].reviewStage = 2;
    store.skills['s-perm'].nextReviewAt = null;

    const report = await getRetentionReport(now);
    expect(report.states).toEqual({ fresh: 1, due: 1, 'needs-refresh': 1, permanent: 1 });
    // `s-due` passed its 7d check (stage 0) and is now due for 30d (stage 1);
    // its prior 7d pass belongs to the 7d bucket, leaving the unobserved 30d bucket null.
    expect(report.stages).toEqual([
      { stage: 0, intervalDays: 7, tracked: 2, due: 0, reviewsTaken: 2, reviewsPassed: 1, retentionPct: 50 },
      { stage: 1, intervalDays: 30, tracked: 1, due: 1, reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
      { stage: 2, intervalDays: 90, tracked: 1, due: 0, reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
    ]);
  });

  it('keeps unobserved longer horizons null for a newly promoted skill at the 90d stage', async () => {
    const masteredAt = new Date('2026-05-01T00:00:00.000Z');
    const day7 = new Date('2026-05-08T00:00:00.000Z');
    const day37 = new Date('2026-06-07T00:00:00.000Z');
    const now = new Date('2026-06-10T00:00:00.000Z');

    // Skill promoted via applyReviewResult (records stage/intervalDays on each review).
    await applySessionToReviewSchedule({
      masteredSkills: [skill({ skillId: 'promoted-recorded' })],
      now: masteredAt,
    });
    await applySessionToReviewSchedule({
      reviewResults: [{ skillId: 'promoted-recorded', passed: true }],
      now: day7,
    });
    await applySessionToReviewSchedule({
      reviewResults: [{ skillId: 'promoted-recorded', passed: true }],
      now: day37,
    });

    // Legacy skill with no stage field on reviewHistory entries, also promoted to 90d.
    store.skills['promoted-legacy'] = {
      ...defaultReviewEntry(skill({ skillId: 'promoted-legacy' }), masteredAt),
      reviewStage: 2,
      nextReviewAt: '2026-09-05T00:00:00.000Z',
      reviewsTaken: 2,
      reviewsPassed: 2,
      verificationPasses: 2,
      reviewHistory: [
        { date: day7.toISOString(), passed: true },
        { date: day37.toISOString(), passed: true },
      ],
    };

    const report = await getRetentionReport(now);
    expect(report.trackedCount).toBe(2);
    expect(report.retentionPct).toBe(100);
    expect(report.stages).toEqual([
      { stage: 0, intervalDays: 7, tracked: 0, due: 0, reviewsTaken: 2, reviewsPassed: 2, retentionPct: 100 },
      { stage: 1, intervalDays: 30, tracked: 0, due: 0, reviewsTaken: 2, reviewsPassed: 2, retentionPct: 100 },
      { stage: 2, intervalDays: 90, tracked: 2, due: 0, reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
    ]);
  });

  it('computes headline retention strictly from scheduled stages and separates 3-day refresh retries', async () => {
    const now = new Date('2026-12-27T00:00:00.000Z');
    await applySessionToReviewSchedule({
      masteredSkills: [
        skill({ skillId: 'skill-a' }),
        skill({ skillId: 'skill-b' }),
        skill({ skillId: 'skill-c' }),
      ],
      now: new Date(now.getTime() - 30 * DAY),
    });
    // 3 scheduled 7d reviews (2 passed, 1 failed) + 2 passed 3-day refresh retries in window.
    store.skills['skill-a'].reviewHistory = [
      { date: new Date(now.getTime() - 20 * DAY).toISOString(), passed: true, stage: 0, intervalDays: 7 },
    ];
    store.skills['skill-b'].reviewHistory = [
      { date: new Date(now.getTime() - 18 * DAY).toISOString(), passed: true, stage: 0, intervalDays: 7 },
      { date: new Date(now.getTime() - 10 * DAY).toISOString(), passed: true, refresh: true, intervalDays: REFRESH_INTERVAL_DAYS },
    ];
    store.skills['skill-c'].reviewHistory = [
      { date: new Date(now.getTime() - 15 * DAY).toISOString(), passed: false, stage: 0, intervalDays: 7 },
      { date: new Date(now.getTime() - 12 * DAY).toISOString(), passed: true, refresh: true, intervalDays: REFRESH_INTERVAL_DAYS },
    ];

    const report = await getRetentionReport(now);
    expect(report.reviewsTaken).toBe(3);
    expect(report.reviewsPassed).toBe(2);
    expect(report.retentionPct).toBe(67);
    expect(report.refresh).toEqual({ reviewsTaken: 2, reviewsPassed: 2, retentionPct: 100 });
    expect(report.unattributed).toEqual({ reviewsTaken: 0, reviewsPassed: 0 });
    expect(report.stages[0]).toMatchObject({ intervalDays: 7, reviewsTaken: 3, reviewsPassed: 2, retentionPct: 67 });
    // Per-skill retention matches scheduled-only semantics (skill-c failed its 7d check; refresh pass does not inflate it).
    expect(report.skills.find(s => s.skillId === 'skill-c')?.retentionPct).toBe(0);
  });

  it('returns null headline retention when only 3-day refresh retries exist in the 90-day window', async () => {
    const masteredAt = new Date('2026-01-01T00:00:00.000Z');
    const day7 = new Date(masteredAt.getTime() + 7 * DAY); // outside window once now = day100
    const day10 = new Date(day7.getTime() + REFRESH_INTERVAL_DAYS * DAY); // inside 90d window of day100
    const now = new Date(masteredAt.getTime() + 100 * DAY);

    await applySessionToReviewSchedule({ masteredSkills: [skill({ skillId: 'refresh-only' })], now: masteredAt });
    await applySessionToReviewSchedule({ reviewResults: [{ skillId: 'refresh-only', passed: false }], now: day7 });
    await applySessionToReviewSchedule({ reviewResults: [{ skillId: 'refresh-only', passed: true }], now: day10 });

    const report = await getRetentionReport(now);
    expect(report.reviewsTaken).toBe(0);
    expect(report.reviewsPassed).toBe(0);
    expect(report.retentionPct).toBeNull();
    expect(report.skills[0].retentionPct).toBeNull();
    expect(report.refresh).toEqual({ reviewsTaken: 1, reviewsPassed: 1, retentionPct: 100 });
    expect(report.unattributed).toEqual({ reviewsTaken: 0, reviewsPassed: 0 });
  });

  it('excludes 3-day refresh attempts from 7/30/90 buckets and headline retention while reporting them in refresh', async () => {
    const masteredAt = new Date('2026-01-01T00:00:00.000Z');
    const day7 = new Date(masteredAt.getTime() + 7 * DAY);
    const day37 = new Date(day7.getTime() + 30 * DAY);
    const day127 = new Date(day37.getTime() + 90 * DAY); // 90d check fails
    const day130 = new Date(day127.getTime() + REFRESH_INTERVAL_DAYS * DAY); // 3d refresh passes
    const now = new Date(day130.getTime() + DAY); // 90d window covers day127 and day130 only

    // Recorded-metadata skill: pass 7d -> pass 30d -> fail 90d -> pass 3d refresh.
    await applySessionToReviewSchedule({
      masteredSkills: [skill({ skillId: 'refresh-recorded' })],
      now: masteredAt,
    });
    await applySessionToReviewSchedule({ reviewResults: [{ skillId: 'refresh-recorded', passed: true }], now: day7 });
    await applySessionToReviewSchedule({ reviewResults: [{ skillId: 'refresh-recorded', passed: true }], now: day37 });
    await applySessionToReviewSchedule({ reviewResults: [{ skillId: 'refresh-recorded', passed: false }], now: day127 });
    await applySessionToReviewSchedule({ reviewResults: [{ skillId: 'refresh-recorded', passed: true }], now: day130 });

    // Pre-upgrade legacy skill with no stage/intervalDays/refresh metadata that
    // recovered under the old policy (reviewStage: 1, nextReviewAt +30d).
    store.skills['refresh-legacy'] = {
      ...defaultReviewEntry(skill({ skillId: 'refresh-legacy' }), masteredAt),
      reviewStage: 1,
      status: 'fresh',
      nextReviewAt: new Date(day130.getTime() + REVIEW_INTERVALS_DAYS[1] * DAY).toISOString(),
      reviewsTaken: 4,
      reviewsPassed: 3,
      verificationPasses: 1,
      reviewHistory: [
        { date: day7.toISOString(), passed: true },
        { date: day37.toISOString(), passed: true },
        { date: day127.toISOString(), passed: false },
        { date: day130.toISOString(), passed: true },
      ],
    };

    const report = await getRetentionReport(now);
    expect(report.trackedCount).toBe(2);
    // Both skills have 1 failed 90d scheduled check inside the 90d window → 0% scheduled headline;
    // the 2 passed 3d refresh retries are reported in `refresh`.
    expect(report.reviewsTaken).toBe(2);
    expect(report.reviewsPassed).toBe(0);
    expect(report.retentionPct).toBe(0);
    expect(report.refresh).toEqual({ reviewsTaken: 2, reviewsPassed: 2, retentionPct: 100 });
    expect(report.unattributed).toEqual({ reviewsTaken: 0, reviewsPassed: 0 });
    // The 3d refresh retries must NOT pollute the 7d bucket; tracked counts reflect each skill's stored stage.
    expect(report.stages).toEqual([
      { stage: 0, intervalDays: 7, tracked: 1, due: 0, reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
      { stage: 1, intervalDays: 30, tracked: 1, due: 0, reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
      { stage: 2, intervalDays: 90, tracked: 0, due: 0, reviewsTaken: 2, reviewsPassed: 0, retentionPct: 0 },
    ]);

    // Passing the next scheduled check 7 days after recovery attributes the new recorded check to the 7d bucket.
    const day137 = new Date(day130.getTime() + REVIEW_INTERVALS_DAYS[0] * DAY);
    await applySessionToReviewSchedule({ reviewResults: [{ skillId: 'refresh-recorded', passed: true }], now: day137 });

    const afterRecoveryCheck = await getRetentionReport(new Date(day137.getTime() + DAY));
    expect(afterRecoveryCheck.reviewsTaken).toBe(3);
    expect(afterRecoveryCheck.reviewsPassed).toBe(1);
    expect(afterRecoveryCheck.retentionPct).toBe(33);
    expect(afterRecoveryCheck.refresh).toEqual({ reviewsTaken: 2, reviewsPassed: 2, retentionPct: 100 });
    expect(afterRecoveryCheck.stages).toEqual([
      { stage: 0, intervalDays: 7, tracked: 0, due: 0, reviewsTaken: 1, reviewsPassed: 1, retentionPct: 100 },
      { stage: 1, intervalDays: 30, tracked: 2, due: 0, reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
      { stage: 2, intervalDays: 90, tracked: 0, due: 0, reviewsTaken: 2, reviewsPassed: 0, retentionPct: 0 },
    ]);
  });

  it('preserves pre-upgrade refresh-to-30d stage attribution for metadata-less histories and tracks ambiguous post-refresh entries as unattributed', async () => {
    const masteredAt = new Date('2026-01-01T00:00:00.000Z');
    const day7 = new Date(masteredAt.getTime() + 7 * DAY);
    const day37 = new Date(day7.getTime() + 30 * DAY);
    const day127 = new Date(day37.getTime() + 90 * DAY); // 90d check fails
    const day130 = new Date(day127.getTime() + REFRESH_INTERVAL_DAYS * DAY); // 3d refresh passes
    const day160 = new Date(day130.getTime() + REVIEW_INTERVALS_DAYS[1] * DAY); // pre-upgrade 30d verification passes
    const now = new Date(day160.getTime() + DAY); // 90d window covers day127, day130, day160

    // Pre-upgrade metadata-less history: pass 7d -> pass 30d -> fail 90d -> pass 3d refresh -> pass 30d check.
    store.skills['pre-upgrade-refresh-30d'] = {
      ...defaultReviewEntry(skill({ skillId: 'pre-upgrade-refresh-30d' }), masteredAt),
      reviewStage: 2,
      status: 'fresh',
      nextReviewAt: new Date(day160.getTime() + REVIEW_INTERVALS_DAYS[2] * DAY).toISOString(),
      reviewsTaken: 5,
      reviewsPassed: 4,
      verificationPasses: 2,
      reviewHistory: [
        { date: day7.toISOString(), passed: true },
        { date: day37.toISOString(), passed: true },
        { date: day127.toISOString(), passed: false },
        { date: day130.toISOString(), passed: true },
        { date: day160.toISOString(), passed: true },
      ],
    };

    // Genuinely ambiguous post-refresh metadata-less entry (2 days after refresh — below 7d horizon).
    const day132 = new Date(day130.getTime() + 2 * DAY);
    store.skills['ambiguous-post-refresh'] = {
      ...defaultReviewEntry(skill({ skillId: 'ambiguous-post-refresh' }), masteredAt),
      reviewStage: 1,
      status: 'fresh',
      nextReviewAt: new Date(day160.getTime() + REVIEW_INTERVALS_DAYS[1] * DAY).toISOString(),
      reviewsTaken: 5,
      reviewsPassed: 4,
      verificationPasses: 1,
      reviewHistory: [
        { date: day7.toISOString(), passed: true },
        { date: day37.toISOString(), passed: true },
        { date: day127.toISOString(), passed: false },
        { date: day130.toISOString(), passed: true },
        { date: day132.toISOString(), passed: true },
      ],
    };

    const report = await getRetentionReport(now);
    expect(report.trackedCount).toBe(2);
    // Scheduled reviews: 1 passed 30d + 2 failed 90d -> 1/3 = 33%; 2 passed refresh retries; 1 passed unattributed.
    expect(report.reviewsTaken).toBe(3);
    expect(report.reviewsPassed).toBe(1);
    expect(report.retentionPct).toBe(33);
    expect(report.refresh).toEqual({ reviewsTaken: 2, reviewsPassed: 2, retentionPct: 100 });
    expect(report.unattributed).toEqual({ reviewsTaken: 1, reviewsPassed: 1 });
    // day160 (30d after refresh) attributes to the 30d bucket (NOT 7d); day132 (< 7d) is counted in unattributed.
    expect(report.stages).toEqual([
      { stage: 0, intervalDays: 7, tracked: 0, due: 0, reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
      { stage: 1, intervalDays: 30, tracked: 1, due: 0, reviewsTaken: 1, reviewsPassed: 1, retentionPct: 100 },
      { stage: 2, intervalDays: 90, tracked: 1, due: 0, reviewsTaken: 2, reviewsPassed: 0, retentionPct: 0 },
    ]);
  });

  it('does not invent stage intervals for truncated legacy history while tracking unattributed and post-failure refresh counts', async () => {
    const now = new Date('2026-07-15T00:00:00.000Z');
    const day1 = new Date(now.getTime() - 20 * DAY).toISOString();
    const day2 = new Date(now.getTime() - 10 * DAY).toISOString();
    const day3 = new Date(now.getTime() - 7 * DAY).toISOString();

    // Truncated legacy history (reviewsTaken > reviewHistory.length):
    // - day1 (pass): unknown prior stage -> unattributed
    // - day2 (fail): unknown prior stage -> unattributed, sets needs-refresh
    // - day3 (pass): recovery after day2 failure -> refresh
    store.skills['legacy-truncated'] = {
      ...defaultReviewEntry(skill({ skillId: 'legacy-truncated' }), new Date('2025-01-01T00:00:00.000Z')),
      reviewStage: 1,
      status: 'fresh',
      nextReviewAt: new Date(now.getTime() + 20 * DAY).toISOString(),
      reviewsTaken: 30,
      reviewsPassed: 25,
      verificationPasses: 1,
      reviewHistory: [
        { date: day1, passed: true },
        { date: day2, passed: false },
        { date: day3, passed: true },
      ],
    };

    const report = await getRetentionReport(now);
    // No scheduled reviews in window -> headline retention is null; ambiguous and refresh entries remain accounted for.
    expect(report.reviewsTaken).toBe(0);
    expect(report.reviewsPassed).toBe(0);
    expect(report.retentionPct).toBeNull();
    expect(report.refresh).toEqual({ reviewsTaken: 1, reviewsPassed: 1, retentionPct: 100 });
    expect(report.unattributed).toEqual({ reviewsTaken: 2, reviewsPassed: 1 });
    expect(report.stages).toEqual([
      { stage: 0, intervalDays: 7, tracked: 0, due: 0, reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
      { stage: 1, intervalDays: 30, tracked: 1, due: 0, reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
      { stage: 2, intervalDays: 90, tracked: 0, due: 0, reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
    ]);
  });

  it('excludes reviews dated after now from retentionForEntry and getRetentionReport stage buckets', async () => {
    const now = new Date('2026-08-30T12:00:00.000Z');
    const inWindowPass = new Date(now.getTime() - 10 * DAY).toISOString();
    const atNowPass = now.toISOString();
    const futureFail = new Date(now.getTime() + 5 * DAY).toISOString();

    const entry = {
      ...defaultReviewEntry(skill({ skillId: 'bounded-skill' }), new Date('2026-07-01T00:00:00.000Z')),
      reviewStage: 2,
      status: 'fresh',
      nextReviewAt: new Date(now.getTime() + 30 * DAY).toISOString(),
      reviewsTaken: 3,
      reviewsPassed: 2,
      reviewHistory: [
        { date: inWindowPass, passed: true, stage: 0, intervalDays: 7 },
        { date: atNowPass, passed: true, stage: 1, intervalDays: 30 },
        { date: futureFail, passed: false, stage: 2, intervalDays: 90 },
      ],
    };

    expect(retentionForEntry(entry, now)).toEqual({
      reviewsTaken: 2,
      reviewsPassed: 2,
      retentionPct: 100,
    });
    expect(retentionForEntry(entry, now, undefined, { scheduledOnly: true })).toEqual({
      reviewsTaken: 2,
      reviewsPassed: 2,
      retentionPct: 100,
    });

    store.skills['bounded-skill'] = entry;
    const report = await getRetentionReport(now);
    expect(report.reviewsTaken).toBe(2);
    expect(report.reviewsPassed).toBe(2);
    expect(report.retentionPct).toBe(100);
    expect(report.refresh).toEqual({ reviewsTaken: 0, reviewsPassed: 0, retentionPct: null });
    expect(report.unattributed).toEqual({ reviewsTaken: 0, reviewsPassed: 0 });
    expect(report.stages).toEqual([
      { stage: 0, intervalDays: 7, tracked: 0, due: 0, reviewsTaken: 1, reviewsPassed: 1, retentionPct: 100 },
      { stage: 1, intervalDays: 30, tracked: 0, due: 0, reviewsTaken: 1, reviewsPassed: 1, retentionPct: 100 },
      { stage: 2, intervalDays: 90, tracked: 1, due: 0, reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
    ]);
  });

  it('filters future-dated reviews before advancing stage simulator state for later valid legacy checks', async () => {
    const now = new Date('2026-08-30T12:00:00.000Z');
    const future7dPass = new Date(now.getTime() + 5 * DAY).toISOString();
    const validInWindowLegacy = new Date(now.getTime() - 2 * DAY).toISOString();
    const futureFail = new Date(now.getTime() + 3 * DAY).toISOString();

    store.skills['future-pass-before-legacy'] = {
      ...defaultReviewEntry(skill({ skillId: 'future-pass-before-legacy' }), new Date('2026-08-01T00:00:00.000Z')),
      reviewStage: 1,
      status: 'fresh',
      nextReviewAt: new Date(now.getTime() + 30 * DAY).toISOString(),
      reviewsTaken: 2,
      reviewsPassed: 2,
      reviewHistory: [
        // Future-dated 7d pass must NOT advance simStage from 0 -> 1 before the valid legacy check.
        { date: future7dPass, passed: true, stage: 0, intervalDays: 7 },
        { date: validInWindowLegacy, passed: true },
      ],
    };

    store.skills['future-fail-before-legacy'] = {
      ...defaultReviewEntry(skill({ skillId: 'future-fail-before-legacy' }), new Date('2026-08-01T00:00:00.000Z')),
      reviewStage: 0,
      status: 'fresh',
      nextReviewAt: new Date(now.getTime() + 7 * DAY).toISOString(),
      reviewsTaken: 2,
      reviewsPassed: 1,
      reviewHistory: [
        // Future-dated failure must NOT flip simNeedsRefresh and misattribute the valid check as refresh.
        { date: futureFail, passed: false, stage: 0, intervalDays: 7 },
        { date: validInWindowLegacy, passed: true },
      ],
    };

    const report = await getRetentionReport(now);
    expect(report.reviewsTaken).toBe(2);
    expect(report.reviewsPassed).toBe(2);
    expect(report.retentionPct).toBe(100);
    expect(report.refresh).toEqual({ reviewsTaken: 0, reviewsPassed: 0, retentionPct: null });
    expect(report.unattributed).toEqual({ reviewsTaken: 0, reviewsPassed: 0 });
    expect(report.stages).toEqual([
      // Causal replay skips futureFail, so both skills passed their 7d check and are at stage 1 (30d) as of now.
      { stage: 0, intervalDays: 7, tracked: 0, due: 0, reviewsTaken: 2, reviewsPassed: 2, retentionPct: 100 },
      { stage: 1, intervalDays: 30, tracked: 2, due: 0, reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
      { stage: 2, intervalDays: 90, tracked: 0, due: 0, reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
    ]);
  });

  it('excludes future-mastered skills and replays historical review state on backdated cutoffs', async () => {
    const week1 = new Date('2026-08-01T12:00:00.000Z');
    const week2 = new Date('2026-08-08T12:00:00.000Z');
    const week3 = new Date('2026-08-15T12:00:00.000Z');
    const day38 = new Date(week2.getTime() + 30 * DAY);
    const day128 = new Date(day38.getTime() + 90 * DAY);

    // Master skill-a on week1, capture snapshot on week2 (before its 7d review is taken).
    await applySessionToReviewSchedule({
      masteredSkills: [skill({ skillId: 'skill-a', label: 'Skill A' })],
      now: week1,
    });
    const originalWeek2Snapshot = await getRetentionReport(week2);
    expect(originalWeek2Snapshot.trackedCount).toBe(1);
    expect(originalWeek2Snapshot.dueCount).toBe(1);
    expect(originalWeek2Snapshot.states).toEqual({ fresh: 0, due: 1, 'needs-refresh': 0, permanent: 0 });

    // On week2 + 1h, pass skill-a's 7d review (advances to stage 1 / 30d).
    await applySessionToReviewSchedule({
      reviewResults: [{ skillId: 'skill-a', passed: true }],
      now: new Date(week2.getTime() + 60 * 60 * 1000),
    });
    // Capture original snapshot on week3 (skill-a is fresh at stage 1, skill-b mastered on week3 is fresh at stage 0).
    await applySessionToReviewSchedule({
      masteredSkills: [skill({ skillId: 'skill-b', label: 'Skill B' })],
      now: week3,
    });
    const originalWeek3Snapshot = await getRetentionReport(week3);
    expect(originalWeek3Snapshot.trackedCount).toBe(2);
    expect(originalWeek3Snapshot.dueCount).toBe(0);
    expect(originalWeek3Snapshot.states).toEqual({ fresh: 2, due: 0, 'needs-refresh': 0, permanent: 0 });

    // Later: skill-a passes 30d and 90d reviews to become permanent; skill-b fails its 7d review; skill-c is mastered later.
    await applySessionToReviewSchedule({
      reviewResults: [{ skillId: 'skill-a', passed: true }],
      now: day38,
    });
    await applySessionToReviewSchedule({
      reviewResults: [{ skillId: 'skill-a', passed: true }],
      now: day128,
    });
    await applySessionToReviewSchedule({
      reviewResults: [{ skillId: 'skill-b', passed: false }],
      now: new Date(week3.getTime() + 7 * DAY),
    });
    await applySessionToReviewSchedule({
      masteredSkills: [skill({ skillId: 'skill-c', label: 'Skill C' })],
      now: new Date(week3.getTime() + 14 * DAY),
    });

    // Backdated before any mastery: zero tracked skills.
    const beforeAll = await getRetentionReport(new Date('2026-07-25T12:00:00.000Z'));
    expect(beforeAll.trackedCount).toBe(0);
    expect(beforeAll.dueCount).toBe(0);
    expect(beforeAll.states).toEqual({ fresh: 0, due: 0, 'needs-refresh': 0, permanent: 0 });

    // Backdated week2 snapshot reproduces the exact original week2 snapshot (no skill-b/c, no future pass/permanent).
    const backdatedWeek2 = await getRetentionReport(week2);
    expect(backdatedWeek2).toEqual(originalWeek2Snapshot);

    // Backdated week3 snapshot reproduces the exact original week3 snapshot (no skill-c, no future permanent/fail).
    const backdatedWeek3 = await getRetentionReport(week3);
    expect(backdatedWeek3).toEqual(originalWeek3Snapshot);
  });

  it('reports unavailable/partial instead of inventing a day-zero baseline when skill reviewHistory is truncated at 25', async () => {
    const startMs = Date.parse('2026-01-01T12:00:00.000Z');
    const retainedHistory = Array.from({ length: 25 }, (_, i) => ({
      date: new Date(startMs + (i + 4) * 7 * DAY).toISOString(),
      passed: i % 2 === 0,
      stage: 0,
      intervalDays: 7,
    }));
    const cutoff = new Date(startMs + 20 * 7 * DAY);
    const liveNow = new Date(startMs + 35 * 7 * DAY);

    const truncatedSkill = {
      ...defaultReviewEntry(skill({ skillId: 'skill-truncated', label: 'Truncated' }), new Date(startMs)),
      reviewStage: 1,
      status: 'fresh',
      lastReviewedAt: retainedHistory.at(-1).date,
      nextReviewAt: new Date(startMs + 30 * 7 * DAY).toISOString(),
      reviewsTaken: 28,
      reviewsPassed: 14,
      verificationPasses: 1,
      reviewHistory: retainedHistory,
    };
    const exactSkill = defaultReviewEntry(skill({ skillId: 'skill-exact', label: 'Exact' }), new Date(startMs));

    // Only truncated skill -> unavailable, no fabricated state/stage counts.
    store.skills = { 'skill-truncated': truncatedSkill };
    const unavailable = await getRetentionReport(cutoff);
    expect(unavailable).toMatchObject({
      status: 'unavailable',
      reason: 'truncated-review-history',
      unreconstructableCount: 1,
      trackedCount: 1,
      dueCount: 0,
      states: { fresh: 0, due: 0, 'needs-refresh': 0, permanent: 0 },
    });
    expect(unavailable.skills[0]).toMatchObject({
      skillId: 'skill-truncated',
      state: 'unavailable',
      reviewStage: null,
      nextReviewAt: null,
      historicalReason: 'truncated-review-history',
    });
    expect(unavailable.stages.map(s => s.tracked)).toEqual([0, 0, 0]);

    // Mixed truncated + exact skill -> partial, only exact skill counted in states/stages.
    store.skills = { 'skill-truncated': truncatedSkill, 'skill-exact': exactSkill };
    const partial = await getRetentionReport(cutoff);
    expect(partial).toMatchObject({
      status: 'partial',
      reason: 'truncated-review-history',
      unreconstructableCount: 1,
      trackedCount: 2,
      dueCount: 1,
      states: { fresh: 0, due: 1, 'needs-refresh': 0, permanent: 0 },
    });
    expect(partial.stages.map(s => s.tracked)).toEqual([1, 0, 0]);

    // Live snapshot (after all reviews) -> exact, no partial/unavailable status.
    const live = await getRetentionReport(liveNow);
    expect(live.status).toBeUndefined();
    expect(live.unreconstructableCount).toBeUndefined();
    expect(live.states).toEqual({ fresh: 0, due: 2, 'needs-refresh': 0, permanent: 0 });
  });

  it('filters disabled modules and drills when a readable postConfig is provided without mutating stored entries', async () => {
    const masteredAt = new Date('2026-07-01T00:00:00.000Z');
    const now = new Date('2026-07-15T00:00:00.000Z');
    await applySessionToReviewSchedule({
      masteredSkills: [
        skill({ skillId: 'multiplication:L0', kind: 'multiplication', drillType: 'multiplication', label: 'Mul L0' }),
        skill({ skillId: 'powers:L0', kind: 'powers', drillType: 'powers', label: 'Powers L0' }),
        skill({ skillId: 'cognitive:n-back:L0', kind: 'cognitive', drillType: 'n-back', label: 'N-Back L0' }),
      ],
      now: masteredAt,
    });
    // Multiplication: due, 1 passed + 1 failed scheduled review + 1 passed refresh.
    store.skills['multiplication:L0'].reviewHistory = [
      { date: '2026-07-08T00:00:00.000Z', passed: false, stage: 0, intervalDays: 7 },
      { date: '2026-07-11T00:00:00.000Z', passed: true, refresh: true, intervalDays: 3 },
      { date: '2026-07-14T00:00:00.000Z', passed: true, stage: 0, intervalDays: 7 },
    ];
    store.skills['multiplication:L0'].nextReviewAt = '2026-07-14T00:00:00.000Z';
    // Powers: fresh, 1 passed scheduled review.
    store.skills['powers:L0'].reviewHistory = [
      { date: '2026-07-09T00:00:00.000Z', passed: true, stage: 0, intervalDays: 7 },
    ];
    store.skills['powers:L0'].reviewStage = 1;
    store.skills['powers:L0'].nextReviewAt = '2026-08-08T00:00:00.000Z';
    // N-Back: needs-refresh, 1 failed scheduled review.
    store.skills['cognitive:n-back:L0'].status = 'needs-refresh';
    store.skills['cognitive:n-back:L0'].nextReviewAt = '2026-07-13T00:00:00.000Z';
    store.skills['cognitive:n-back:L0'].reviewHistory = [
      { date: '2026-07-10T00:00:00.000Z', passed: false, stage: 0, intervalDays: 7 },
    ];

    const storedSnapshot = structuredClone(store.skills);

    // Disable cognitive module: only multiplication and powers remain.
    const noCognitive = await getRetentionReport(now, {
      postConfig: { mentalMath: { enabled: true }, cognitive: { enabled: false } },
    });
    expect(noCognitive).toMatchObject({
      storedCount: 3,
      trackedCount: 2,
      dueCount: 1,
      reviewsTaken: 3,
      reviewsPassed: 2,
      retentionPct: 67,
      states: { fresh: 1, due: 1, 'needs-refresh': 0, permanent: 0 },
      refresh: { reviewsTaken: 1, reviewsPassed: 1, retentionPct: 100 },
      unattributed: { reviewsTaken: 0, reviewsPassed: 0 },
    });
    expect(noCognitive.skills.map(s => s.skillId)).toEqual(['multiplication:L0', 'powers:L0']);
    expect(noCognitive.stages[0]).toMatchObject({ tracked: 1, due: 1, reviewsTaken: 3, reviewsPassed: 2, retentionPct: 67 });
    expect(noCognitive.stages[1]).toMatchObject({ tracked: 1, due: 0, reviewsTaken: 0, reviewsPassed: 0, retentionPct: null });

    // Disable specific drills (multiplication + n-back): only powers remains.
    const onlyPowers = await getRetentionReport(now, {
      postConfig: {
        mentalMath: { enabled: true, drillTypes: { multiplication: { enabled: false }, powers: { enabled: true } } },
        cognitive: { enabled: true, drillTypes: { 'n-back': { enabled: false } } },
      },
    });
    expect(onlyPowers).toMatchObject({
      storedCount: 3,
      trackedCount: 1,
      dueCount: 0,
      reviewsTaken: 1,
      reviewsPassed: 1,
      retentionPct: 100,
      states: { fresh: 1, due: 0, 'needs-refresh': 0, permanent: 0 },
      refresh: { reviewsTaken: 0, reviewsPassed: 0, retentionPct: null },
    });
    expect(onlyPowers.skills.map(s => s.skillId)).toEqual(['powers:L0']);

    // Disable every tracked drill while keeping modules enabled: storedCount stays 3, trackedCount becomes 0.
    const allDrillsDisabled = await getRetentionReport(now, {
      postConfig: {
        mentalMath: { enabled: true, drillTypes: { multiplication: { enabled: false }, powers: { enabled: false } } },
        cognitive: { enabled: true, drillTypes: { 'n-back': { enabled: false } } },
      },
    });
    expect(allDrillsDisabled).toMatchObject({
      storedCount: 3,
      trackedCount: 0,
      dueCount: 0,
      reviewsTaken: 0,
      reviewsPassed: 0,
      retentionPct: null,
      states: { fresh: 0, due: 0, 'needs-refresh': 0, permanent: 0 },
    });
    expect(allDrillsDisabled.skills).toEqual([]);

    // Omitted or unavailable postConfig keeps unfiltered backwards-compatible behavior.
    const unfilteredOmitted = await getRetentionReport(now);
    const unfilteredUnavailable = await getRetentionReport(now, {
      postConfig: { status: 'unavailable', reason: 'post-config-read-failed' },
    });
    expect(unfilteredOmitted.trackedCount).toBe(3);
    expect(unfilteredOmitted.storedCount).toBe(3);
    expect(unfilteredUnavailable.trackedCount).toBe(3);
    expect(unfilteredUnavailable.storedCount).toBe(3);

    // Stored review schedule is never mutated or deleted.
    expect(store.skills).toEqual(storedSnapshot);
  });
});

describe('removeMemoryReviewEntries (#27601)', () => {
  it('deletes only legacy kind=memory entries matching memoryItemId and preserves other entries', async () => {
    const now = new Date('2026-08-01T00:00:00.000Z');
    store.skills = {
      'memory:item-1:c1': defaultReviewEntry({
        skillId: 'memory:item-1:c1',
        kind: 'memory',
        label: 'Secret Poem — Stanza 1',
        drillType: 'memory-fill-blank',
        memoryItemId: 'item-1',
        chunkId: 'c1',
      }, now),
      'memory:item-1:c2': defaultReviewEntry({
        skillId: 'memory:item-1:c2',
        kind: 'memory',
        label: 'Secret Poem — Stanza 2',
        drillType: 'memory-sequence',
        memoryItemId: 'item-1',
        chunkId: 'c2',
      }, now),
      'memory:item-2:c1': defaultReviewEntry({
        skillId: 'memory:item-2:c1',
        kind: 'memory',
        label: 'Other Poem — Stanza 1',
        drillType: 'memory-fill-blank',
        memoryItemId: 'item-2',
        chunkId: 'c1',
      }, now),
      'multiplication:L0': defaultReviewEntry(skill(), now),
    };

    const result = await removeMemoryReviewEntries('item-1');
    expect(result).toEqual({ removed: 2 });
    expect(Object.keys(store.skills).sort()).toEqual(['memory:item-2:c1', 'multiplication:L0']);
  });

  it('is a no-op when no matching legacy memory entry exists', async () => {
    const now = new Date('2026-08-01T00:00:00.000Z');
    store.skills = {
      'multiplication:L0': defaultReviewEntry(skill(), now),
    };
    const result = await removeMemoryReviewEntries('nonexistent');
    expect(result).toEqual({ removed: 0 });
    expect(Object.keys(store.skills)).toEqual(['multiplication:L0']);
  });
});
