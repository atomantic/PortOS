import { describe, expect, it } from 'vitest';

import {
  DEFAULT_TASK_INTERVALS,
  PROGRAMMATIC_SCHEDULED_TASK_TYPES,
  isProgrammaticScheduledTaskType,
} from './taskScheduleRegistry.js';
import { SCHEDULED_HANDLER_MODULES } from './scheduledHandlers/index.js';
import { QUOTA_BURN_JOB_TYPES } from '../lib/quota/quotaBurnConfig.js';
import { planQuotaBurnStepConversion } from '../lib/quota/quotaBurnLegacyConversion.js';
import { sanitizeTaskMetadata } from '../lib/cos/cosTaskMetadata.js';

describe('programmatic scheduled handlers — registration parity', () => {
  // The task-type list is written out in taskScheduleRegistry rather than
  // derived from the handler module map, so that a registry reached by most of
  // the server suite doesn't take on an import for two strings (server/AGENTS.md,
  // "Import scoping"). This is the assertion that makes the split safe.
  it('names exactly the registered handler modules', () => {
    expect([...PROGRAMMATIC_SCHEDULED_TASK_TYPES].sort())
      .toEqual(Object.keys(SCHEDULED_HANDLER_MODULES).sort());
    for (const taskType of PROGRAMMATIC_SCHEDULED_TASK_TYPES) {
      expect(isProgrammaticScheduledTaskType(taskType), taskType).toBe(true);
    }
    expect(isProgrammaticScheduledTaskType('security')).toBe(false);
    // An inherited key must not resolve to a handler.
    expect(isProgrammaticScheduledTaskType('constructor')).toBe(false);
  });

  it('is what a legacy programmatic burn step converts INTO — one implementation, not two', () => {
    // #6376 moved these out of quotaBurnJobs/ and #6381 retired that registry
    // entirely: a legacy programmatic step now converts to a reference to the
    // registered handler. A conversion naming anything else would resurrect the
    // second implementation the move existed to remove.
    for (const taskType of PROGRAMMATIC_SCHEDULED_TASK_TYPES) {
      const outcome = planQuotaBurnStepConversion({ id: 's1', jobType: taskType, params: { maxEntries: 3 } }, { familyId: 'grok' });
      expect(outcome.taskRef, taskType).toEqual({ kind: 'builtin', taskType, appId: null });
      expect(outcome.customJob, taskType).toBeNull();
      expect(SCHEDULED_HANDLER_MODULES[taskType], taskType).toBeTypeOf('function');
    }
    // Every legacy job type has a conversion rule — the guard the retired
    // registry's own parity test used to provide. A type with none would leave a
    // stored step permanently un-migrated and permanently unavailable.
    for (const jobType of QUOTA_BURN_JOB_TYPES) {
      expect(planQuotaBurnStepConversion({ id: 's1', jobType, params: { appId: 'a1', prompt: 'do the thing' } }, { familyId: 'grok' }), jobType)
        .not.toBeNull();
    }
  });

  it('exports the countPending/run contract from every handler module', async () => {
    for (const taskType of PROGRAMMATIC_SCHEDULED_TASK_TYPES) {
      const mod = await SCHEDULED_HANDLER_MODULES[taskType]();
      expect(typeof mod.countPending, taskType).toBe('function');
      expect(typeof mod.run, taskType).toBe('function');
    }
  });
});

describe('programmatic scheduled handlers — shipped params', () => {
  it('ships the expected params for each handler', () => {
    // No `mode` on the image job: "unset" means the handler resolves the render
    // backend, which is not the same as a stored value.
    const expected = {
      'quality-audit-batch': { qualityAuditBatch: {
        appId: 'portos-default', selection: 'all', mode: 'file-issues', auditDepth: 'deep', prCompletion: 'inherit',
      } },
      'development-watchdog': null,
      'code-animation-benchmark': { codeAnimationBenchmark: { taskId: 'story-baseline-v5' } },
      'universe-bible-describe': { universeId: 'all', scope: 'all', depth: 'full', maxEntries: 10 },
      'universe-bible-images': { universeId: 'all', scope: 'all', maxEntries: 10, requireDescribed: false },
    };
    for (const taskType of PROGRAMMATIC_SCHEDULED_TASK_TYPES) {
      // The music-video autopilot's params are normalized by its own module.
      if (taskType === 'music-video-autopilot') {
        expect(Object.keys(DEFAULT_TASK_INTERVALS[taskType].taskMetadata)).toEqual(['musicVideoAutopilot']);
        continue;
      }
      expect(Object.hasOwn(expected, taskType), taskType).toBe(true);
      expect(DEFAULT_TASK_INTERVALS[taskType].taskMetadata, taskType).toEqual(expected[taskType]);
    }
  });

  it('survives task-metadata sanitization unchanged', () => {
    // taskMetadata is allow-listed (lib/cos/cosValidation.js). A param the sanitizer
    // doesn't know is silently dropped on the first save, so the shipped default
    // would quietly stop being what the handler runs.
    for (const taskType of PROGRAMMATIC_SCHEDULED_TASK_TYPES) {
      const shipped = DEFAULT_TASK_INTERVALS[taskType].taskMetadata;
      expect(sanitizeTaskMetadata(shipped), taskType).toEqual(shipped);
    }
  });

  it('drops out-of-contract param values instead of storing them', () => {
    // A hand-edited schedule must not put a path segment where a universe id
    // belongs, an unbounded batch size where the cap belongs, or a backend that
    // batch rendering rejects downstream.
    expect(sanitizeTaskMetadata({
      universeId: '../../etc', scope: 'nonsense', depth: 'deep', maxEntries: 5000, mode: 'unknown',
    })).toBeNull();
    expect(sanitizeTaskMetadata({ universeId: 'u1', scope: 'canon', depth: 'core', maxEntries: 5, mode: 'codex' }))
      .toEqual({ universeId: 'u1', scope: 'canon', depth: 'core', maxEntries: 5, mode: 'codex' });
    expect(sanitizeTaskMetadata({ mode: 'external' })).toEqual({ mode: 'external' });
    // 'all' is a value, not an absence — it must survive.
    expect(sanitizeTaskMetadata({ universeId: 'all' })).toEqual({ universeId: 'all' });
  });
});
