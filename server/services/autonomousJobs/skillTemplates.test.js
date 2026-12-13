import { describe, expect, it, vi } from 'vitest';
import { FILE_ISSUES_DELIVERY_SETTINGS } from '../../lib/auditCatalog.js';
import { generatedJobTaskFields } from '../../lib/autonomousJobTask.js';
import { cosJobTaskMetadataSchema, createCosJobSchema } from '../../lib/cos/cosValidation.js';
import { PR_COMPLETIONS, resolvePrCompletion } from '../../lib/prDisposition.js';
import { buildTaskMetadata } from '../cos/cosTaskIntake.js';
import { firstImagePath } from '../../lib/telegramDeliverables.js';
import { appendBriefingConfig, generateTaskFromJob } from './skillTemplates.js';

vi.mock('./notepad.js', () => ({ buildJobNotepadPromptSection: async () => '' }));

const JOB = { id: 'example-job', name: 'Example job', promptTemplate: 'Run the configured task' };

const NON_FORWARDED_FIELDS = {
  fileIssues: 'Consumed by isExplicitFileIssuesRequest to apply the shared file-issues delivery settings.',
};

// These job descriptors are informational. Task readers use jobId to identify the job.
const JOB_DESCRIPTOR_FIELDS = new Set(['jobName', 'jobCategory', 'autonomyLevel']);

const FORWARDED_SAMPLES = {
  useWorktree: true,
  openPR: true,
  prCompletion: PR_COMPLETIONS.LEAVE_OPEN,
  simplify: true,
  worktreeChangesExpected: false,
  noChangeSuccess: true,
  auditDepth: 'quick',
  auditWorkflow: 'extended-v1',
  deepAuditId: 'example-checkpoint',
  noCodeOutput: true,
  discardWorktree: false,
};

function generateValidatedTask(taskMetadata) {
  const payload = createCosJobSchema.parse({ ...JOB, taskMetadata });
  return generateTaskFromJob({ ...JOB, ...payload });
}

describe('autonomous job task metadata', () => {
  it('classifies every accepted metadata field exactly once', () => {
    const classified = [...Object.keys(NON_FORWARDED_FIELDS), ...Object.keys(FORWARDED_SAMPLES)].sort();
    expect(classified).toEqual(Object.keys(cosJobTaskMetadataSchema.shape).sort());
  });

  it.each(Object.entries(FORWARDED_SAMPLES))('forwards validated %s to the task', async (field, value) => {
    const context = field === 'auditWorkflow' ? { auditDepth: 'deep' } : {};
    const task = await generateValidatedTask({ ...context, [field]: value });
    expect(task.metadata[field]).toBe(value);
  });

  it.each([
    [PR_COMPLETIONS.LEAVE_OPEN, PR_COMPLETIONS.LEAVE_OPEN],
    [PR_COMPLETIONS.DRAFT, PR_COMPLETIONS.LEAVE_OPEN],
    [PR_COMPLETIONS.REVIEW_THEN_MERGE, PR_COMPLETIONS.REVIEW_THEN_MERGE],
    [PR_COMPLETIONS.MERGE_ON_GREEN, PR_COMPLETIONS.MERGE_ON_GREEN],
  ])('dispatches %s and resolves its completion to %s', async (prCompletion, completion) => {
    const task = await generateValidatedTask({ useWorktree: true, openPR: true, prCompletion });
    expect(task.metadata.prCompletion).toBe(prCompletion);
    expect(resolvePrCompletion(task.metadata)).toBe(completion);
  });

  it.each([
    { ...FORWARDED_SAMPLES, auditDepth: 'deep', deepAuditId: undefined, fileIssues: true, discardWorktree: true },
    { ...FORWARDED_SAMPLES, auditWorkflow: undefined, fileIssues: false, discardWorktree: true },
  ])('preserves generated metadata through queued task intake (fileIssues=$fileIssues)', async (taskMetadata) => {
    // Extended Deep and a historical checkpoint cannot coexist in one job.
    const job = createCosJobSchema.parse({
      ...JOB,
      category: 'example',
      autonomyLevel: 'manager',
      appId: 'example-app',
      providerId: 'example-provider',
      model: 'example-model',
      effort: 'high',
      executionOptions: { serviceTier: 'fast' },
      taskMetadata,
    });
    const task = await generateTaskFromJob({ ...JOB, ...job });
    const queued = buildTaskMetadata(generatedJobTaskFields(task), 'internal');
    for (const [key, value] of Object.entries(task.metadata)) {
      if (!JOB_DESCRIPTOR_FIELDS.has(key)) expect(queued).toHaveProperty(key, value);
    }
  });

  it('omits an invalid PR completion value from a stored job', async () => {
    const task = await generateTaskFromJob({ ...JOB, taskMetadata: { prCompletion: 'invalid' } });
    expect(task.metadata).not.toHaveProperty('prCompletion');
  });

  it('applies file-issues delivery settings over the job’s git workflow', async () => {
    const task = await generateValidatedTask({
      fileIssues: true,
      useWorktree: true,
      openPR: true,
      simplify: true,
      noCodeOutput: false,
      prCompletion: PR_COMPLETIONS.MERGE_ON_GREEN,
    });
    expect(task.metadata).toMatchObject(FILE_ISSUES_DELIVERY_SETTINGS);
  });
});

describe('Daily Briefing image instruction', () => {
  it('asks for a markdown image line the tab renders and the Telegram forward still finds', async () => {
    const prompt = appendBriefingConfig({ id: 'job-daily-briefing', config: { dailyImage: true } }, 'Base');
    expect(prompt).toContain('![Daily Image](<path>)');
    expect(prompt).toContain('exact path the generate call returned');
    expect(firstImagePath('# Today\n![Daily Image](/data/images/example.png)\n')).toBe('/data/images/example.png');
  });
});
