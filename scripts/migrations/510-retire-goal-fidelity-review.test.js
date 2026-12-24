import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { codeReviewSettingsSchema } from '../../server/lib/cos/cosValidation.js';
import migration from './510-retire-goal-fidelity-review.js';

describe('migration 510: retire the goal-fidelity review', () => {
  let rootDir;
  const path = (relative) => join(rootDir, 'data', relative);
  const read = (relative) => JSON.parse(readFileSync(path(relative), 'utf8'));
  const write = (relative, value) => {
    mkdirSync(dirname(path(relative)), { recursive: true });
    writeFileSync(path(relative), typeof value === 'string' ? value : JSON.stringify(value));
  };

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'migration-510-'));
    mkdirSync(join(rootDir, 'data'), { recursive: true });
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('removes the stored setting so the strict schema validates again, keeping every other choice', async () => {
    write('settings.json', { theme: 'dark', codeReview: {
      reviewers: ['ollama'], ollamaModel: 'example-model',
      goalFidelity: { enabled: false, backend: 'ollama', model: 'example-model', effort: 'low' },
    } });
    expect(codeReviewSettingsSchema.safeParse(read('settings.json').codeReview).success).toBe(false);

    await migration.up({ rootDir });

    expect(read('settings.json')).toEqual({ theme: 'dark', codeReview: { reviewers: ['ollama'], ollamaModel: 'example-model' } });
    expect(codeReviewSettingsSchema.safeParse(read('settings.json').codeReview).success).toBe(true);
  });

  it('drops the failure count the review left on a local backend, never a real pause or config fault', async () => {
    const paused = { reason: 'quota', failureCount: 2, pausedUntil: 9_999_999_999_999 };
    const fault = { reason: 'configuration', code: 'MODEL_NOT_FOUND', failureCount: 1 };
    const provider = { reason: 'provider_error', failureCount: 1 };
    write('settings.json', { codeReview: { reviewerHealth: {
      ollama: { reason: 'provider_error', message: 'Goal-fidelity reviewer timed out', failureCount: 3, lastFailureAt: 1 },
      lmstudio: paused, mtplx: fault, 'provider:example': provider,
    } } });

    await migration.up({ rootDir });

    expect(read('settings.json').codeReview.reviewerHealth).toEqual({ lmstudio: paused, mtplx: fault, 'provider:example': provider });
  });

  it('releases what an older release held: the review item, the parked task type and its notification', async () => {
    const hold = { id: 'review-1', type: 'alert', status: 'pending', metadata: { category: 'goal-fidelity', referenceId: 'agent-example', sourceOwned: true } };
    const resolved = { id: 'review-2', type: 'alert', status: 'completed', metadata: { category: 'goal-fidelity' } };
    const unrelated = { id: 'review-3', type: 'alert', status: 'pending', metadata: { category: 'content-review' } };
    write('review/items.json', [hold, resolved, unrelated]);
    const parked = { consecutiveFailures: 3, lastFailureAt: '2026-01-01T00:00:00.000Z', lastErrorCategory: 'goal-fidelity-rethink',
      failureParkedAt: '2026-01-01T00:00:00.000Z', failureParkReason: 'goal-fidelity-rethink' };
    const realFailure = { consecutiveFailures: 1, lastErrorCategory: 'timeout' };
    write('cos/task-schedule.json', { tasks: {}, executions: {
      'task:feature-ideas': { count: 4, ...parked, perApp: { 'example-app': { count: 2, ...parked }, 'other-app': realFailure } },
    } });
    write('notifications.json', { version: 1, notifications: [
      { id: 'n1', metadata: { failureParkKey: 'feature-ideas', lastErrorCategory: 'goal-fidelity-rethink' } },
      { id: 'n2', metadata: { failureParkKey: 'feature-ideas:example-app', lastErrorCategory: 'goal-fidelity-rethink' } },
      { id: 'n3', metadata: { failureParkKey: 'feature-ideas:other-app', lastErrorCategory: 'timeout' } },
    ] });

    expect(await migration.up({ rootDir })).toEqual({ settings: false, dismissed: 1, released: 2, notifications: 2 });

    const items = read('review/items.json');
    expect(items[0]).toMatchObject({ status: 'dismissed', metadata: { dismissedByMigration: '510-retire-goal-fidelity-review' } });
    expect(items.slice(1)).toEqual([resolved, unrelated]);
    expect(read('cos/task-schedule.json').executions['task:feature-ideas']).toEqual({
      count: 4, perApp: { 'example-app': { count: 2 }, 'other-app': realFailure },
    });
    expect(read('notifications.json').notifications.map((note) => note.id)).toEqual(['n3']);
  });

  it('keeps a park a real failure caused, even when a held run came after it', async () => {
    const schedule = { executions: { 'task:feature-ideas': { consecutiveFailures: 4, lastErrorCategory: 'goal-fidelity-rethink',
      failureParkedAt: '2026-01-01T00:00:00.000Z', failureParkReason: 'auth-error' } } };
    const notifications = { notifications: [{ id: 'n1', metadata: { failureParkKey: 'feature-ideas', lastErrorCategory: 'auth-error' } }] };
    write('cos/task-schedule.json', schedule);
    write('notifications.json', notifications);

    await migration.up({ rootDir });

    expect(read('cos/task-schedule.json')).toEqual(schedule);
    expect(read('notifications.json')).toEqual(notifications);
  });

  it('writes nothing on a second run', async () => {
    write('settings.json', { codeReview: { goalFidelity: { enabled: true } } });
    write('review/items.json', [{ id: 'review-1', status: 'pending', metadata: { category: 'goal-fidelity' } }]);
    write('cos/task-schedule.json', { executions: { 'task:feature-ideas': { lastErrorCategory: 'goal-fidelity-rethink' } } });
    write('notifications.json', { notifications: [{ id: 'n1', metadata: { failureParkKey: 'feature-ideas' } }] });
    await migration.up({ rootDir });
    const files = ['settings.json', 'review/items.json', 'cos/task-schedule.json', 'notifications.json'];
    const stamps = () => files.map((file) => statSync(path(file)).mtimeMs);
    const before = stamps();

    expect(await migration.up({ rootDir })).toEqual({ settings: false, dismissed: 0, released: 0, notifications: 0 });
    expect(stamps()).toEqual(before);
  });

  it('tolerates a fresh install and malformed files', async () => {
    const nothing = { settings: false, dismissed: 0, released: 0, notifications: 0 };
    expect(await migration.up({ rootDir })).toEqual(nothing);
    for (const file of ['settings.json', 'review/items.json', 'cos/task-schedule.json', 'notifications.json']) write(file, '{ not json');
    expect(await migration.up({ rootDir })).toEqual(nothing);
  });
});
