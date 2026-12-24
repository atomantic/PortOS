import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as backoff from './taskScheduleBackoff.js';
import * as constants from './taskScheduleConstants.js';
import * as registry from './taskScheduleRegistry.js';
import * as evaluator from './taskScheduleEvaluator.js';
import * as perpetual from './taskSchedulePerpetual.js';
import * as status from './taskScheduleStatus.js';
import * as ledger from './branchReconcileOutcome.js';
import * as schedule from './taskSchedule.js';

const source = (relativePath) => readFileSync(new URL(relativePath, import.meta.url), 'utf8');

describe('taskSchedule module boundaries', () => {
  it('keeps the legacy taskSchedule exports wired to the extracted modules', () => {
    const exportsByModule = Object.fromEntries([
      ...['INTERVAL_TYPES', 'ON_DEMAND_ORIGINS']
        .map((name) => [name, constants[name]]),
      ...['DEFAULT_TASK_INTERVALS', 'SELF_IMPROVEMENT_TASK_TYPES', 'getTaskTypeInvocation',
        'requiresManagedAppTarget', 'stripManagedAgentOptionsFromOverride'].map((name) => [name, registry[name]]),
      ...['createFeatureGate', 'shouldRunTask', 'shouldContinuePerpetualDrain', 'getDueTasks', 'getNextTaskType']
        .map((name) => [name, evaluator[name]]),
      ...['computePerpetualRecheckAt', 'boundParkedUntil', 'parkPerpetual', 'getPerpetualParkInfo',
        'recordPerpetualStall', 'isPerpetualParkActive', 'getPerpetualDrainState', 'recordPerpetualDispatch',
        'resetPerpetualForManualRun', 'applyOnDemandRunResets'].map((name) => [name, perpetual[name]]),
      ...['getScheduleStatus', 'getUpcomingTasks'].map((name) => [name, status[name]]),
      ...['recordTaskTypeFailure', 'recordTaskTypeSuccess'].map((name) => [name, backoff[name]])
    ]);

    for (const [name, value] of Object.entries(exportsByModule)) {
      expect(schedule[name], name).toBe(value);
    }
  });

  it('keeps the static task registry independent from apps and schedule runtime state', () => {
    const registrySource = source('./taskScheduleRegistry.js');
    expect(registrySource).not.toContain("from './apps.js'");
    expect(registrySource).not.toContain("from './taskSchedule.js'");

    const appsSource = source('./apps.js');
    expect(appsSource).toContain("from './taskScheduleRegistry.js'");
    expect(appsSource).not.toContain("from './taskSchedule.js'");
  });

  it('keeps prompt-version migration data in the persisted store seam', () => {
    const storeSource = source('./taskScheduleStore.js');
    expect(storeSource).toContain('reconcileStoredPrompt(config, taskType)');
    const reconciliationSource = source('./taskPromptDefaults/storedPrompt.js');
    expect(reconciliationSource).toContain("from './versions.js'");
    expect(reconciliationSource).toContain("from './shippedPrompts.js'");
    expect(source('./taskSchedule.js')).not.toContain('reconcileStoredPrompt');
  });

  it('keeps the checkout-retirement ledger out of the cadence module (#14177)', () => {
    const scheduler = ['./taskSchedule.js', './taskScheduleEvaluator.js', './taskSchedulePerpetual.js',
      './taskScheduleStatus.js'].map(source).join('\n');
    for (const name of Object.keys(ledger)) {
      expect(schedule[name], name).toBeUndefined();
      expect(scheduler, name).not.toMatch(new RegExp(`function ${name}\\b`));
    }
    for (const dependency of ['branchReconcileOutcome', 'branchReconcileInventoryPrune', 'repoCleanupObservation',
      'reconcileRetirementEvidence', 'legacyRetirementTransition']) {
      expect(scheduler, dependency).not.toContain(`/${dependency}.js'`);
    }
    // The ledger shares the persisted record through the store, never through the scheduler.
    const ledgerSource = source('./branchReconcileOutcome.js');
    expect(ledgerSource).toContain("from './taskScheduleStore.js'");
    expect(ledgerSource).not.toContain("from './taskSchedule.js'");
    expect(source('./taskScheduleStore.js')).toContain('export function ensureExecutionRecord');
  });
});
