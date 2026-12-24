import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import migration from './534-move-job-skill-prompts-to-jobs.js';

const DATADOG_MD = '# DataDog Error Monitor\n\n## Prompt Template\nCheck the error log.\n\n## Steps\n1. Read the log\n\n## Expected Outputs\n- A summary\n\n## Success Criteria\n- Every error is named\n\n## Job Metadata\nmeta\n';
const DATADOG_PROMPT = 'Check the error log.\n\nTasks to perform:\n1. Read the log\n\nExpected outputs:\n- A summary\n\nSuccess criteria:\n- Every error is named';

describe('migration 534: move edited job skill markdown into the jobs', () => {
  let rootDir;
  const jobsPath = () => join(rootDir, 'data', 'cos', 'autonomous-jobs.json');
  const skillPath = (skill) => join(rootDir, 'data', 'prompts', 'skills', 'jobs', `${skill}.md`);
  const writeJobs = (jobs) => writeFileSync(jobsPath(), JSON.stringify({ version: 1, jobs }, null, 2));
  const readJobs = () => JSON.parse(readFileSync(jobsPath(), 'utf8')).jobs;
  const writeSkill = (skill, body) => {
    mkdirSync(join(rootDir, 'data', 'prompts', 'skills', 'jobs'), { recursive: true });
    writeFileSync(skillPath(skill), body);
  };

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'migration-534-'));
    mkdirSync(join(rootDir, 'data', 'cos'), { recursive: true });
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('copies an edited DataDog markdown prompt into its job and keeps the markdown file', async () => {
    writeJobs([{ id: 'job-datadog-error-monitor', name: 'DataDog', promptTemplate: 'shipped inline', enabled: true, runCount: 4 }]);
    writeSkill('datadog-error-monitor', DATADOG_MD);

    expect(await migration.up({ rootDir })).toEqual({ updated: 1 });

    expect(readJobs()).toEqual([
      expect.objectContaining({ id: 'job-datadog-error-monitor', promptTemplate: DATADOG_PROMPT, enabled: true, runCount: 4 }),
    ]);
    expect(readFileSync(skillPath('datadog-error-monitor'), 'utf8')).toBe(DATADOG_MD);
  });

  it('copies an edited repo-maintenance markdown prompt, which never shipped as a file', async () => {
    writeJobs([{ id: 'job-github-repo-maintenance', name: 'Repo', promptTemplate: 'inline' }]);
    writeSkill('github-repo-maintenance', '# Repo\n\n## Steps\nScan the repos.\n');

    expect(await migration.up({ rootDir })).toEqual({ updated: 1 });
    expect(readJobs()[0].promptTemplate).toBe('Tasks to perform:\nScan the repos.');
  });

  it('lets the markdown win as it did before, and saves the prompt it masked beside it', async () => {
    writeJobs([{ id: 'job-datadog-error-monitor', promptTemplate: 'typed in the editor' }]);
    writeSkill('datadog-error-monitor', DATADOG_MD);
    await migration.up({ rootDir });
    expect(readJobs()[0].promptTemplate).toBe(DATADOG_PROMPT);
    expect(readFileSync(skillPath('datadog-error-monitor.replaced-job-prompt'), 'utf8')).toBe('typed in the editor');
  });

  it('does not copy a markdown file that matches its shipped snapshot, or one with no usable section', async () => {
    writeJobs([{ id: 'job-datadog-error-monitor', promptTemplate: 'inline' }, { id: 'job-github-repo-maintenance', promptTemplate: 'inline' }]);
    writeSkill('datadog-error-monitor', DATADOG_MD);
    mkdirSync(join(rootDir, 'data', 'prompts', 'skills', 'jobs', '.shipped'), { recursive: true });
    writeFileSync(join(rootDir, 'data', 'prompts', 'skills', 'jobs', '.shipped', 'datadog-error-monitor.md'), DATADOG_MD.replaceAll('\n', '\r\n'));
    writeSkill('github-repo-maintenance', '# Repo\n\nfree text that no section names\n');

    expect(await migration.up({ rootDir })).toEqual({ updated: 0 });
    expect(readJobs().map((job) => job.promptTemplate)).toEqual(['inline', 'inline']);
  });

  it('leaves custom jobs, unrelated jobs and their fields unchanged', async () => {
    const custom = { id: 'job-custom-1', name: 'Mine', promptTemplate: 'my prompt', type: 'agent', runCount: 2 };
    const other = { id: 'job-wiki-maintenance', promptTemplate: 'wiki prompt' };
    writeJobs([custom, other, { id: 'job-github-repo-maintenance', promptTemplate: 'inline' }]);
    writeSkill('github-repo-maintenance', '# Repo\n\n## Prompt Template\nScan.\n');

    await migration.up({ rootDir });
    expect(readJobs()).toEqual([custom, other, expect.objectContaining({ id: 'job-github-repo-maintenance', promptTemplate: 'Scan.' })]);
  });

  it('is a no-op on a second run, which writes nothing', async () => {
    writeJobs([{ id: 'job-datadog-error-monitor', promptTemplate: 'inline' }]);
    writeSkill('datadog-error-monitor', DATADOG_MD);
    expect(await migration.up({ rootDir })).toEqual({ updated: 1 });
    const afterFirst = readFileSync(jobsPath(), 'utf8');

    expect(await migration.up({ rootDir })).toEqual({ updated: 0 });
    expect(readFileSync(jobsPath(), 'utf8')).toBe(afterFirst);
  });

  it('does nothing without a jobs file, and never creates one', async () => {
    writeSkill('datadog-error-monitor', DATADOG_MD);
    expect(await migration.up({ rootDir })).toEqual({ updated: 0 });
    expect(existsSync(jobsPath())).toBe(false);
    expect(readFileSync(skillPath('datadog-error-monitor'), 'utf8')).toBe(DATADOG_MD);
  });
});
