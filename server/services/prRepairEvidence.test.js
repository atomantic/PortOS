import { describe, it, expect, vi } from 'vitest';
import { collectRepairLogs, collectRepairFeedback } from './prRepairEvidence.js';

const head = 'a'.repeat(40), base = 'b'.repeat(40), merge = 'c'.repeat(40);
const parsed = { host: 'github.com', owner: 'acme', repo: 'widget' };
const args = { parsed, repo: 'acme/widget', number: 7, head, base,
  checks: [{ name: 'unit', status: 'FAILURE', url: 'https://github.com/acme/widget/actions/runs/10/job/20' }] };
const detail = { id: 20, run_id: 10, status: 'completed', conclusion: 'failure', name: 'unit', head_sha: head };
const fixture = (job = detail, log = 'assertion failed') => vi.fn(async command => {
  if (command[0] === 'run') return log;
  if (command.at(-1).endsWith('/actions/jobs/20')) return JSON.stringify(job);
  if (command.at(-1).endsWith('/pulls/7')) return JSON.stringify({ number: 7, state: 'open', head: { sha: head }, base: { sha: base }, merge_commit_sha: merge });
  if (command.at(-1).endsWith(`/git/commits/${merge}`)) return JSON.stringify({ sha: merge, parents: [{ sha: base }, { sha: head }] });
  throw Error('Unexpected request');
});
describe('exact bounded repair evidence', () => {
  it('collects the identified job and samples a large failure log with an explicit truncation marker', async () => {
    const runGh = fixture(detail, `earlier assertion: failed\n${'ordinary log line\n'.repeat(32000)}\u001b[31mfinal error: fixture failed\u001b[0m`);
    const logs = await collectRepairLogs({ ...args, runGh });
    expect(logs[0]).toMatchObject({ jobId: 20, runId: 10, truncated: true });
    expect(logs[0].log).toContain('earlier assertion: failed');
    expect(logs[0].log).toContain('final error: fixture failed');
    expect(logs[0].log).toContain('Log excerpt');
    expect(logs[0].log).not.toContain('\u001b');
    expect(logs[0].log.length).toBeLessThan(40_000);
    expect(runGh).toHaveBeenLastCalledWith(['run', 'view', '10', '--repo', 'github.com/acme/widget', '--job', '20', '--log-failed'], expect.any(String));
  });
  it('accepts only a synthetic merge revision tied to both exact current parents', async () => {
    const runGh = fixture({ ...detail, head_sha: merge });
    expect(await collectRepairLogs({ ...args, runGh })).toHaveLength(1);
    await expect(collectRepairLogs({ ...args, base: 'd'.repeat(40), runGh })).rejects.toThrow('synthetic merge revision');
  });
  it('does not read foreign URL or wrong job metadata', async () => {
    const runGh = fixture({ ...detail, run_id: 11 });
    await expect(collectRepairLogs({ ...args, runGh })).rejects.toThrow('current PR head');
    expect(runGh).toHaveBeenCalledTimes(1);
    runGh.mockClear();
    await expect(collectRepairLogs({ ...args, checks: [{ ...args.checks[0], url: 'https://external.invalid/acme/widget/actions/runs/10/job/20' }], runGh })).rejects.toThrow('check provider');
    expect(runGh).not.toHaveBeenCalled();
  });
  it('reads current unresolved and older-head review feedback without resolved threads, and refuses incomplete graphs', async () => {
    const reviews = [{ user: { login: 'reviewer' }, state: 'CHANGES_REQUESTED', commit_id: base, body: 'Preserve the fallback' }];
    const thread = { id: 'thread', isResolved: false, isOutdated: true, path: 'lib.js', line: 1, comments: { pageInfo: { hasNextPage: false }, nodes: [{ body: 'Handle null', author: { login: 'reviewer' }, commit: { oid: base } }] } };
    const response = { data: { repository: { nameWithOwner: 'acme/widget', pullRequest: { number: 7, headRefOid: head, reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [thread, { isResolved: true }] } } } } };
    const runGh = vi.fn(async command => JSON.stringify(command[1] === 'graphql' ? response : reviews));
    expect(await collectRepairFeedback({ ...args, runGh, required: true })).toEqual([
      { kind: 'review', author: 'reviewer', commit: base, text: 'Preserve the fallback' },
      { kind: 'thread', id: 'thread', path: 'lib.js', line: 1, outdated: true, comments: [{ author: 'reviewer', commit: base, text: 'Handle null' }] },
    ]);
    response.data.repository.pullRequest.reviewThreads.pageInfo.hasNextPage = true;
    await expect(collectRepairFeedback({ ...args, runGh, required: true })).rejects.toThrow('thread list');
  });
});
