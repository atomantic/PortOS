import { describe, expect, it, vi } from 'vitest';
import { isTaskTypeEnabledForApp } from '../services/apps.js';
import { inputsUnchangedSince } from '../services/taskInputGate.js';
import { INTERVAL_TYPES } from '../services/taskScheduleConstants.js';
import { shouldRunTask } from '../services/taskScheduleEvaluator.js';
import { TASK_READINESS_REASONS, TASK_READINESS_REASON_SET } from './taskReadinessReasons.js';

vi.mock('../services/apps.js', () => ({
  getAppById: vi.fn(async () => ({ repoPath: '/example/repo' })),
  getAppTaskTypeInterval: vi.fn(async () => null),
  getAppTaskTypeIntervalMs: vi.fn(async () => null),
  isTaskTypeEnabledForApp: vi.fn(async () => true),
}));
vi.mock('../services/taskInputGate.js', () => ({ inputsUnchangedSince: vi.fn(async () => false) }));
vi.mock('../services/userTimezone.js', () => ({ getUserTimezone: vi.fn(async () => 'UTC') }));

const APP = 'example-app';
const NOW = Date.parse('2026-12-12T12:00:00.000Z'); // Saturday
const PAST = new Date(NOW - 1).toISOString();
const FUTURE = new Date(NOW + 60_000).toISOString();
const CRON = { type: INTERVAL_TYPES.CRON, cronExpression: '0 12 * * *' };

const cases = [
  ['requires-install-wide-target', { appId: APP, task: 'model-comparison-refresh' }],
  ['disabled', { interval: { enabled: false } }],
  ['feature-disabled', { interval: { feature: 'example-feature' }, featureEnabled: () => false }],
  ['on-demand-only', {}],
  ['when-agents-done', { interval: { autoStart: false, quietStartMinutes: 15 } }],
  ['weekday-only', { interval: { weekdaysOnly: true } }],
  ['disabled-for-app', { appId: APP, appEnabled: false }],
  ['failure-parked', { execution: { failureParkedAt: PAST } }],
  ['perpetual-parked', { interval: { perpetual: true }, execution: { parkedUntil: FUTURE } }],
  ['perpetual-recheck', { interval: { perpetual: true }, execution: { parkedUntil: PAST } }],
  ['perpetual-drain', { interval: { perpetual: true } }],
  ['invalid-cron', { interval: { ...CRON, cronExpression: 'invalid' } }],
  ['cron-due', { interval: CRON }],
  ['cron-cooldown', { interval: { ...CRON, cronExpression: '0 13 * * *' } }],
  ['failure-cooldown', { interval: CRON, execution: { consecutiveFailures: 1, lastFailureAt: PAST } }],
  ['waiting-on-dependencies', { interval: { ...CRON, runAfter: ['example-dependency'] } }],
  ['inputs-unchanged', { interval: CRON, task: 'data-integrity-safety', appId: APP,
    execution: { lastCleanHead: 'example-head' }, inputsUnchanged: true }],
];

describe('scheduled-task readiness wire reasons', () => {
  it.each(cases)('emits %s from the public scheduling check', async (reason, {
    task = 'example-task', appId = null, interval = {}, execution = {}, featureEnabled = () => true,
    appEnabled = true, inputsUnchanged = false,
  }) => {
    isTaskTypeEnabledForApp.mockResolvedValue(appEnabled);
    inputsUnchangedSince.mockResolvedValue(inputsUnchanged);
    const schedule = {
      tasks: {
        [task]: { enabled: true, type: INTERVAL_TYPES.ON_DEMAND, ...interval },
        'example-dependency': { enabled: true, ...CRON },
      },
      executions: { [`task:${task}`]: appId ? { perApp: { [appId]: execution } } : execution },
    };
    const result = await shouldRunTask(task, appId, { featureEnabled, schedule, now: NOW, hasActiveTask: () => false });
    expect(result.reason).toBe(reason);
  });

  it('covers every declared wire reason exactly once', () => {
    expect(cases.map(([reason]) => reason).sort()).toEqual([...TASK_READINESS_REASONS].sort());
    expect(new Set(TASK_READINESS_REASONS)).toEqual(TASK_READINESS_REASON_SET);
  });
});
