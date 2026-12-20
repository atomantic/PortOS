import { describe, it, expect } from 'vitest';
import { createCosTaskSchema, updateCosTaskSchema, createCosJobSchema, updateCosJobSchema, taskTemplateSettingsSchema, codeReviewSettingsSchema } from './cosValidation.js';
import { sanitizeTaskMetadata } from './cosTaskMetadata.js';
import { EFFORT_LEVELS } from '../provider/providerModels.js';
import { JOB_INTERVAL_VALUES, ON_DEMAND_INTERVAL } from '../autonomousJobIntervals.js';
import { TASK_STATUS_VALUES, TASK_PRIORITY_VALUES } from '../taskParser.js';

describe('cosValidation effort field', () => {
  it('accepts every EFFORT_LEVELS value on create and rejects unknown values', () => {
    for (const effort of EFFORT_LEVELS) {
      expect(createCosTaskSchema.safeParse({ description: 'x', effort }).success).toBe(true);
    }
    expect(createCosTaskSchema.safeParse({ description: 'x', effort: 'bogus' }).success).toBe(false);
  });

  it("create: '' (the form's Default option) parses to absent, not a stored empty pin", () => {
    const parsed = createCosTaskSchema.parse({ description: 'x', effort: '' });
    expect('effort' in parsed && parsed.effort !== undefined).toBe(false);
  });

  it("update: ''/null survive as null so the API can CLEAR a set effort pin", () => {
    // absent-vs-cleared (AGENTS.md): the route gates on `!== undefined`, and the
    // store's legacy-field normalizer deletes a null pin — so the clear signal
    // must reach the route as null, not be preprocessed away to undefined.
    expect(updateCosTaskSchema.parse({ effort: '' }).effort).toBeNull();
    expect(updateCosTaskSchema.parse({ effort: null }).effort).toBeNull();
    expect(updateCosTaskSchema.parse({ effort: 'high' }).effort).toBe('high');
    expect(updateCosTaskSchema.parse({}).effort).toBeUndefined();
    expect(updateCosTaskSchema.safeParse({ effort: 'bogus' }).success).toBe(false);
  });
});

describe('cosValidation OpenCode Ollama generation overrides', () => {
  it('accepts bounded temperature and explicit thinking, including false', () => {
    expect(createCosTaskSchema.parse({ description: 'x', temperature: 0.25, thinking: false }))
      .toMatchObject({ temperature: 0.25, thinking: false });
    expect(createCosTaskSchema.safeParse({ description: 'x', temperature: 2.1 }).success).toBe(false);
    expect(updateCosTaskSchema.parse({ thinking: null, temperature: null }))
      .toMatchObject({ thinking: null, temperature: null });
  });
});

describe('branch-reconcile batch metadata', () => {
  it('keeps integer batch sizes from 1 through 6', () => {
    expect(sanitizeTaskMetadata({ branchesPerAgent: 1 })).toEqual({ branchesPerAgent: 1 });
    expect(sanitizeTaskMetadata({ branchesPerAgent: 6 })).toEqual({ branchesPerAgent: 6 });
  });

  it('drops zero, fractional, string, and unbounded batch sizes', () => {
    for (const branchesPerAgent of [0, 7, 1.5, '3', null]) {
      expect(sanitizeTaskMetadata({ branchesPerAgent })).toBeNull();
    }
  });
});

describe('dependency-freedom removal bar metadata', () => {
  it('keeps each slashdo depfree mode and drops anything else', () => {
    for (const depfreeMode of ['default', 'heavy', 'extreme']) {
      expect(sanitizeTaskMetadata({ depfreeMode })).toEqual({ depfreeMode });
    }
    // A hand-edited schedule cannot smuggle in a bar the prompt block has no
    // text for — it would render as the default bar while claiming otherwise.
    for (const depfreeMode of ['EXTREME', 'zero', true, 2, null]) {
      expect(sanitizeTaskMetadata({ depfreeMode })).toBeNull();
    }
  });
});

describe('cosValidation pipeline stage metadata', () => {
  const validStage = {
    name: 'Eligibility Gate',
    promptKey: 'pr-reviewer-eligibility',
    role: 'eligibility',
    executionProfile: 'public-review-gate',
    providerId: 'local-claude-wrapper',
    model: 'safe-local-model',
    effort: 'high',
    readOnly: true,
    managed: true,
    useWorktree: true,
    openPR: false,
    simplify: false,
    reviewLoop: false,
    discardWorktree: true,
    noCodeOutput: true,
    precondition: { fileExists: 'screened-input.json' },
  };

  it('round-trips the optional large-input fallback and rejects malformed pins', () => {
    const largeInputFallback = { providerId: 'large-provider', model: 'large-model', effort: 'high' };
    expect(sanitizeTaskMetadata({ pipeline: { stages: [{ ...validStage, largeInputFallback }] } }).pipeline.stages[0].largeInputFallback).toEqual(largeInputFallback);
    expect(sanitizeTaskMetadata({ pipeline: { stages: [{ ...validStage, largeInputFallback: { model: 123 } }] } })).toBeNull();
  });

  it('keeps the validated stage contract and drops unknown fields', () => {
    expect(sanitizeTaskMetadata({
      pipeline: {
        stages: [{ ...validStage, unknown: 'must not persist' }],
      },
    })).toEqual({ pipeline: { stages: [validStage] } });
  });

  it('rejects malformed role, profile, effort, posture, and precondition values', () => {
    const invalidCases = [
      ['role', 'review'],
      ['executionProfile', 'unrestricted'],
      ['effort', 'bogus'],
      ['discardWorktree', 'yes'],
      ['noCodeOutput', 1],
      ['precondition', { fileExists: '../outside-worktree' }],
      ['precondition', { fileExists: 'a', fileNotExists: 'b' }],
    ];
    for (const [field, value] of invalidCases) {
      expect(sanitizeTaskMetadata({ pipeline: { stages: [{ ...validStage, [field]: value }] } }), field)
        .toBeNull();
    }
  });

  it('allows explicit clear values for provider and model pins', () => {
    const expectedStage = { ...validStage };
    delete expectedStage.providerId;
    delete expectedStage.model;
    delete expectedStage.effort;
    expect(sanitizeTaskMetadata({
      pipeline: { stages: [{ ...validStage, providerId: null, model: null, effort: null }] },
    })).toEqual({
      pipeline: { stages: [expectedStage] },
    });
  });
});

describe('cosValidation autonomous-job effort field', () => {
  it('accepts every EFFORT_LEVELS value on create and rejects unknown values', () => {
    for (const effort of EFFORT_LEVELS) {
      expect(createCosJobSchema.safeParse({ name: 'j', effort }).success).toBe(true);
    }
    expect(createCosJobSchema.safeParse({ name: 'j', effort: 'bogus' }).success).toBe(false);
  });

  it("mirrors providerId's clearable-null semantics: ''/null → null, absent → undefined", () => {
    // A job effort pin is clearable through a PUT the same way providerId is —
    // '' from the UI picker and an explicit null both persist as null so
    // updateJob (which skips only `undefined`) resets the pin to the provider
    // default; an omitted key stays undefined and preserves the existing value.
    expect(createCosJobSchema.parse({ name: 'j', effort: '' }).effort).toBeNull();
    expect(updateCosJobSchema.parse({ effort: '' }).effort).toBeNull();
    expect(updateCosJobSchema.parse({ effort: null }).effort).toBeNull();
    expect(updateCosJobSchema.parse({ effort: 'max' }).effort).toBe('max');
    expect(updateCosJobSchema.parse({}).effort).toBeUndefined();
    expect(updateCosJobSchema.safeParse({ effort: 'bogus' }).success).toBe(false);
  });
});

describe('cosValidation autonomous-job data inputs', () => {
  it('accepts registered ids, de-duplicates them, and preserves an explicit clear', () => {
    expect(createCosJobSchema.parse({
      name: 'j',
      dataInputs: ['project-goals', 'open-issues', 'project-goals'],
    }).dataInputs).toEqual(['project-goals', 'open-issues']);
    expect(updateCosJobSchema.parse({ dataInputs: [] }).dataInputs).toEqual([]);
    expect(updateCosJobSchema.parse({}).dataInputs).toBeUndefined();
  });

  it('rejects unknown input ids', () => {
    expect(createCosJobSchema.safeParse({ name: 'j', dataInputs: ['unknown-source'] }).success).toBe(false);
  });
});

describe('cosValidation job taskMetadata.worktreeChangesExpected (#3102)', () => {
  it('accepts the flag and preserves an explicit false (schema parity with the sanitizer)', () => {
    // Zod strips undeclared keys, so an unlisted flag would be silently dropped
    // from a job's taskMetadata — the opt-out has to be declared here too.
    const parsed = createCosJobSchema.parse({
      name: 'j',
      taskMetadata: { useWorktree: true, worktreeChangesExpected: false },
    });
    expect(parsed.taskMetadata).toEqual({ useWorktree: true, worktreeChangesExpected: false });
    expect(createCosJobSchema.safeParse({ name: 'j', taskMetadata: { worktreeChangesExpected: 'nope' } }).success)
      .toBe(false);
  });
});

describe('cosValidation job taskMetadata.noChangeSuccess (#5074)', () => {
  it('accepts the verified no-change marker and rejects non-boolean values', () => {
    const parsed = createCosJobSchema.parse({
      name: 'catalog audit',
      taskMetadata: { useWorktree: true, noChangeSuccess: true },
    });
    expect(parsed.taskMetadata).toEqual({ useWorktree: true, noChangeSuccess: true });
    expect(createCosJobSchema.safeParse({ name: 'catalog audit', taskMetadata: { noChangeSuccess: 'yes' } }).success)
      .toBe(false);
  });

  it('keeps the marker available to app task-type override sanitization', () => {
    expect(sanitizeTaskMetadata({ noChangeSuccess: true })).toEqual({ noChangeSuccess: true });
    expect(sanitizeTaskMetadata({ noChangeSuccess: false })).toEqual({ noChangeSuccess: false });
    expect(sanitizeTaskMetadata({ noChangeSuccess: 'true' })).toBeNull();
  });
});

describe('cosValidation task metadata claimFlow marker', () => {
  it('sanitizes the claim lifecycle marker as a boolean', () => {
    expect(sanitizeTaskMetadata({ claimFlow: true })).toEqual({ claimFlow: true });
    expect(sanitizeTaskMetadata({ claimFlow: false })).toEqual({ claimFlow: false });
    expect(sanitizeTaskMetadata({ claimFlow: 'true' })).toBeNull();
  });
});

describe('cosValidation quick-template deliverable posture (#3651)', () => {
  it('taskTemplateSettingsSchema accepts worktreeChangesExpected (the block is .strict())', () => {
    // taskTemplates.js copies the slashdo catalog posture onto each built-in
    // template verbatim; a user saving such a template back would 400 if the
    // strict settings block didn't declare the key.
    const parsed = taskTemplateSettingsSchema.parse({ useWorktree: false, openPR: false, simplify: false, worktreeChangesExpected: false });
    expect(parsed).toEqual({ useWorktree: false, openPR: false, simplify: false, worktreeChangesExpected: false });
    expect(taskTemplateSettingsSchema.safeParse({ worktreeChangesExpected: true }).success).toBe(true);
    expect(taskTemplateSettingsSchema.safeParse({ worktreeChangesExpected: 'nope' }).success).toBe(false);
    expect(taskTemplateSettingsSchema.safeParse({ bogus: true }).success).toBe(false);
  });

  it('create-task accepts the boolean and the form-encoded string forms', () => {
    expect(createCosTaskSchema.parse({ description: 'x', worktreeChangesExpected: false }).worktreeChangesExpected).toBe(false);
    expect(createCosTaskSchema.parse({ description: 'x', worktreeChangesExpected: true }).worktreeChangesExpected).toBe(true);
    expect(createCosTaskSchema.parse({ description: 'x', worktreeChangesExpected: 'false' }).worktreeChangesExpected).toBe(false);
    expect(createCosTaskSchema.parse({ description: 'x', worktreeChangesExpected: 'true' }).worktreeChangesExpected).toBe(true);
    // Absent must stay absent — cosTaskStore only stamps metadata on a strict
    // boolean, so "no opinion" has to survive as undefined.
    expect(createCosTaskSchema.parse({ description: 'x' }).worktreeChangesExpected).toBeUndefined();
    expect(createCosTaskSchema.safeParse({ description: 'x', worktreeChangesExpected: 'nope' }).success).toBe(false);
  });
});

describe('cosValidation plan-only task mode', () => {
  it('accepts boolean and form-encoded planOnly values while preserving absence', () => {
    expect(createCosTaskSchema.parse({ description: 'x', planOnly: true }).planOnly).toBe(true);
    expect(createCosTaskSchema.parse({ description: 'x', planOnly: 'false' }).planOnly).toBe(false);
    expect(createCosTaskSchema.parse({ description: 'x' }).planOnly).toBeUndefined();
    expect(createCosTaskSchema.safeParse({ description: 'x', planOnly: 'maybe' }).success).toBe(false);
  });

});

describe('cosValidation non-worktree completion choice', () => {
  it('accepts the supported completion choices and preserves them through metadata sanitization', () => {
    expect(createCosTaskSchema.parse({ description: 'x', whenDone: 'commit-push' }).whenDone).toBe('commit-push');
    expect(createCosTaskSchema.parse({ description: 'x', whenDone: 'leave-uncommitted' }).whenDone).toBe('leave-uncommitted');
    expect(createCosTaskSchema.safeParse({ description: 'x', whenDone: 'later' }).success).toBe(false);
    expect(sanitizeTaskMetadata({ whenDone: 'commit-push' })).toEqual({ whenDone: 'commit-push' });
    expect(sanitizeTaskMetadata({ whenDone: 'later' })).toBeNull();
  });
});

describe('createCosTaskSchema isInvestigation (#6043)', () => {
  it('survives validation instead of being stripped, in both the boolean and form-string shapes', () => {
    expect(createCosTaskSchema.parse({ description: 'x', isInvestigation: true }).isInvestigation).toBe(true);
    expect(createCosTaskSchema.parse({ description: 'x', isInvestigation: 'true' }).isInvestigation).toBe(true);
    expect(createCosTaskSchema.parse({ description: 'x', isInvestigation: false }).isInvestigation).toBe(false);
    expect(createCosTaskSchema.parse({ description: 'x', isInvestigation: 'false' }).isInvestigation).toBe(false);
  });

  it('is absent by default, so an ordinary task stays outside the investigation machinery', () => {
    expect(createCosTaskSchema.parse({ description: 'x' }).isInvestigation).toBeUndefined();
  });

  it('rejects a non-boolean rather than coercing a truthy string into the marker', () => {
    expect(createCosTaskSchema.safeParse({ description: 'x', isInvestigation: 'yes' }).success).toBe(false);
  });

  it('never accepts a client-supplied fingerprint — the server derives it', () => {
    const parsed = createCosTaskSchema.parse({
      description: 'x',
      isInvestigation: true,
      investigationFingerprint: 'auth-error:provider-failure:Example CLI',
    });
    expect(parsed).not.toHaveProperty('investigationFingerprint');
  });
});

describe('cosValidation job cadence (#6375)', () => {
  it('accepts every legal cadence on create', () => {
    for (const interval of JOB_INTERVAL_VALUES) {
      expect(createCosJobSchema.safeParse({ name: 'j', interval }).success, interval).toBe(true);
    }
  });

  it('rejects a cadence outside the vocabulary on create and update', () => {
    // Before this enum, `interval` was a bare z.string(): a typo reached disk
    // and resolveIntervalMs's `default: DAY` silently rescheduled it daily.
    expect(createCosJobSchema.safeParse({ name: 'j', interval: 'dailyy' }).success).toBe(false);
    expect(updateCosJobSchema.safeParse({ interval: 'dailyy' }).success).toBe(false);
  });

  it('accepts the on-demand cadence without an intervalMs', () => {
    const parsed = createCosJobSchema.parse({ name: 'j', interval: ON_DEMAND_INTERVAL });
    expect(parsed.interval).toBe(ON_DEMAND_INTERVAL);
    expect(parsed.intervalMs).toBeUndefined();
  });

  it('still leaves the cadence optional so an unrelated PATCH does not have to send one', () => {
    expect(updateCosJobSchema.safeParse({ enabled: false }).success).toBe(true);
  });
});

describe('cosValidation job shell-only fields cleared on an agent job', () => {
  // The jobs UI emits `command: null` / `triggerAction: null` for any job saved
  // as an AI-agent type, so a nullable-hostile schema 400'd every edit with
  // "expected string, received null" on both keys.
  it('accepts null command and triggerAction on create and update', () => {
    const created = createCosJobSchema.parse({ name: 'j', type: 'agent', command: null, triggerAction: null });
    expect(created.command).toBeNull();
    expect(created.triggerAction).toBeNull();

    const updated = updateCosJobSchema.parse({ command: null, triggerAction: null });
    expect(updated.command).toBeNull();
    expect(updated.triggerAction).toBeNull();
  });

  it('still drops an empty triggerAction so a PUT preserves the stored action', () => {
    expect(updateCosJobSchema.parse({ triggerAction: '' }).triggerAction).toBeUndefined();
  });

  it('still rejects a non-string command', () => {
    expect(updateCosJobSchema.safeParse({ command: 42 }).success).toBe(false);
    expect(updateCosJobSchema.safeParse({ triggerAction: 42 }).success).toBe(false);
  });
});

describe('scheduled slashdo metadata', () => {
  it('preserves the validated command and exact reviewer arguments through sanitization', () => {
    const metadata = { slashdoCommand: 'release', slashdoArgs: '--review-with codex[gpt-6-astra]~opt~max=1~effort=low' };
    expect(sanitizeTaskMetadata(metadata)).toEqual(metadata);
    expect(sanitizeTaskMetadata({ slashdoCommand: '../../release', slashdoArgs: 42 })).toBeNull();
    expect(sanitizeTaskMetadata({ slashdoArgs: 'x'.repeat(4001) })).toBeNull();
  });
});

describe('cosValidation task status/priority vocabulary (#7239)', () => {
  // A value TASKS.md cannot represent used to be a 200 that irreversibly deleted
  // the task and its prompt payload on the next full-file rewrite. The store now
  // repairs rather than drops, but the request still belongs at the boundary as a
  // 400 — and the vocabularies must come from the format, not a local copy.
  it('accepts every representable priority on create and update, in any case', () => {
    for (const priority of TASK_PRIORITY_VALUES) {
      expect(createCosTaskSchema.parse({ description: 'x', priority: priority.toLowerCase() }).priority).toBe(priority);
      expect(updateCosTaskSchema.parse({ priority: ` ${priority} ` }).priority).toBe(priority);
    }
  });

  it('accepts every representable status on update, in any case', () => {
    for (const status of TASK_STATUS_VALUES) {
      expect(updateCosTaskSchema.parse({ status: status.toUpperCase() }).status).toBe(status);
    }
  });

  it('rejects a priority or status outside the vocabulary', () => {
    expect(createCosTaskSchema.safeParse({ description: 'x', priority: 'URGENT' }).success).toBe(false);
    // A trailing space used to survive `.toUpperCase()` and reach the store.
    expect(createCosTaskSchema.safeParse({ description: 'x', priority: 'urgent ' }).success).toBe(false);
    expect(updateCosTaskSchema.safeParse({ priority: 'URGENT' }).success).toBe(false);
    expect(updateCosTaskSchema.safeParse({ status: 'done' }).success).toBe(false);
    expect(updateCosTaskSchema.safeParse({ status: 'archived' }).success).toBe(false);
  });

  it("treats the form's empty selection as absent, not as a rejection", () => {
    // Same shape the effort field asserts above: the route gates on `!== undefined`,
    // so an undefined-valued key is absent as far as the store is concerned.
    expect(createCosTaskSchema.parse({ description: 'x', priority: '' }).priority).toBeUndefined();
    expect(updateCosTaskSchema.parse({ status: '' }).status).toBeUndefined();
  });
});

describe('sanitizeTaskMetadata table-driven gates', () => {
  it('keeps boolean reviewerApplies and enum prCompletion, drops mistyped values', () => {
    expect(sanitizeTaskMetadata({ reviewerApplies: true, prCompletion: 'review-then-merge' })).toEqual({ reviewerApplies: true, prCompletion: 'review-then-merge' });
    expect(sanitizeTaskMetadata({ reviewerApplies: 'yes', prCompletion: true })).toBeNull();
  });

  it('ignores inherited keys and out-of-range integers', () => {
    const inherited = Object.create({ whenDone: 'commit-push', swarmCount: 4 });
    expect(sanitizeTaskMetadata(inherited)).toBeNull();
    expect(sanitizeTaskMetadata({ swarmCount: 0, issueMinAgeMinutes: 1441 })).toEqual({ swarmCount: 0 });
    expect(sanitizeTaskMetadata({ swarmCount: 1 })).toBeNull();
  });

  it('skips non-string reviewers and dedupes aliases', () => {
    expect(sanitizeTaskMetadata({ reviewers: [{}, 7, null, 'claude', 'claude'] })).toEqual({ reviewers: ['claude'] });
  });
});

describe('codeReviewSettingsSchema goalFidelity normalization (#23750)', () => {
  const parse = goalFidelity => codeReviewSettingsSchema.parse({ goalFidelity }).goalFidelity;

  it('keeps a valid backend-keyed model and effort', () => {
    expect(parse({ backend: 'ollama', model: ' qwen2.5:7b ', effort: 'HIGH' }))
      .toMatchObject({ backend: 'ollama', model: 'qwen2.5:7b', effort: 'high' });
  });

  it('clears an empty model and an effort outside the backend ladder', () => {
    const result = parse({ backend: 'ollama', model: '', effort: 'bogus' });
    expect(result.model).toBeUndefined();
    expect(result.effort).toBeUndefined();
    expect(result.backend).toBe('ollama');
  });

  it('clears a model that carries forbidden characters', () => {
    expect(parse({ backend: 'lmstudio', model: 'a,b' }).model).toBeUndefined();
  });

  it('checks effort against the generic ladder when no backend is pinned', () => {
    expect(parse({ effort: 'medium' }).effort).toBe('medium');
    expect(parse({ effort: 'nonsense' }).effort).toBeUndefined();
  });

  it('still rejects unknown goalFidelity keys', () => {
    expect(codeReviewSettingsSchema.safeParse({ goalFidelity: { bogus: 1 } }).success).toBe(false);
  });
});

describe('audit metadata contract (#24549)', () => {
  const invalid = [
    { auditWorkflow: 'extended-v1' },
    { auditDepth: 'quick', auditWorkflow: 'extended-v1' },
    { auditDepth: 'deep', auditWorkflow: 'bogus' },
    { auditDepth: 'deep', deepAuditId: 'old-checkpoint' },
    { auditDepth: 'deep', auditWorkflow: 'extended-v1', deepAuditId: 'old-checkpoint' },
  ];
  it.each(invalid)('sanitizeTaskMetadata returns null without throwing for %j', (meta) => {
    expect(sanitizeTaskMetadata(meta)).toBeNull();
  });
  it.each(invalid)('job schemas reject %j', (taskMetadata) => {
    const base = { name: 'j', taskMetadata };
    expect(createCosJobSchema.safeParse(base).success).toBe(false);
    expect(updateCosJobSchema.safeParse({ taskMetadata }).success).toBe(false);
  });
  it.each([{ auditDepth: 'deep', auditWorkflow: 'extended-v1' }, { auditDepth: 'deep' }, { auditDepth: 'quick' }])('accepts valid %j', (meta) => {
    expect(sanitizeTaskMetadata(meta)).toMatchObject(meta);
    expect(createCosJobSchema.safeParse({ name: 'j', taskMetadata: meta }).success).toBe(true);
  });
});
