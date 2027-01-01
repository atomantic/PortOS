import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { __resetBlenderJobsForTests, createBlenderJob, listBlenderJobs, updateBlenderJob } from './jobs.js';
import { openBlenderJobLog } from './logs.js';

const workspaceDir = mkdtempSync(join(tmpdir(), 'portos-film-logs-'));
afterEach(() => { __resetBlenderJobsForTests(); rmSync(workspaceDir, { recursive: true, force: true }); });

it('keeps the log of a failed job while the job is listed, and only the newest 60 logs beside it', async () => {
  const owner = { kind: 'standalone-test', id: 'example-film', workspaceDir, emit: () => {} };
  const run = async (index, change) => {
    const entry = createBlenderJob(owner, { kind: 'render', shotId: `s${index}`, quality: 'final' });
    const log = await openBlenderJobLog(owner, entry.job.id);
    log.write(`log of s${index}`);
    await log.close();
    // Real jobs are seconds apart. Back-to-back writes can share a timestamp, which leaves "newest" undefined.
    utimesSync(join(workspaceDir, 'renders', log.file), 1_700_000_000 + index, 1_700_000_000 + index);
    updateBlenderJob(entry, { ...change, logFile: log.file });
    return entry.job;
  };
  const jobs = [];
  for (let index = 0; index < 80; index += 1) jobs.push(await run(index, index === 4 ? { status: 'error', error: 'No camera' } : { status: 'done' }));

  const failed = listBlenderJobs(owner).find((job) => job.status === 'error');
  expect(failed.id).toBe(jobs[4].id);
  expect(readFileSync(join(workspaceDir, 'renders', failed.logFile), 'utf8')).toBe('log of s4\n');
  const kept = readdirSync(join(workspaceDir, 'renders', 'logs'));
  expect(kept.sort()).toEqual([jobs[4], ...jobs.slice(-60)].map((job) => `${job.id}.log`).sort());
});
