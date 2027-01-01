import { describe, it, expect, vi } from 'vitest';
import { collectRepairLogs, collectRepairFeedback } from './prRepairEvidence.js';

const head = 'a'.repeat(40), base = 'b'.repeat(40), merge = 'c'.repeat(40);
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const flush = async (turns = 6) => {
  for (let i = 0; i < turns; i++) await Promise.resolve();
};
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

  it('fetches job details and logs with bounded concurrency of 4 in input order and pre-validates duplicate jobIds', async () => {
    const checks = Array.from({ length: 6 }, (_, i) => ({
      name: `check-${i}`, status: 'FAILURE', url: `https://github.com/acme/widget/actions/runs/10/job/${20 + i}`,
    }));
    let inFlight = 0;
    let maxInFlight = 0;
    const runGh = vi.fn(async command => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      await Promise.resolve();
      inFlight--;
      if (command[0] === 'run') return `failed log for job ${command[6]}`;
      const jobId = Number(command.at(-1).split('/').at(-1));
      return JSON.stringify({ id: jobId, run_id: 10, status: 'completed', conclusion: 'failure', name: `check-${jobId - 20}`, head_sha: head });
    });
    const logs = await collectRepairLogs({ ...args, checks, runGh });
    expect(maxInFlight).toBe(4);
    expect(logs.map(entry => entry.jobId)).toEqual([20, 21, 22, 23, 24, 25]);
    expect(logs.map(entry => entry.log)).toEqual([20, 21, 22, 23, 24, 25].map(id => `failed log for job ${id}`));

    runGh.mockClear();
    await expect(collectRepairLogs({ ...args, checks: [checks[0], { ...checks[0], name: 'dup' }], runGh })).rejects.toThrow('distinct GitHub Actions jobs');
    expect(runGh).not.toHaveBeenCalled();
  });

  it('memoizes verifiedCheckSha per collectRepairLogs call for shared synthetic merge SHAs without caching across calls', async () => {
    const checks = Array.from({ length: 6 }, (_, i) => ({
      name: `check-${i}`, status: 'FAILURE', url: `https://github.com/acme/widget/actions/runs/10/job/${20 + i}`,
    }));
    let prCalls = 0;
    let commitCalls = 0;
    const runGh = vi.fn(async command => {
      await Promise.resolve();
      if (command[0] === 'run') return `merge log ${command[6]}`;
      const endpoint = command.at(-1);
      if (endpoint.includes('/actions/jobs/')) {
        const jobId = Number(endpoint.split('/').at(-1));
        return JSON.stringify({ id: jobId, run_id: 10, status: 'completed', conclusion: 'failure', name: `check-${jobId - 20}`, head_sha: merge });
      }
      if (endpoint.endsWith('/pulls/7')) {
        prCalls++;
        return JSON.stringify({ number: 7, state: 'open', head: { sha: head }, base: { sha: base }, merge_commit_sha: merge });
      }
      if (endpoint.endsWith(`/git/commits/${merge}`)) {
        commitCalls++;
        return JSON.stringify({ sha: merge, parents: [{ sha: base }, { sha: head }] });
      }
      throw Error('Unexpected request');
    });
    const first = await collectRepairLogs({ ...args, checks, runGh });
    expect(first.map(entry => entry.jobId)).toEqual([20, 21, 22, 23, 24, 25]);
    expect(prCalls).toBe(1);
    expect(commitCalls).toBe(1);

    await collectRepairLogs({ ...args, checks, runGh });
    expect(prCalls).toBe(2);
    expect(commitCalls).toBe(2);
  });

  it('fetches fallback run logs with bounded concurrency of 4 in deterministic order', async () => {
    const checks = Array.from({ length: 6 }, (_, i) => ({ name: `check-${i}`, status: 'FAILURE' }));
    const runs = Array.from({ length: 6 }, (_, i) => ({ databaseId: 100 + i, headSha: head, conclusion: 'failure' }));
    let inFlight = 0;
    let maxInFlight = 0;
    const runGh = vi.fn(async command => {
      if (command[0] === 'run' && command[1] === 'list') return JSON.stringify(runs);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      await Promise.resolve();
      inFlight--;
      return `run log ${command[2]}`;
    });
    const logs = await collectRepairLogs({ ...args, checks, runGh });
    expect(maxInFlight).toBe(4);
    expect(logs.map(entry => entry.runId)).toEqual([100, 101, 102, 103, 104, 105]);
    expect(logs.map(entry => entry.log)).toEqual([100, 101, 102, 103, 104, 105].map(id => `run log ${id}`));
  });

  it('runs REST review summaries and GraphQL review threads concurrently in collectRepairFeedback', async () => {
    const reviews = [{ user: { login: 'reviewer' }, state: 'CHANGES_REQUESTED', commit_id: base, body: 'Fix edge case' }];
    const thread = { id: 'thread', isResolved: false, isOutdated: false, path: 'lib.js', line: 1, comments: { pageInfo: { hasNextPage: false }, nodes: [{ body: 'Handle null', author: { login: 'reviewer' }, commit: { oid: head } }] } };
    const response = { data: { repository: { nameWithOwner: 'acme/widget', pullRequest: { number: 7, headRefOid: head, reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [thread] } } } } };
    let inFlight = 0;
    let maxInFlight = 0;
    const runGh = vi.fn(async command => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      await Promise.resolve();
      inFlight--;
      return JSON.stringify(command[1] === 'graphql' ? response : reviews);
    });
    const feedback = await collectRepairFeedback({ ...args, runGh, required: true });
    expect(maxInFlight).toBe(2);
    expect(feedback).toHaveLength(2);
  });

  it('caps actual runGh calls at 4 when a job returns a synthetic merge SHA while 3 other job-detail reads remain pending', async () => {
    const checks = Array.from({ length: 4 }, (_, i) => ({
      name: `check-${i}`, status: 'FAILURE', url: `https://github.com/acme/widget/actions/runs/10/job/${20 + i}`,
    }));
    let inFlight = 0;
    let maxInFlight = 0;
    const gates = new Map();
    const runGh = vi.fn(command => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const key = command[0] === 'run' ? `log:${command[6]}` : command.at(-1);
      const gate = deferred();
      gates.set(key, gate);
      return gate.promise.finally(() => { inFlight--; });
    });

    const promise = collectRepairLogs({ ...args, checks, runGh });
    await vi.waitFor(() => expect(inFlight).toBe(4));
    expect(maxInFlight).toBe(4);

    // Resolve only job 20 with a synthetic merge SHA while jobs 21, 22, 23 stay pending.
    gates.get('repos/acme/widget/actions/jobs/20').resolve(JSON.stringify({
      id: 20, run_id: 10, status: 'completed', conclusion: 'failure', name: 'check-0', head_sha: merge,
    }));
    await flush();
    expect(inFlight).toBe(4);
    expect(maxInFlight).toBe(4);
    const mergeReadsStarted = Number(gates.has('repos/acme/widget/pulls/7')) + Number(gates.has(`repos/acme/widget/git/commits/${merge}`));
    expect(mergeReadsStarted).toBe(1);

    // Resolve job 21 so a slot opens for the second verifiedCheckSha read; peak stays 4.
    gates.get('repos/acme/widget/actions/jobs/21').resolve(JSON.stringify({
      id: 21, run_id: 10, status: 'completed', conclusion: 'failure', name: 'check-1', head_sha: merge,
    }));
    await vi.waitFor(() => expect(gates.has('repos/acme/widget/pulls/7') && gates.has(`repos/acme/widget/git/commits/${merge}`)).toBe(true));
    expect(maxInFlight).toBe(4);

    gates.get('repos/acme/widget/pulls/7').resolve(JSON.stringify({
      number: 7, state: 'open', head: { sha: head }, base: { sha: base }, merge_commit_sha: merge,
    }));
    gates.get(`repos/acme/widget/git/commits/${merge}`).resolve(JSON.stringify({
      sha: merge, parents: [{ sha: base }, { sha: head }],
    }));
    gates.get('repos/acme/widget/actions/jobs/22').resolve(JSON.stringify({
      id: 22, run_id: 10, status: 'completed', conclusion: 'failure', name: 'check-2', head_sha: merge,
    }));
    gates.get('repos/acme/widget/actions/jobs/23').resolve(JSON.stringify({
      id: 23, run_id: 10, status: 'completed', conclusion: 'failure', name: 'check-3', head_sha: merge,
    }));

    await vi.waitFor(() => expect([20, 21, 22, 23].every(id => gates.has(`log:${id}`))).toBe(true));
    expect(maxInFlight).toBe(4);

    // Resolve logs in reverse order to prove input-order assembly is preserved.
    for (const id of [23, 22, 21, 20]) gates.get(`log:${id}`).resolve(`merge log ${id}`);
    const logs = await promise;
    expect(maxInFlight).toBe(4);
    expect(logs.map(entry => entry.jobId)).toEqual([20, 21, 22, 23]);
    expect(logs.map(entry => entry.log)).toEqual([20, 21, 22, 23].map(id => `merge log ${id}`));
  });

  it('drains the sibling feedback read before rejecting when one collectRepairFeedback call fails', async () => {
    const reviewsGate = deferred();
    const threadsGate = deferred();
    const runGh = vi.fn(command => (command[1] === 'graphql' ? threadsGate.promise : reviewsGate.promise));

    let settled = false;
    const promise = collectRepairFeedback({ ...args, runGh, required: true }).then(
      () => { settled = true; },
      error => { settled = true; throw error; },
    );
    await vi.waitFor(() => expect(runGh).toHaveBeenCalledTimes(2));

    reviewsGate.reject(new Error('reviews transport failed'));
    await flush(10);
    expect(settled).toBe(false);

    threadsGate.resolve(JSON.stringify({ data: {} }));
    await expect(promise).rejects.toThrow('reviews transport failed');
  });
});
