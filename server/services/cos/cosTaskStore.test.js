import { describe, it, expect, vi } from 'vitest';
import {
  mock,
  firstLine,
  getUserTasks,
  getCosTasks,
  getTaskById,
  addTask,
  updateTask,
  reviveBlockedTask,
  getTaskPrompt,
  stored,
  seed,
} from './cosTaskStore.testFixtures.js';
import { isScheduledClaimTask } from '../../lib/cos/scheduledClaimCpuAdmission.js';
import { findScheduledClaimBatchById } from './cosTaskStore.js';
import { PRIORITY_VALUES } from '../../lib/taskParser.js';

describe('cosTaskStore.firstLine', () => {
  it('returns the first non-empty trimmed line', () => {
    expect(firstLine('hello\nworld')).toBe('hello');
    expect(firstLine('\n\n  first  \nsecond')).toBe('first');
    expect(firstLine('single')).toBe('single');
  });

  it('returns empty string for null/undefined/empty input', () => {
    expect(firstLine(null)).toBe('');
    expect(firstLine(undefined)).toBe('');
    expect(firstLine('')).toBe('');
    expect(firstLine('\n\n\n')).toBe('');
  });
});

describe('cosTaskStore.addTask', () => {
  it('generates a prefixed id, default MEDIUM priority, and emits tasks:changed', async () => {
    const task = await addTask({ description: 'plain' }, 'user');
    expect(task.id.startsWith('task-')).toBe(true);
    expect(task.priority).toBe('MEDIUM');
    expect(task.priorityValue).toBe(PRIORITY_VALUES.MEDIUM);
    expect(task.status).toBe('pending');
    expect(mock.events.some(e => e.name === 'tasks:changed' && e.payload.action === 'added' && e.payload.type === 'user')).toBe(true);
  });

  it('keeps the existing task list intact and surfaces the error when the save fails', async () => {
    await addTask({ description: 'survivor', id: 'task-survivor' }, 'user');
    mock.writeFailure = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    await expect(addTask({ description: 'lost write', id: 'task-lost' }, 'user')).rejects.toThrow('ENOSPC');
    mock.writeFailure = null;
    expect((await getUserTasks()).tasks.map(t => t.id)).toEqual(['task-survivor']);
  });

  it('persists the no-change success marker for an autonomous audit', async () => {
    const created = await addTask({
      description: 'Audit shipped catalogs',
      id: 'catalog-audit-task',
      autonomousJob: true,
      jobId: 'job-refresh-cli-provider-catalogs',
      noChangeSuccess: true,
    }, 'internal');

    expect(created.metadata.noChangeSuccess).toBe(true);
    const reloaded = (await getTaskById(created.id)).metadata.noChangeSuccess;
    expect(reloaded === true || reloaded === 'true').toBe(true);
  });

  it('preserves a trusted metadata seed for replacement task contracts', async () => {
    const issueWatcher = {
      repoFullName: 'example/example',
      issueComments: [],
      pullRequests: [{ number: 7, headSha: 'a'.repeat(40) }],
    };
    const created = await addTask({
      id: 'task-metadata-seed',
      description: 'resume PR review',
      metadata: { analysisType: 'pr-reviewer', issueWatcher },
    }, 'internal');

    expect(created.metadata).toMatchObject({ analysisType: 'pr-reviewer', issueWatcher });
    expect((await getTaskById(created.id)).metadata).toMatchObject({ analysisType: 'pr-reviewer', issueWatcher });
  });

  it('marks explicitly dispatched tasks so the scheduler does not race their spawn', async () => {
    const task = await addTask({ description: 'run this now' }, 'internal', { suppressDequeue: true });
    const change = mock.events.find(e => e.name === 'tasks:changed' && e.payload.task?.id === task.id);

    expect(change.payload).toMatchObject({
      type: 'internal',
      action: 'added',
      suppressDequeue: true
    });
  });

  describe('targeted instance pin (#4520)', () => {
    it('persists targetInstanceId and round-trips it through markdown', async () => {
      const created = await addTask({ description: 'gpu work', id: 'task-pin', targetInstanceId: 'instance-bbbb' }, 'user');
      expect(created.metadata.targetInstanceId).toBe('instance-bbbb');
      expect((await getTaskById('task-pin')).metadata.targetInstanceId).toBe('instance-bbbb');
    });

    it('omits the key entirely when unpinned, so the default stays opportunistic', async () => {
      const created = await addTask({ description: 'anywhere', id: 'task-nopin' }, 'user');
      expect('targetInstanceId' in created.metadata).toBe(false);
    });

    it('treats a blank pin as unpinned rather than a target nothing can match', async () => {
      const created = await addTask({ description: 'blank', id: 'task-blankpin', targetInstanceId: '   ' }, 'user');
      expect('targetInstanceId' in created.metadata).toBe(false);
    });

    it('clears the pin when an update passes it as undefined', async () => {
      await addTask({ description: 'repin', id: 'task-repin', targetInstanceId: 'instance-bbbb' }, 'user');
      const cleared = await updateTask('task-repin', { metadata: { targetInstanceId: undefined } }, 'user');
      expect('targetInstanceId' in cleared.metadata).toBe(false);
      expect((await getTaskById('task-repin')).metadata.targetInstanceId).toBeUndefined();
    });
  });

  describe('prompt / context split (#4153)', () => {
    const AGENT_BODY = 'Improve Example App\n\n## Phase 1\nRead PLAN.md.';

    it('routes a multi-line context payload to metadata.prompt and round-trips it through markdown', async () => {
      const created = await addTask({ description: 'Improve Example App', id: 'task-split', context: AGENT_BODY }, 'user');
      expect(created.metadata.prompt).toBe(AGENT_BODY);
      expect(created.metadata.context).toBeUndefined();
      const reloaded = await getTaskById('task-split');
      expect(reloaded.metadata.prompt).toBe(AGENT_BODY);
      expect(reloaded.metadata.context).toBeUndefined();
    });

    it('stores a raw multiline description as written, without synthesizing metadata.prompt', async () => {
      const fullPrompt = 'Scheduled review\n\n## Preloaded task data\nCurrent snapshot.';
      const created = await addTask({
        id: 'sys-scheduled-prompt',
        status: 'pending',
        priority: 'MEDIUM',
        priorityValue: 2,
        description: fullPrompt,
        metadata: { autonomousJob: true, jobId: 'job-example' },
        section: 'pending',
      }, 'internal', { raw: true });
      expect(created.description).toBe(fullPrompt);
      expect(created.metadata.prompt).toBeUndefined();
      const reloaded = await getTaskById('sys-scheduled-prompt');
      expect(reloaded.description).toBe(fullPrompt);
      expect(reloaded.metadata.prompt).toBeUndefined();
      expect(getTaskPrompt(reloaded)).toBeNull();
    });

    it('keeps a multiline raw description as the prompt and the context as a note when both are multi-line', async () => {
      // The pr-reviewer generator hands over the stage instructions as the
      // description and the security-scan summary as a multi-line context note.
      // Reclassifying the note first made it the "explicit" prompt and dropped
      // the instructions, so Stage 2 ran with no gate rules and no output contract.
      const stagePrompt = '[Improvement: Example] PR Eligibility Gate (Stage 2)\n\n## Gate\n\nReturn JSON only.';
      const scanNote = 'Security scan status: passed.\nReviewed 1 external pull request.';
      const created = await addTask({
        id: 'sys-stage-with-note',
        status: 'pending',
        priority: 'MEDIUM',
        priorityValue: 2,
        description: stagePrompt,
        metadata: { context: scanNote },
        section: 'pending',
      }, 'internal', { raw: true });
      expect(created.description).toBe(stagePrompt);
      expect(created.metadata.prompt).toBeUndefined();
      expect(created.metadata.context).toBe(scanNote);
      const reloaded = await getTaskById('sys-stage-with-note');
      expect(reloaded.description).toBe(stagePrompt);
      expect(reloaded.metadata.prompt).toBeUndefined();
      expect(reloaded.metadata.context).toBe(scanNote);
    });

    it('preserves an explicitly empty prompt alongside a multiline raw description', async () => {
      const created = await addTask({
        id: 'sys-cleared-scheduled-prompt',
        status: 'pending',
        priority: 'MEDIUM',
        priorityValue: 2,
        description: 'Scheduled review\n\nFallback body',
        metadata: { prompt: '' },
        section: 'pending',
      }, 'internal', { raw: true });
      expect(created.description).toBe('Scheduled review\n\nFallback body');
      expect(created.metadata).toHaveProperty('prompt', '');
    });

    it('keeps both a multi-line description and a producer-written prompt as given', async () => {
      const producerPrompt = 'Custom agent instructions for Example App';
      const fullDescription = 'Audit task\n\nThis is the task body\nthat should be ignored.';
      const created = await addTask({
        id: 'task-producer-prompt-wins',
        status: 'pending',
        priority: 'MEDIUM',
        priorityValue: 2,
        description: fullDescription,
        metadata: { prompt: producerPrompt },
        section: 'pending',
      }, 'internal', { raw: true });
      expect(created.description).toBe(fullDescription);
      expect(created.metadata.prompt).toBe(producerPrompt);
      const reloaded = await getTaskById('task-producer-prompt-wins');
      expect(reloaded.description).toBe(fullDescription);
      expect(reloaded.metadata.prompt).toBe(producerPrompt);
    });

    it('leaves a one-line human note on metadata.context', async () => {
      const created = await addTask({ description: 'job', id: 'task-note', context: 'Manually triggered job: nightly' }, 'user');
      expect(created.metadata.context).toBe('Manually triggered job: nightly');
      expect(created.metadata.prompt).toBeUndefined();
    });

    it('preserves autonomous-job markers for manual triggers', async () => {
      const created = await addTask({
        description: 'manual scheduled job',
        id: 'task-manual-job',
        autonomousJob: true,
        jobId: 'job-example'
      }, 'internal');

      expect(created.metadata).toMatchObject({ autonomousJob: true, jobId: 'job-example' });
      const reloaded = await getTaskById('task-manual-job');
      expect(reloaded.metadata.autonomousJob === true || reloaded.metadata.autonomousJob === 'true').toBe(true);
      expect(reloaded.metadata.jobId).toBe('job-example');
    });

    it('round-trips OpenCode Ollama generation controls, including thinking off', async () => {
      const created = await addTask({
        description: 'local task', id: 'task-opencode', effort: 'high', temperature: 0.25, thinking: false,
      }, 'user');
      expect(created.metadata).toMatchObject({ effort: 'high', temperature: 0.25, thinking: false });
      const reloaded = await getTaskById('task-opencode');
      expect(reloaded.metadata).toMatchObject({ effort: 'high', temperature: 0.25, thinking: false });
    });

    it('accepts an explicit prompt alongside a note and never re-classifies it', async () => {
      const created = await addTask(
        { description: 'claim', id: 'task-explicit', prompt: AGENT_BODY, context: 'one-line note' },
        'user'
      );
      expect(created.metadata.prompt).toBe(AGENT_BODY);
      expect(created.metadata.context).toBe('one-line note');
    });

    it('preserves an explicitly cleared prompt alongside a note', async () => {
      const created = await addTask(
        { description: 'claim', id: 'task-empty-prompt', prompt: '', context: 'one-line note' },
        'user'
      );
      expect(created.metadata).toHaveProperty('prompt', '');
      expect(created.metadata.context).toBe('one-line note');

      const reloaded = await getTaskById('task-empty-prompt');
      expect(reloaded.metadata).toHaveProperty('prompt', '');
      expect(reloaded.metadata.context).toBe('one-line note');
    });

    // The generator, the reference-watch filer and the repo-study filer all queue
    // pre-built (raw) tasks carrying the same multi-thousand-character body.
    it('classifies a raw pre-built task too, without mutating the caller object', async () => {
      const raw = {
        id: 'sys-raw',
        status: 'pending',
        priority: 'LOW',
        priorityValue: 1,
        description: 'Improve Example App',
        autoApproved: true,
        metadata: { context: AGENT_BODY, app: 'a1' },
        section: 'pending',
      };
      const created = await addTask(raw, 'internal', { raw: true });
      expect(created.metadata.prompt).toBe(AGENT_BODY);
      expect(created.metadata.context).toBeUndefined();
      expect(created.metadata.app).toBe('a1');
      expect(raw.metadata.context).toBe(AGENT_BODY); // caller's object untouched
    });

    // The task editor's textarea is seeded from the NOTE; re-classifying a
    // multi-line edit of it would silently overwrite the task's real prompt.
    it('does NOT re-classify on update — a multi-line note edit stays a note', async () => {
      await addTask({ description: 'claim', id: 'task-edit', prompt: AGENT_BODY, context: 'note' }, 'user');
      const updated = await updateTask('task-edit', { context: 'note\nsecond line' }, 'user');
      expect(updated.metadata.context).toBe('note\nsecond line');
      expect(updated.metadata.prompt).toBe(AGENT_BODY);
    });

    // The task editor renders the description as an AutoSizeTextarea, so Enter
    // and paste put newlines into the ordinary edit path. The stored form keeps
    // them (#16407), so an edit reads back exactly as saved and the prompt and
    // note are not touched.
    const MULTILINE_DESCRIPTION = [
      'Fix the login flow',
      'Also update:',
      '  - app: other-app',
      '  - provider: openai',
      '- [ ] #task-999 | HIGH | phantom task',
    ].join('\n');

    it('stores a multi-line description edit as written without touching prompt, note or execution metadata', async () => {
      await addTask(
        { description: 'Fix the login flow', id: 'task-multiline-desc', app: 'my-app', provider: 'claude', context: 'note' },
        'user'
      );
      const updated = await updateTask('task-multiline-desc', { description: MULTILINE_DESCRIPTION }, 'user');
      expect(updated.description).toBe(MULTILINE_DESCRIPTION);

      const { tasks } = await getUserTasks();
      expect(tasks).toHaveLength(1);
      expect(tasks[0].description).toBe(MULTILINE_DESCRIPTION);
      expect(tasks[0].metadata.app).toBe('my-app');
      expect(tasks[0].metadata.provider).toBe('claude');
      expect(tasks[0].metadata.context).toBe('note');
      expect(tasks[0].metadata.prompt).toBeUndefined();
    });

    it('leaves an existing prompt and note unchanged when a multi-line description is saved, however often', async () => {
      await addTask(
        { description: 'claim', id: 'task-desc-with-prompt', prompt: AGENT_BODY, context: 'note' },
        'user'
      );
      await updateTask('task-desc-with-prompt', { description: MULTILINE_DESCRIPTION }, 'user');
      const again = await updateTask('task-desc-with-prompt', { description: MULTILINE_DESCRIPTION }, 'user');

      expect(again.description).toBe(MULTILINE_DESCRIPTION);
      expect(again.metadata.prompt).toBe(AGENT_BODY);
      expect(again.metadata.context).toBe('note');
      expect((await getUserTasks()).tasks).toHaveLength(1);
    });

    it('stores a multi-line description from addTask as written and dedups on its first line', async () => {
      const created = await addTask({ description: 'Fix login\nsecond line', id: 'task-ml-add' }, 'user');
      expect(created.description).toBe('Fix login\nsecond line');
      expect(created.metadata.prompt).toBeUndefined();
      const dup = await addTask({ description: 'fix login\na different body' }, 'user');
      expect(dup).toMatchObject({ id: created.id, duplicate: true });
      expect(await stored('user')).toEqual([expect.objectContaining({ id: created.id, description: created.description })]);
    });

    it('leaves a single-line description edit untouched', async () => {
      await addTask({ description: 'claim', id: 'task-desc-single', context: 'note' }, 'user');
      const updated = await updateTask('task-desc-single', { description: 'renamed' }, 'user');
      expect(updated.description).toBe('renamed');
      expect(updated.metadata.prompt).toBeUndefined();
      expect(updated.metadata.context).toBe('note');
    });

    it('treats prompt as a legacy direct field on update (edit stamp + clear)', async () => {
      const T0 = Date.parse('2026-08-15T00:00:00.000Z');
      const T1 = Date.parse('2026-08-15T06:00:00.000Z');
      await addTask({ description: 'claim', id: 'task-prompt-edit', prompt: AGENT_BODY }, 'user', { now: T0 });
      const edited = await updateTask('task-prompt-edit', { prompt: 'rewritten\nbody' }, 'user', { now: T1 });
      expect(edited.metadata.prompt).toBe('rewritten\nbody');
      expect(edited.metadata.updatedAt).toBe(new Date(T1).toISOString());
      const cleared = await updateTask('task-prompt-edit', { prompt: '' }, 'user');
      expect(cleared.metadata.prompt).toBe('');
    });
  });

  it('persists structured auto-fix diagnostics into metadata and round-trips them through markdown (#2328)', async () => {
    const diagnostics = {
      triggerEvent: 'AI_PROVIDER_EXECUTION_FAILED',
      target: 'Claude Code CLI (opus)',
      errorType: 'rate-limit',
      category: 'rate-limit',
      tier: 3,
      fixStrategy: 'constrained-agent-retry',
      failureReason: 'HTTP 429 from provider',
    };
    const created = await addTask(
      { description: 'Investigate AI provider failure', approvalRequired: true, diagnostics },
      'internal'
    );
    // Attached to the returned task's metadata (not silently dropped).
    expect(created.metadata.diagnostics).toEqual(diagnostics);
    // Survives the markdown serialize → parse round-trip via the JSON sentinel.
    const { tasks } = await getCosTasks();
    const reloaded = tasks.find(t => t.id === created.id);
    expect(reloaded.metadata.diagnostics).toEqual(diagnostics);
  });

  it('persists the investigation guard markers into metadata and round-trips them through markdown (#2615)', async () => {
    const created = await addTask({
      description: '[Auto] Investigate agent failure: agent exited during startup',
      approvalRequired: true,
      isInvestigation: true,
      investigationFingerprint: 'startup-failure:user:none',
      affectedTasks: ['task-abc']
    }, 'internal');
    expect(created.metadata.isInvestigation).toBe(true);
    expect(created.metadata.investigationFingerprint).toBe('startup-failure:user:none');
    expect(created.metadata.affectedTasks).toEqual(['task-abc']);
    // Survives the markdown serialize → parse round-trip: the colon-bearing
    // fingerprint stays intact (parser splits on the FIRST colon only), the
    // boolean marker comes back as the string 'true' (isTruthyMeta territory),
    // and the affectedTasks array round-trips via the JSON sentinel.
    const { tasks } = await getCosTasks();
    const reloaded = tasks.find(t => t.id === created.id);
    expect(reloaded.metadata.investigationFingerprint).toBe('startup-failure:user:none');
    expect(reloaded.metadata.isInvestigation === true || reloaded.metadata.isInvestigation === 'true').toBe(true);
    expect(reloaded.metadata.affectedTasks).toEqual(['task-abc']);
  });

  it('persists a slashdo workflow as the BARE command name, never a rendered invocation (#3089)', async () => {
    const created = await addTask({ description: 'Plan the widget API', slashdoCommand: 'plan-task' }, 'user');
    expect(created.metadata.slashdoCommand).toBe('plan-task');
    // A literal `/do:plan-task` frozen in at form time would be Claude-only —
    // the provider select defaults to Auto, so the invocation shape must stay
    // unresolved until the scheduler picks one.
    expect(created.description).not.toContain('/do:');
    expect(JSON.stringify(created.metadata)).not.toContain('/do:');

    const { tasks } = await getUserTasks();
    expect(tasks.find(t => t.id === created.id).metadata.slashdoCommand).toBe('plan-task');
  });

  it('normalizes plan-only tasks to the issue-filing, no-delivery posture', async () => {
    const created = await addTask({
      description: 'Plan the widget API',
      planOnly: true,
      slashdoCommand: 'review',
      slashdoArgs: '--label plan',
      createJiraTicket: true,
      useWorktree: true,
      openPR: true,
      simplify: true,
      reviewLoop: true,
      reviewers: ['codex'],
      worktreeChangesExpected: true,
    }, 'user');

    expect(created.metadata).toMatchObject({
      planOnly: true,
      slashdoCommand: 'plan-task',
      slashdoArgs: '--yes',
      readOnly: true,
      noCodeOutput: true,
      useWorktree: false,
      openPR: false,
      simplify: false,
      reviewLoop: false,
      worktreeChangesExpected: false,
    });
    expect(created.metadata.createJiraTicket).toBeUndefined();
    expect(created.metadata.prCompletion).toBeUndefined();
    expect(created.metadata.reviewers).toBeUndefined();

    const { tasks } = await getUserTasks();
    expect(tasks.find(t => t.id === created.id).metadata.slashdoCommand).toBe('plan-task');
  });

  it('persists a pinned claim target through the task markdown round-trip', async () => {
    const created = await addTask({
      description: 'Claim GitHub issue 42 for Example App',
      app: 'example-app',
      claimTarget: '42'
    }, 'user');

    expect(created.metadata.claimTarget).toBe('42');
    const { tasks } = await getUserTasks();
    expect(tasks.find(t => t.id === created.id).metadata.claimTarget).toBe('42');
  });

  it('persists a manual claim swarm count through the task markdown round-trip', async () => {
    const created = await addTask({
      description: 'Claim twelve independent GitHub issues for Example App',
      app: 'example-app',
      swarmCount: 12,
    }, 'user');

    expect(created.metadata.swarmCount).toBe(12);
    const { tasks } = await getUserTasks();
    // Scalar task metadata parses from markdown as text; the lifecycle resolver
    // normalizes it with Number() before applying the bounded thread override.
    expect(Number(tasks.find(t => t.id === created.id).metadata.swarmCount)).toBe(12);
  });

  it('drops an out-of-range manual claim swarm count', async () => {
    const created = await addTask({ description: 'Invalid claim swarm', swarmCount: 13 }, 'user');
    expect(created.metadata.swarmCount).toBeUndefined();
  });

  it('persists malware scan report ownership through the task markdown round-trip', async () => {
    const malwareScan = { linkId: 'a3d2c4e8-810a-4d1a-8ab1-94d3e0a13f8d', reportId: 'b38bdf75-3fe2-498c-9c36-7d512dc078d1' };
    const created = await addTask({ description: 'Malware scan: example/repo', malwareScan }, 'user');
    expect(created.metadata.malwareScan).toEqual(malwareScan);

    const { tasks } = await getUserTasks();
    expect(tasks.find(t => t.id === created.id).metadata.malwareScan).toEqual(malwareScan);
  });

  it('omits slashdo metadata when no workflow is pinned', async () => {
    const created = await addTask({ description: 'ordinary prose task' }, 'user');
    expect(created.metadata.slashdoCommand).toBeUndefined();
    expect(created.metadata.slashdoArgs).toBeUndefined();
  });

  it('omits investigation guard metadata when not supplied', async () => {
    const created = await addTask({ description: 'ordinary task' }, 'user');
    expect(created.metadata.isInvestigation).toBeUndefined();
    expect(created.metadata.investigationFingerprint).toBeUndefined();
  });

  it('persists the whole quota-burn provenance block and omits it for every other task', async () => {
    // `metadata` is an allowlist, so an unlisted key is silently dropped — and a
    // dropped `quotaBurnFamily` makes the queued burn indistinguishable from any
    // other system task at the cooldown gate and the completion continuation.
    // Every field of the block reaches disk together (#6406): mapping them one
    // at a time is how `quotaBurnRequestId` came to reach disk on the raw path
    // only, so the two burn lanes carried different provenance.
    const burn = await addTask(
      {
        description: '[Quota burn: agy] Perf',
        app: 'portos',
        quotaBurnFamily: 'agy',
        quotaBurnLimitingResetAt: 1700000000000,
        quotaBurnStepId: 'step-1',
        quotaBurnRequestId: 'demand-7',
      },
      'internal',
    );
    expect(burn.metadata).toMatchObject({
      quotaBurnFamily: 'agy',
      quotaBurnLimitingResetAt: 1700000000000,
      quotaBurnStepId: 'step-1',
      quotaBurnRequestId: 'demand-7',
    });
    const ordinary = await addTask({ description: 'not a burn' }, 'user');
    expect(ordinary.metadata.quotaBurnFamily).toBeUndefined();
  });

  it('leaves the request id ABSENT on the synchronous custom-job burn lane', async () => {
    // That lane queues the task itself, so there is no on-demand request to name
    // and a synthesized (or null) id would make a join over it silently wrong.
    const burn = await addTask(
      { description: '[Quota burn: agy] Custom job', app: 'portos', quotaBurnFamily: 'agy', quotaBurnStepId: 'step-2' },
      'internal',
    );
    expect(burn.metadata).not.toHaveProperty('quotaBurnRequestId');
    const { tasks } = await getCosTasks();
    expect(tasks.find(t => t.id === burn.id).metadata).not.toHaveProperty('quotaBurnRequestId');
  });

  it('omits diagnostics metadata when none is supplied and ignores a non-object / array value', async () => {
    const created = await addTask({ description: 'no diagnostics here' }, 'user');
    expect(created.metadata.diagnostics).toBeUndefined();
    const bad = await addTask({ description: 'bad diagnostics', diagnostics: 'not-an-object' }, 'user');
    expect(bad.metadata.diagnostics).toBeUndefined();
    const arr = await addTask({ description: 'array diagnostics', diagnostics: ['nope'] }, 'user');
    expect(arr.metadata.diagnostics).toBeUndefined();
  });

  it('rejects a duplicate with the same first-line description and app scope', async () => {
    await addTask({ description: 'dupe me', app: 'portos' }, 'user');
    const second = await addTask({ description: 'dupe me\nextra body', app: 'portos' }, 'user');
    expect(second.duplicate).toBe(true);
    const { tasks } = await getUserTasks();
    expect(tasks).toHaveLength(1);
  });

  it('logs only the duplicate task id without the task description (#17199)', async () => {
    const fixtureSentence = 'Private personal reminder about a doctor visit';
    const first = await addTask({ description: fixtureSentence, app: 'portos' }, 'user');
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const second = await addTask({ description: fixtureSentence, app: 'portos' }, 'user');
      expect(second.duplicate).toBe(true);
      expect(second.id).toBe(first.id);
      const logged = logSpy.mock.calls.map(args => args.join(' ')).join('\n');
      expect(logged).toContain(first.id);
      expect(logged).not.toContain(fixtureSentence);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('does NOT treat same description against different apps as a duplicate', async () => {
    await addTask({ description: 'shared', app: 'portos' }, 'user');
    const second = await addTask({ description: 'shared', app: 'bookloom' }, 'user');
    expect(second.duplicate).toBeUndefined();
    const { tasks } = await getUserTasks();
    expect(tasks).toHaveLength(2);
  });

  it('rejects a raw duplicate whose app lives in metadata.app (queue-path improvement tasks)', async () => {
    // Queue-path improvement tasks (prepareManagedAppImprovementTask) arrive
    // pre-built with `raw: true` and carry the app in `metadata.app`, NOT top-level
    // `taskData.app`. Two concurrent queueEligibleImprovementTasks snapshots each add
    // an identical `[Improvement: PortOS] …` task; the second must be rejected as a
    // duplicate (regression for the overlapping-duplicate-runs bug).
    const rawTask = (id) => ({
      id, description: '[Improvement: PortOS] Performance Analysis', status: 'pending',
      priority: 'LOW', priorityValue: PRIORITY_VALUES.LOW, taskType: 'internal', autoApproved: true,
      metadata: { app: 'portos', analysisType: 'performance' }
    });
    const first = await addTask(rawTask('sys-perf-1'), 'internal', { raw: true });
    expect(first.duplicate).toBeUndefined();
    const second = await addTask(rawTask('sys-perf-2'), 'internal', { raw: true });
    expect(second).toMatchObject({ id: first.id, duplicate: true });
    expect(await stored('internal')).toEqual([expect.objectContaining({
      id: first.id, metadata: expect.objectContaining({ app: 'portos' }),
    })]);
  });

  it('preserves ordinary cron claim admission provenance through the durable queue', async () => {
    const tick = '2026-12-27T23:00:00.000Z';
    const task = await addTask({
      id: 'sys-portos-claim-issue-clock', description: 'Claim next issue', status: 'pending',
      priority: 'LOW', taskType: 'internal', autoApproved: true,
      metadata: { app: 'portos', analysisType: 'claim-issue', claimFlow: true, perpetual: true, scheduledClaimCronAt: tick },
    }, 'internal', { raw: true });
    const reloaded = await getTaskById(task.id);
    expect(reloaded.metadata.scheduledClaimCronAt).toBe(tick);
    expect(isScheduledClaimTask(reloaded)).toBe(true);
  });

  it('preserves explicit Stitch request provenance in the stored model task', async () => {
    const task = await addTask({ id: 'sys-stitch-demand-demand-original', description: 'Evaluate Stitch cohort', status: 'pending',
      priority: 'HIGH', taskType: 'internal', metadata: { app: 'portos', analysisType: 'stitch-evaluation',
        stitchEvaluationId: 'prepared-id', stitchOnDemandRequestId: 'demand-original' } }, 'internal', { raw: true });
    expect((await getTaskById(task.id)).metadata).toMatchObject({
      app: 'portos', analysisType: 'stitch-evaluation', stitchEvaluationId: 'prepared-id', stitchOnDemandRequestId: 'demand-original',
    });
    await updateTask(task.id, { status: 'completed' }, 'internal');
    expect(await addTask({ ...task, status: 'pending' }, 'internal', { raw: true })).toMatchObject({ id: task.id, status: 'completed', duplicate: true });
    expect(await getTaskById(`${task.id}-dup2`)).toBeNull();
  });

  it('keeps one immutable progress card per request even when its headline changes or the card is already closed', async () => {
    const card = requestId => ({ id: `preflight-${requestId}`, description: 'Preparing Stitch evaluation: Waiting for a free task slot',
      status: 'in_progress', priority: 'HIGH', taskType: 'internal',
      metadata: { app: 'portos', analysisType: 'stitch-evaluation', preflight: { requestId } } });
    const first = await addTask(card('demand-card-one'), 'internal', { raw: true });
    await updateTask(first.id, { description: 'Preparing Stitch evaluation: Building the task and its prompt' }, 'internal');
    expect(await addTask(card('demand-card-one'), 'internal', { raw: true })).toMatchObject({ id: first.id, duplicate: true });
    const second = await addTask(card('demand-card-two'), 'internal', { raw: true });
    expect(second.id).toBe('preflight-demand-card-two');
    await updateTask(first.id, { status: 'completed' }, 'internal');
    expect(await addTask(card('demand-card-one'), 'internal', { raw: true })).toMatchObject({ id: first.id, duplicate: true, status: 'completed' });
    expect(await getTaskById(`${first.id}-dup2`)).toBeNull();
  });

  it.each([false, true])('does not replay a completed scheduled swarm slot, including older stored history (outside working set=%s)', async oldHistory => {
    const tick = '2026-06-01T07:00:00.000Z';
    const id = `sys-claim-batch-portos-${Date.parse(tick).toString(36)}`;
    const batch = {
      id, description: 'Claim swarm', status: 'pending', priority: 'LOW', taskType: 'internal', autoApproved: true,
      metadata: { app: 'portos', analysisType: 'claim-issue', claimFlow: true, swarmCount: 6, scheduledClaimBatchAt: tick },
    };
    if (oldHistory) {
      const history = Array.from({ length: 101 }, (_, index) => ({
        id: `sys-history-${index}`, description: 'Completed historical item', status: 'completed', priority: 'LOW',
        metadata: { completedAt: '2026-06-02T07:00:00.000Z' },
      }));
      await seed('internal', [{ ...batch, status: 'completed', metadata: { ...batch.metadata, completedAt: tick } }, ...history]);
      expect((await stored('internal')).some(task => task.id === id)).toBe(false);
    } else {
      expect((await addTask(batch, 'internal', { raw: true })).id).toBe(id);
      await updateTask(id, { status: 'completed' }, 'internal');
    }
    await seed('user', [{ id, description: 'Unrelated user row', status: 'pending', priority: 'MEDIUM', metadata: {} }]);
    expect((await findScheduledClaimBatchById(id)).status).toBe('completed');
    const replay = await addTask(batch, 'internal', { raw: true });
    expect(replay).toMatchObject({ id, duplicate: true, status: 'completed' });
    expect(await getTaskById(`${id}-dup2`)).toBeNull();
  });

  it('allows overlapping scheduled claim-issue swarms on distinct clock slots while deduplicating the same slot', async () => {
    const swarmHeader = '# ⚡ SWARM MODE — claim and ship up to 6 independent issues in parallel';
    const makeBatchSwarm = (tickIso) => ({
      id: `sys-claim-batch-portos-${Date.parse(tickIso).toString(36)}`,
      description: `${swarmHeader}\nFull swarm instructions`,
      status: 'pending',
      priority: 'LOW',
      priorityValue: PRIORITY_VALUES.LOW,
      taskType: 'internal',
      autoApproved: true,
      metadata: {
        app: 'portos',
        analysisType: 'claim-issue',
        claimFlow: true,
        swarmCount: 6,
        scheduledClaimBatchAt: tickIso,
      },
    });
    const first = await addTask(makeBatchSwarm('2026-12-06T15:00:00.000Z'), 'internal', { raw: true });
    expect(first.duplicate).toBeUndefined();
    // Same clock slot deduplicates.
    const sameTick = await addTask(makeBatchSwarm('2026-12-06T15:00:00.000Z'), 'internal', { raw: true });
    expect(sameTick.duplicate).toBe(true);
    // Later clock slot coexists alongside the earlier swarm with the same heading.
    const second = await addTask(makeBatchSwarm('2026-12-06T15:15:00.000Z'), 'internal', { raw: true });
    expect(second.duplicate).toBeUndefined();
    // An ordinary non-batch swarm still deduplicates against active claim-issue work.
    const ordinary = await addTask({
      id: 'sys-portos-claim-issue-ordinary',
      description: `${swarmHeader}\nFull swarm instructions`,
      status: 'pending',
      priority: 'LOW',
      priorityValue: PRIORITY_VALUES.LOW,
      taskType: 'internal',
      autoApproved: true,
      metadata: { app: 'portos', analysisType: 'claim-issue', claimFlow: true, swarmCount: 6 },
    }, 'internal', { raw: true });
    expect(ordinary.duplicate).toBe(true);
    const { tasks } = await getCosTasks();
    expect(tasks.filter(t => t.metadata?.analysisType === 'claim-issue')).toHaveLength(2);
  });

  it('does NOT treat raw tasks with the same description against different metadata.app as duplicates', async () => {
    const rawTask = (id, app) => ({
      id, description: 'shared raw', status: 'pending',
      priority: 'LOW', priorityValue: PRIORITY_VALUES.LOW, taskType: 'internal', autoApproved: true,
      metadata: { app }
    });
    await addTask(rawTask('sys-a', 'portos'), 'internal', { raw: true });
    const second = await addTask(rawTask('sys-b', 'bookloom'), 'internal', { raw: true });
    expect(second.duplicate).toBeUndefined();
    const { tasks } = await getCosTasks();
    expect(tasks.filter(t => firstLine(t.description) === 'shared raw')).toHaveLength(2);
  });

  it('rejects a duplicate of a failure-blocked task (#2614)', async () => {
    // A task blocked by repeated failures still occupies its slot — without
    // this, a persistently-failing scheduled type minted one identical blocked
    // duplicate per cadence tick, forever.
    const first = await addTask({ description: 'keeps failing', app: 'portos', id: 'sys-fail' }, 'internal');
    await updateTask(first.id, { status: 'blocked', metadata: { blockedCategory: 'max-retries' } }, 'internal');
    const second = await addTask({ description: 'keeps failing', app: 'portos' }, 'internal');
    expect(second.duplicate).toBe(true);
    expect(second.id).toBe(first.id);
    const { tasks } = await getCosTasks();
    expect(tasks.filter(t => firstLine(t.description) === 'keeps failing')).toHaveLength(1);
  });

  it('rejects a duplicate of a user-terminated blocked task (#2614)', async () => {
    const first = await addTask({ description: 'killed on purpose', app: 'portos', id: 'sys-killed' }, 'internal');
    await updateTask(first.id, { status: 'blocked', metadata: { blockedCategory: 'user-terminated' } }, 'internal');
    const second = await addTask({ description: 'killed on purpose', app: 'portos' }, 'internal');
    expect(second.duplicate).toBe(true);
  });

  it.each(['blocked', 'completed'])('emits tasks:changed action "unblocked" on a %s → pending flip (#2614, #12058)', async (status) => {
    // cos.init re-runs the dequeue on 'unblocked' (like 'approved') so a
    // revived task spawns without waiting for an unrelated event or timer.
    const task = await addTask({ description: 'revive me', app: 'portos', id: 'sys-revive' }, 'internal');
    await updateTask(task.id, { status, metadata: { blockedCategory: 'max-retries' } }, 'internal');
    mock.events.length = 0;
    await updateTask(task.id, { status: 'pending' }, 'internal');
    const evt = mock.events.find(e => e.name === 'tasks:changed');
    expect(evt.payload.action).toBe('unblocked');
    // A non-status edit still emits the plain 'updated' action.
    mock.events.length = 0;
    await updateTask(task.id, { priority: 'HIGH' }, 'internal');
    expect(mock.events.find(e => e.name === 'tasks:changed').payload.action).toBe('updated');
  });

  it('atomically resumes one completed coordinator and preserves its lifetime spawn budget', async () => {
    const task = await addTask({ id: 'sys-rl-owner', description: 'Review existing PR', metadata: {
      app: 'example', reviewLoopFollowUp: true, reviewLoopPRBranch: 'feature', totalSpawnCount: '2',
    } }, 'internal', { raw: true });
    await updateTask(task.id, { status: 'completed' }, 'internal');
    const current = await getTaskById(task.id);
    const resume = () => updateTask(task.id, { status: 'pending' }, 'internal', {
      expectedStatus: 'completed', expectedMetadata: { totalSpawnCount: current.metadata.totalSpawnCount },
    });
    const results = await Promise.all([resume(), resume()]);
    expect(results.filter(result => result.statusChanged)).toHaveLength(1);
    const resumed = await getTaskById(task.id);
    expect(resumed).toMatchObject({ status: 'pending', metadata: { totalSpawnCount: '2', reviewLoopPRBranch: 'feature' } });
  });

  it('emits tasks:changed action "requeued" on an in_progress → pending flip (#3373)', async () => {
    // The retry-hold release and the orphan sweep both requeue this way, long
    // after the completion dequeue ran — without a wake signal the retry would
    // idle until an unrelated event or timer fired.
    const task = await addTask({ description: 'requeue me', app: 'portos', id: 'sys-requeue' }, 'internal');
    await updateTask(task.id, { status: 'in_progress' }, 'internal');
    mock.events.length = 0;
    await updateTask(task.id, { status: 'pending', metadata: { retryPendingCleanup: undefined } }, 'internal');
    expect(mock.events.find(e => e.name === 'tasks:changed').payload.action).toBe('requeued');
  });

  // The hold clear has to actually leave the disk: a `null` would serialize as
  // the string "null" and read back as a live marker on the next boot.
  it('drops undefined metadata keys entirely rather than persisting them (#3373)', async () => {
    const task = await addTask({ description: 'clear my marker', app: 'portos', id: 'sys-marker' }, 'internal');
    await updateTask(task.id, { status: 'in_progress', metadata: { retryPendingCleanup: true } }, 'internal');
    await updateTask(task.id, { status: 'pending', metadata: { retryPendingCleanup: undefined } }, 'internal');
    const { tasks } = await getCosTasks();
    const stored = tasks.find(t => t.id === task.id);
    expect(stored.status).toBe('pending');
    expect('retryPendingCleanup' in stored.metadata).toBe(false);
  });

  // A hold only means anything on an in_progress task waiting for its cleanup. Any
  // other status retires it, so a late cleanup (or the orphan sweep) can never act
  // on a marker left behind on a task that has since gone blocked or completed.
  it('strips a retry hold when the task leaves in_progress (#3373)', async () => {
    const task = await addTask({ description: 'hold retired', app: 'portos', id: 'sys-hold' }, 'internal');
    await updateTask(task.id, { status: 'in_progress', metadata: { retryPendingCleanup: 'agent-x', retryPendingSince: new Date().toISOString() } }, 'internal');
    const blocked = await updateTask(task.id, { status: 'blocked', metadata: { blockedCategory: 'user-terminated' } }, 'internal');
    expect(blocked.metadata.retryPendingCleanup).toBeUndefined();
    expect(blocked.metadata.retryPendingSince).toBeUndefined();
  });

  it('reviveBlockedTask flips to pending with a FRESH retry budget (#2614)', async () => {
    // A revived task must behave like a fresh one: without clearing the
    // spawn/orphan budgets it would immediately re-block on the exhausted
    // budget it blocked with. The reset also wins over caller metadata that
    // carries a stale budget forward (pipeline hand-offs spread the prior
    // stage's metadata).
    const task = await addTask({ description: 'budget reset', app: 'portos', id: 'sys-budget' }, 'internal');
    await updateTask(task.id, {
      status: 'blocked',
      metadata: {
        blockedCategory: 'max-spawns', totalSpawnCount: 99, orphanRetryCount: 3,
        lastOrphanedAt: '2026-01-01T00:00:00.000Z', worktreeBusyAttempts: 5
      }
    }, 'internal');
    const revived = await reviveBlockedTask(task.id, { metadata: { totalSpawnCount: 99, fresh: 'yes' } }, 'internal');
    expect(revived.status).toBe('pending');
    expect(revived.metadata.totalSpawnCount).toBeUndefined();
    expect(revived.metadata.orphanRetryCount).toBeUndefined();
    expect(revived.metadata.lastOrphanedAt).toBeUndefined();
    // The branch-busy patience budget is spent by the time a follow-up gives up;
    // leaving it would make the revived task hard-block on the first busy race.
    expect(revived.metadata.worktreeBusyAttempts).toBeUndefined();
    expect(revived.metadata.blockedCategory).toBeUndefined();
    expect(revived.metadata.fresh).toBe('yes');
  });

  it('resolving a blocked task re-opens the slot for an identical task (#2614)', async () => {
    const first = await addTask({ description: 'retry me', app: 'portos', id: 'sys-retry' }, 'internal');
    await updateTask(first.id, { status: 'blocked', metadata: { blockedCategory: 'max-retries' } }, 'internal');
    // Completed no longer occupies the slot...
    await updateTask(first.id, { status: 'completed' }, 'internal');
    const second = await addTask({ description: 'retry me', app: 'portos', id: 'sys-retry-2' }, 'internal');
    expect(second.duplicate).toBeUndefined();
    const { tasks } = await getCosTasks();
    expect(tasks.filter(t => firstLine(t.description) === 'retry me')).toHaveLength(2);
  });

  it('ignoreTaskId excludes one in-flight task from the dedup scan (perpetual drain-on-completion)', async () => {
    // The just-completed perpetual task is still in_progress on disk when the
    // refill re-queues an identical first-line for the same app. Passing its id
    // as ignoreTaskId must let the new task through instead of colliding with it.
    const first = await addTask({ description: 'claim issue', app: 'portos', id: 'sys-old' }, 'internal');
    // Without ignoreTaskId the identical task collides...
    const blocked = await addTask({ description: 'claim issue', app: 'portos' }, 'internal');
    expect(blocked.duplicate).toBe(true);
    // ...but excluding the still-in-flight task lets the refill queue the next one.
    const allowed = await addTask({ description: 'claim issue', app: 'portos' }, 'internal', { raw: false, ignoreTaskId: first.id });
    expect(allowed.duplicate).toBeUndefined();
    const { tasks } = await getCosTasks();
    expect(tasks.filter(t => firstLine(t.description) === 'claim issue')).toHaveLength(2);
  });

  it('persists boolean override flags (true and false) into metadata', async () => {
    const task = await addTask({ description: 'flagged', useWorktree: false, openPR: true, claimFlow: true }, 'user');
    expect(task.metadata.useWorktree).toBe(false);
    expect(task.metadata.openPR).toBe(true);
    expect(task.metadata.claimFlow).toBe(true);
    expect(task.metadata.prCompletion).toBe('review-then-merge');
  });

  it('persists an explicit PR completion policy on new user tasks', async () => {
    const task = await addTask({ description: 'inspect first', useWorktree: true, openPR: true, prCompletion: 'leave-open' }, 'user');
    expect(task.metadata.prCompletion).toBe('leave-open');
  });

  it('persists the non-worktree completion choice', async () => {
    const task = await addTask({ description: 'commit in place', useWorktree: false, whenDone: 'commit-push' }, 'user');
    expect(task.metadata.whenDone).toBe('commit-push');
  });

  it('defaults a worktree USER task to openPR:true when openPR is unspecified', async () => {
    const task = await addTask({ description: 'wt default pr', useWorktree: true }, 'user');
    expect(task.metadata.useWorktree).toBe(true);
    expect(task.metadata.openPR).toBe(true);
  });

  it('does NOT default openPR for a worktree INTERNAL task (automation keeps auto-merge)', async () => {
    const task = await addTask({ description: 'wt internal', useWorktree: true }, 'internal');
    expect(task.metadata.useWorktree).toBe(true);
    expect(task.metadata.openPR).toBeUndefined();
  });

  it('respects an explicit openPR:false on a worktree task (no default override)', async () => {
    const task = await addTask({ description: 'wt no pr', useWorktree: true, openPR: false }, 'user');
    expect(task.metadata.openPR).toBe(false);
  });

  it('does not set openPR for a non-worktree task', async () => {
    const task = await addTask({ description: 'no wt', useWorktree: false }, 'user');
    expect(task.metadata.openPR).toBeUndefined();
  });

  it('persists the throwaway-worktree posture so a non-raw caller can ask for it', async () => {
    // Load-bearing: `useWorktree` + `openPR:false` AUTO-MERGES onto the source
    // workspace's default branch. `discardWorktree` is the only thing standing
    // between an audit-style task and an unreviewed commit landing there, and
    // before this passthrough only the raw path could set it — a non-raw caller
    // silently got the auto-merge default instead.
    const task = await addTask({
      description: 'audit only', useWorktree: true, openPR: false,
      discardWorktree: true, worktreeChangesExpected: false, noCodeOutput: true,
    }, 'internal');
    expect(task.metadata.discardWorktree).toBe(true);
    expect(task.metadata.worktreeChangesExpected).toBe(false);
    expect(task.metadata.noCodeOutput).toBe(true);
  });

  it('leaves the throwaway keys absent when the caller did not ask for them', async () => {
    // Absent means "normal posture"; stamping `false` onto every task would put
    // an opt-in marker on records that never opted in.
    const task = await addTask({ description: 'ordinary', useWorktree: true }, 'internal');
    expect(task.metadata.discardWorktree).toBeUndefined();
    expect(task.metadata.noCodeOutput).toBeUndefined();
    expect(task.metadata.worktreeChangesExpected).toBeUndefined();
  });

  it('raw=true preserves supplied task fields', async () => {
    const raw = { id: 'sys-raw', description: 'raw task', status: 'pending', metadata: { context: 'ctx' } };
    const task = await addTask(raw, 'internal', { raw: true });
    expect(task).toMatchObject(raw);
    expect(task.metadata).toEqual(raw.metadata);
    expect(task.description).toBe('raw task');
  });

  it('position:top unshifts the task to the front', async () => {
    await addTask({ description: 'first', id: 'task-a' }, 'user');
    await addTask({ description: 'second', id: 'task-b', position: 'top' }, 'user');
    const { tasks } = await getUserTasks();
    expect(tasks[0].description).toBe('second');
  });

  it('stamps a content-edit timestamp (updatedAt) from the injectable clock (#1714)', async () => {
    const NOW = Date.parse('2026-06-25T12:00:00.000Z');
    const created = await addTask({ description: 'stamped', id: 'task-stamp' }, 'user', { now: NOW });
    expect(created.metadata.updatedAt).toBe(new Date(NOW).toISOString());
  });
});

describe('contribution queue authority', () => {
  it('retains pins across legitimate updates and rejects app or target changes', async () => {
    const created = await addTask({ description: 'Contribute to verified fork', app: 'fork', metadata: {
      contributionModeAtQueue: 'upstream', contributionFollowUp: { number: 42, headSha: 'a'.repeat(40) },
    } }, 'user');
    expect(created.metadata.contributionModeAtQueue).toBe('upstream');
    expect((await updateTask(created.id, { app: 'different' }, 'user')).code).toBe('TASK_UPDATE_REFUSED');
    expect((await updateTask(created.id, { metadata: { contributionModeAtQueue: 'origin' } }, 'user')).code).toBe('TASK_UPDATE_REFUSED');
    expect((await updateTask(created.id, { metadata: { contributionFollowUp: { number: 43 } } }, 'user')).code).toBe('TASK_UPDATE_REFUSED');
    expect((await updateTask(created.id, { description: 'Correct title' }, 'user')).metadata.contributionFollowUp.number).toBe(42);
  });
});
