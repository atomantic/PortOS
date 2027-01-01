import { EventEmitter } from 'node:events';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  spawn: vi.fn(),
  getSettings: vi.fn(async () => ({ secrets: { EXAMPLE_SECRET: 'fake-value' } })),
  updateSettings: vi.fn(async () => ({})),
  updateSettingsWith: vi.fn(),
}));

vi.mock('../../lib/childProcess.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, spawn: mock.spawn };
});

// Real file IO against a temp data root: the repository cache is a createCachedStore, so its persistence is observed on disk.
vi.mock('../../lib/fileUtils.js', async (importOriginal) => {
  const { makePathsProxy, lazyTempDataRoot } = await import('../../lib/mockPathsDataRoot.js');
  return makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-github-data-') });
});

vi.mock('../settings.js', () => {
  return {
    getSettings: mock.getSettings,
    updateSettings: mock.updateSettings,
    updateSettingsWith: mock.updateSettingsWith,
  };
});

import { spawn } from '../../lib/childProcess.js';
import { PATHS } from '../../lib/fileUtils.js';
import { cleanupTempDataRoots } from '../../lib/mockPathsDataRoot.js';
import { markHostShuttingDown, resetHostShutdownFlagForTests } from '../../lib/hostShutdown.js';
import {
  __resetGitHubDataCache,
  __resetGhCallBackoff,
  __resetGhHealthCache,
  execGh,
  ghCallAccountingSnapshot,
  getGitHubAuthStatus,
  getIssueDispatchHint,
  getPullRequestState,
  setRepoArchived,
  setSecret,
  deleteSecret,
  syncRepos,
  syncSecretToRepos,
  updateRepoFlags,
  removeMissingRepo,
} from './github.js';

afterAll(cleanupTempDataRoots);

const reposFile = () => join(PATHS.data, 'github-repos.json');
const seedRepos = (data) => {
  mkdirSync(PATHS.data, { recursive: true });
  writeFileSync(reposFile(), JSON.stringify(data));
  __resetGitHubDataCache();
};
const persistedRepos = () => JSON.parse(readFileSync(reposFile(), 'utf8'));

const makeChild = () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.write = vi.fn();
  child.stdin.end = vi.fn();
  child.kill = vi.fn();
  return child;
};

describe('execGh', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    __resetGhCallBackoff();
    __resetGhHealthCache();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('rejects with a timeout error and kills the child when it never closes', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const promise = execGh(['api', 'slow'], 50);
    // Suppress unhandled-rejection noise until we await below.
    promise.catch(() => {});
    vi.advanceTimersByTime(50);
    await expect(promise).rejects.toThrow(/timed out after 50ms/);
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('resolves with trimmed stdout on a successful close', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const promise = execGh(['api', 'repos'], 5000);
    child.stdout.emit('data', Buffer.from('  {"ok":true}  \n'));
    child.emit('close', 0);
    await expect(promise).resolves.toBe('{"ok":true}');
  });

  it('kills an oversized read and never returns truncated output as success', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const promise = execGh(['run', 'view', '100', '--log-failed'], 5000, { maxOutputBytes: 8 });
    child.stdout.emit('data', Buffer.from('123456'));
    child.stderr.emit('data', Buffer.from('789'));
    child.emit('close', 0);
    await expect(promise).rejects.toMatchObject({ code: 'GH_OUTPUT_TOO_LARGE' });
    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('writes a supplied JSON body to stdin for gh api --input calls', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const promise = execGh(['api', '--input', '-', 'repos/o/r/pulls/1/reviews'], 5000, {
      input: '{"event":"APPROVE"}'
    });
    expect(child.stdin.end).toHaveBeenCalledWith('{"event":"APPROVE"}');
    child.emit('close', 0);
    await expect(promise).resolves.toBe('');
  });

  it('preserves gh stderr when an input write ends with EPIPE', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const promise = execGh(['api', '--input', '-', 'repos/o/r/pulls/1/reviews'], 5000, {
      input: '{"event":"APPROVE"}'
    });
    child.stderr.emit('data', Buffer.from('HTTP 422: validation failed'));
    const error = new Error('write EPIPE');
    error.code = 'EPIPE';
    child.stdin.emit('error', error);
    child.emit('close', 1);
    await expect(promise).rejects.toThrow('HTTP 422: validation failed');
  });

  it('rejects with stderr on a non-zero close', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const promise = execGh(['api', 'bad'], 5000);
    child.stderr.emit('data', Buffer.from('not found'));
    child.emit('close', 1);
    await expect(promise).rejects.toThrow(/not found/);
  });

  it('falls back to a generic error message when stderr is empty on non-zero close', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const promise = execGh(['api', 'bad'], 5000);
    child.emit('close', 7);
    await expect(promise).rejects.toThrow(/gh exited with code 7/);
  });

  it('does not fire the timeout timer on a fast normal completion', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const promise = execGh(['api', 'fast'], 5000);
    child.stdout.emit('data', Buffer.from('done'));
    child.emit('close', 0);
    await expect(promise).resolves.toBe('done');
    // Advancing well past the timeout must not reject/kill after settling.
    vi.advanceTimersByTime(10000);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('rejects on a child spawn error', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const promise = execGh(['api', 'x'], 5000);
    child.emit('error', new Error('spawn gh ENOENT'));
    await expect(promise).rejects.toThrow(/ENOENT/);
  });

  it('types a timeout as HTTP 504 and keeps the stderr it captured', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const promise = execGh(['api', 'slow'], 50);
    promise.catch(() => {});
    child.stderr.emit('data', Buffer.from('still waiting'));
    vi.advanceTimersByTime(50);
    await expect(promise).rejects.toMatchObject({ status: 504, code: 'GATEWAY_TIMEOUT', ghStderr: 'still waiting' });
  });

  it('keeps ENOENT for the health probe while answering HTTP 503 with a readable message', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const promise = execGh(['api', 'x'], 5000);
    const missing = Object.assign(new Error('spawn gh ENOENT'), { code: 'ENOENT' });
    child.emit('error', missing);
    await expect(promise).rejects.toMatchObject({
      code: 'ENOENT', status: 503, responseMessage: 'GitHub CLI (gh) is not installed on this host',
    });
  });

  it('leaves non-ENOENT spawn errors untyped', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const promise = execGh(['api', 'x'], 5000);
    child.emit('error', Object.assign(new Error('spawn gh EACCES'), { code: 'EACCES' }));
    const error = await promise.catch((err) => err);
    expect(error.status).toBeUndefined();
  });

  it.each([
    ['HTTP 404: Not Found (https://api.github.com/repos/o/r)', 404, 'GITHUB_NOT_FOUND'],
    ['HTTP 401: Bad credentials', 401, 'GITHUB_NOT_AUTHENTICATED'],
    ['You are not logged in to any GitHub hosts.', 401, 'GITHUB_NOT_AUTHENTICATED'],
    ['HTTP 403: Resource not accessible by integration', 403, 'GITHUB_FORBIDDEN'],
    ['HTTP 422: Validation Failed', 422, 'GITHUB_UNPROCESSABLE'],
    ['HTTP 500: Server Error', 502, 'GITHUB_UPSTREAM_ERROR'],
    ['something unexpected', 502, 'GITHUB_UPSTREAM_ERROR'],
  ])('maps a non-zero gh exit (%s) to HTTP %i', async (stderr, status, code) => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const promise = execGh(['api', 'bad'], 5000);
    child.stderr.emit('data', Buffer.from(stderr));
    child.emit('close', 1);
    await expect(promise).rejects.toMatchObject({ status, code, ghExitCode: 1, ghStderr: stderr });
  });

  it('maps a missing OAuth scope to HTTP 403 and keeps ghMissingScopes', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const promise = execGh(['api', 'bad'], 5000);
    child.stderr.emit('data', Buffer.from('error: missing required scopes [workflow]'));
    child.emit('close', 1);
    await expect(promise).rejects.toMatchObject({
      status: 403, code: 'GITHUB_MISSING_SCOPE', ghMissingScopes: ['workflow'], context: { scopes: ['workflow'] },
    });
  });

  it('maps a no-access 404 to HTTP 404 and keeps ghNoAccess', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const promise = execGh(['api', 'bad'], 5000);
    child.stderr.emit('data', Buffer.from('GraphQL: Could not resolve to a Repository with the name \'o/r\'. (repository)'));
    child.emit('close', 1);
    const error = await promise.catch((err) => err);
    expect(error).toMatchObject({ status: 404, code: 'GITHUB_NOT_FOUND', ghNoAccess: true });
  });

  it('reports a timed-out account check as unreachable rather than signed out', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const promise = getGitHubAuthStatus();
    vi.advanceTimersByTime(10000);

    await expect(promise).resolves.toMatchObject({
      authenticated: false,
      status: 'unreachable',
    });
  });
});

// A caller that polls the same gh read on every scheduler tick (branch-reconcile's
// `pr list`, updateChecker's release check, …) must not re-fire it on the very
// next tick after a failure — see the comment above `execGh`'s backoff map for
// the incident this prevents.
describe('execGh backoffKey', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    __resetGhCallBackoff();
    __resetGhHealthCache();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not spawn while a key is in its cooldown after a failure', async () => {
    const failing = makeChild();
    spawn.mockReturnValueOnce(failing);
    const first = execGh(['pr', 'list'], 5000, { backoffKey: 'github.com/o/r' });
    first.catch(() => {});
    failing.emit('close', 1);
    await expect(first).rejects.toThrow();
    expect(spawn).toHaveBeenCalledTimes(1);

    await expect(execGh(['pr', 'list'], 5000, { backoffKey: 'github.com/o/r' }))
      .rejects.toMatchObject({ code: 'GH_BACKOFF_ACTIVE', status: 503, message: expect.stringMatching(/backing off/) });
    expect(spawn).toHaveBeenCalledTimes(1); // second call never spawned a child
  });

  it('exempts a no-access 404 from the backoff and flags it ghNoAccess', async () => {
    // #7540: `Could not resolve to a Repository` is GitHub's 404-for-no-access —
    // permanent until credentials change, so parking the SHARED repoSpec key on
    // it would starve every other caller of that repo over a condition retrying
    // can never clear. The caller de-dups the LOG instead.
    const failing = makeChild();
    spawn.mockReturnValue(failing);
    const first = execGh(['pr', 'list'], 5000, { backoffKey: 'github.com/o/r' });
    first.catch(() => {});
    failing.stderr.emit('data', Buffer.from(
      "GraphQL: Could not resolve to a Repository with the name 'o/r'. (repository)"
    ));
    failing.emit('close', 1);
    await expect(first).rejects.toMatchObject({ ghNoAccess: true, ghExitCode: 1 });

    // The very next call still SPAWNS — no cooldown was armed.
    const second = execGh(['pr', 'list'], 5000, { backoffKey: 'github.com/o/r' });
    second.catch(() => {});
    failing.emit('close', 1);
    // A real second attempt (gh's own exit), never the backoff short-circuit.
    await expect(second).rejects.toThrow(/exited with code 1/);
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('does not cool the key down when gh withholds a text for its escape bytes', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const refused = execGh(['pr', 'diff', '7'], 5000, { backoffKey: 'github.com/o/r' });
    refused.catch(() => {});
    child.stderr.emit('data', Buffer.from('the diff contains terminal escape sequences; pass --allow-escape-sequences to output it anyway'));
    child.emit('close', 1);
    await expect(refused).rejects.toThrow(/terminal escape sequences/);

    const again = execGh(['pr', 'diff', '7', '--allow-escape-sequences'], 5000, { backoffKey: 'github.com/o/r' });
    child.stdout.emit('data', Buffer.from('+text'));
    child.emit('close', 0);
    await expect(again).resolves.toBe('+text');
  });

  it('leaves an existing cooldown intact when a no-access failure follows a transient one', async () => {
    // `settle(null)` preserves prior backoff rather than clearing it: a repo that
    // blipped and then answered 404 must still serve out the transient cooldown.
    const blip = makeChild();
    spawn.mockReturnValueOnce(blip);
    const first = execGh(['pr', 'list'], 5000, { backoffKey: 'mixed-repo' });
    first.catch(() => {});
    blip.stderr.emit('data', Buffer.from('connect: connection reset'));
    blip.emit('close', 1);
    await expect(first).rejects.toThrow(/connection reset/);

    await expect(execGh(['pr', 'list'], 5000, { backoffKey: 'mixed-repo' }))
      .rejects.toThrow(/backing off/);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('records a child error only once when close follows it', async () => {
    const failing = makeChild();
    spawn.mockReturnValueOnce(failing);
    const first = execGh(['pr', 'list'], 5000, { backoffKey: 'github.com/o/r' });
    failing.emit('error', new Error('spawn gh ENOENT'));
    await expect(first).rejects.toThrow(/ENOENT/);

    // ChildProcess emits close after error; it must not settle this invocation again.
    failing.emit('close', 0);
    await expect(execGh(['pr', 'list'], 5000, { backoffKey: 'github.com/o/r' }))
      .rejects.toThrow(/backing off/);
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it.each([
    [null, 'SIGTERM', false],
    [null, 'SIGKILL', true],
    [1, null, true]
  ])('does not back off cancellation (code %s, signal %s, shutdown %s)', async (code, signal, shutdown) => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const pending = execGh(['pr', 'list'], 5000, { backoffKey: 'cancelled-repo' });
    if (shutdown) markHostShuttingDown();
    child.emit('close', code, signal);
    resetHostShutdownFlagForTests();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(vi.getTimerCount()).toBe(0);

    const retryChild = makeChild();
    spawn.mockReturnValue(retryChild);
    const retry = execGh(['pr', 'list'], 5000, { backoffKey: 'cancelled-repo' });
    retryChild.emit('close', 0);
    await expect(retry).resolves.toBe('');
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('preserves a successful result completed during graceful shutdown', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const pending = execGh(['pr', 'list'], 5000, { backoffKey: 'finishing-repo' });
    child.stdout.emit('data', '[]');
    markHostShuttingDown();
    child.emit('close', 0, null);
    resetHostShutdownFlagForTests();
    await expect(pending).resolves.toBe('[]');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps unexpected signal failures visible and subject to backoff', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const pending = execGh(['pr', 'list'], 5000, { backoffKey: 'crashed-repo' });
    child.emit('close', null, 'SIGSEGV');
    await expect(pending).rejects.toThrow('signal SIGSEGV');
    await expect(execGh(['pr', 'list'], 5000, { backoffKey: 'crashed-repo' })).rejects.toThrow('backing off');
  });

  it('spawns again once the backoff window elapses', async () => {
    const failing = makeChild();
    spawn.mockReturnValueOnce(failing);
    const first = execGh(['pr', 'list'], 5000, { backoffKey: 'github.com/o/r' });
    first.catch(() => {});
    failing.emit('close', 1);
    await expect(first).rejects.toThrow();

    vi.advanceTimersByTime(31_000); // past the 30s base cooldown for one failure

    const succeeding = makeChild();
    spawn.mockReturnValueOnce(succeeding);
    const second = execGh(['pr', 'list'], 5000, { backoffKey: 'github.com/o/r' });
    succeeding.emit('close', 0);
    await expect(second).resolves.toBe('');
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('clears the backoff on success so a later failure starts a fresh cooldown', async () => {
    const ok = makeChild();
    spawn.mockReturnValueOnce(ok);
    const p1 = execGh(['pr', 'list'], 5000, { backoffKey: 'github.com/o/r' });
    ok.emit('close', 0);
    await expect(p1).resolves.toBe('');

    const ok2 = makeChild();
    spawn.mockReturnValueOnce(ok2);
    const p2 = execGh(['pr', 'list'], 5000, { backoffKey: 'github.com/o/r' });
    ok2.emit('close', 0);
    await expect(p2).resolves.toBe('');
    expect(spawn).toHaveBeenCalledTimes(2); // no backoff was ever armed
  });

  it('never backs off a call with no backoffKey — one-off/mutating calls opt out', async () => {
    const failing = makeChild();
    spawn.mockReturnValueOnce(failing);
    const p1 = execGh(['repo', 'create', 'o/r']);
    p1.catch(() => {});
    failing.emit('close', 1);
    await expect(p1).rejects.toThrow();

    const failing2 = makeChild();
    spawn.mockReturnValueOnce(failing2);
    const p2 = execGh(['repo', 'create', 'o/r']);
    p2.catch(() => {});
    failing2.emit('close', 1);
    await expect(p2).rejects.toThrow(/exited with code 1/); // real second attempt, not a backoff rejection
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('honors a caller-supplied backoffMaxMs instead of the default cap', async () => {
    // Regression for a real defect: a caller whose own retry interval exceeds
    // the default 15-min cap (e.g. updateChecker's 30-min scheduler) would see
    // the cooldown always expire before its next attempt, making the backoff a
    // silent no-op — a real gh call fires every tick regardless of consecutive
    // failures. A longer backoffMaxMs must actually widen the window past what
    // the default cap would allow.
    //
    // 6 consecutive failures push the uncapped exponential delay (30s * 2^5 =
    // 960s = 16min) past the DEFAULT 15-min cap but under a 60-min custom cap —
    // the exact boundary where the two caps disagree. Each iteration advances
    // time past its own delay first, so the prior failure's cooldown never
    // blocks the next attempt from actually spawning.
    for (let i = 0; i < 6; i++) {
      const uncappedDelay = 30_000 * 2 ** i;
      if (i > 0) vi.advanceTimersByTime(uncappedDelay + 1000);
      const failing = makeChild();
      spawn.mockReturnValueOnce(failing);
      const attempt = execGh(['api', 'releases/latest'], 5000, { backoffKey: 'k', backoffMaxMs: 60 * 60 * 1000 });
      attempt.catch(() => {});
      failing.emit('close', 1);
      await expect(attempt).rejects.toThrow();
    }
    expect(spawn).toHaveBeenCalledTimes(6);

    // Past the 15-min DEFAULT cap (which would have already expired and let a
    // real 7th attempt through) but short of the 16-min delay the custom
    // 60-min cap actually applies.
    vi.advanceTimersByTime(15 * 60 * 1000 + 1000);
    await expect(execGh(['api', 'releases/latest'], 5000, { backoffKey: 'k', backoffMaxMs: 60 * 60 * 1000 }))
      .rejects.toThrow(/backing off/);
    expect(spawn).toHaveBeenCalledTimes(6); // still no 7th spawn — the custom cap, not the default, governed this
  });
});

describe('execGh rate limit and call accounting', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    __resetGhCallBackoff();
    __resetGhHealthCache();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    __resetGhCallBackoff();
    __resetGhHealthCache();
  });

  it('types a rate-limited exit and later quota refusals as HTTP 503 carrying retryAt', async () => {
    const failing = makeChild();
    spawn.mockReturnValueOnce(failing).mockReturnValueOnce(makeChild());
    const first = execGh(['api', 'repos/o/r'], 5000);
    first.catch(() => {});
    failing.stderr.emit('data', Buffer.from('HTTP 403: API rate limit exceeded for user ID 1'));
    failing.emit('close', 1);
    const limited = await first.catch((err) => err);
    expect(limited).toMatchObject({ status: 503, code: 'GITHUB_QUOTA_WAIT', ghExitCode: 1 });
    expect(limited.retryAt).toBeGreaterThan(Date.now());
    expect(limited.context.retryAt).toBe(limited.retryAt);

    const refused = await execGh(['pr', 'list'], 5000).catch((err) => err);
    expect(refused).toMatchObject({ status: 503, code: 'GITHUB_QUOTA_WAIT', context: { retryAt: refused.retryAt } });
    expect(refused.retryAt).toBeGreaterThan(Date.now());
  });

  it('backs off every caller until the probed reset and logs that time once', async () => {
    const failing = makeChild();
    const probe = makeChild();
    spawn.mockReturnValueOnce(failing).mockReturnValueOnce(probe);
    const resetSec = Math.floor(Date.now() / 1000) + 180;
    const first = execGh(['api', 'repos/o/r'], 5000);
    first.catch(() => {});
    failing.stderr.emit('data', Buffer.from('HTTP 403: API rate limit exceeded for user ID 1'));
    failing.emit('close', 1);
    await expect(first).rejects.toThrow(/API rate limit exceeded/);

    await expect(execGh(['pr', 'list'], 5000)).rejects.toThrow(/after the GitHub API rate limit/);
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(console.log).not.toHaveBeenCalled();

    probe.stdout.emit('data', Buffer.from(JSON.stringify({
      resources: { core: { limit: 5000, remaining: 0, reset: resetSec, used: 5000 } },
    })));
    probe.emit('close', 0);
    await Promise.resolve();

    const until = new Date(resetSec * 1000).toISOString();
    expect(console.log).toHaveBeenCalledTimes(1);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining(`until ${until}`));
    await expect(execGh(['issue', 'list'], 5000)).rejects.toThrow(until);
    expect(spawn).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(181_000);
    const after = makeChild();
    spawn.mockReturnValueOnce(after);
    const again = execGh(['api', 'repos/o/r'], 5000);
    after.emit('close', 0);
    await expect(again).resolves.toBe('');
  });

  it('blocks only the exhausted API bucket and credential on the affected host', async () => {
    const failed = makeChild();
    const probe = makeChild();
    const graphql = makeChild();
    const otherCredential = makeChild();
    const enterprise = makeChild();
    spawn.mockReturnValueOnce(failed).mockReturnValueOnce(probe).mockReturnValueOnce(graphql)
      .mockReturnValueOnce(otherCredential).mockReturnValueOnce(enterprise);
    const env = { GH_TOKEN: 'fixture-account-one' };
    const attempt = execGh(['api', '--hostname', 'github.com', 'repos/o/r'], 5000, { env });
    failed.stderr.emit('data', Buffer.from('HTTP 403: API rate limit exceeded'));
    failed.emit('close', 1);
    await expect(attempt).rejects.toMatchObject({ code: 'GITHUB_QUOTA_WAIT' });
    expect(spawn.mock.calls[1][1]).toEqual(['api', 'rate_limit', '--hostname', 'github.com']);
    const reset = Math.floor(Date.now() / 1000) + 180;
    probe.stdout.emit('data', Buffer.from(JSON.stringify({ resources: { core: { remaining: 0, reset } } })));
    probe.emit('close', 0);
    await Promise.resolve();
    await expect(execGh(['api', 'user'], 5000, { env })).rejects.toMatchObject({ code: 'GITHUB_QUOTA_WAIT', retryAt: reset * 1000 });
    for (const [child, args, opts] of [
      [graphql, ['api', 'graphql'], { env }],
      [otherCredential, ['api', 'user'], { env: { GH_TOKEN: 'fixture-account-two' } }],
      [enterprise, ['api', 'user', '--hostname', 'github.example.test'], { env }],
    ]) {
      const read = execGh(args, 5000, opts);
      child.emit('close', 0);
      await expect(read).resolves.toBe('');
    }
  });

  it('shares overlapping lists, isolates credentials, and reads fresh after settling', async () => {
    const first = makeChild();
    const otherAccount = makeChild();
    const refresh = makeChild();
    spawn.mockReturnValueOnce(first).mockReturnValueOnce(otherAccount).mockReturnValueOnce(refresh);
    const args = ['issue', 'list', '--repo', 'github.com/example/widget'];
    const env = { GH_TOKEN: 'fixture-first' };
    const batch = Array.from({ length: 12 }, () => execGh(args, 5000, { env }));
    const isolated = execGh(args, 5000, { env: { GH_TOKEN: 'fixture-other' } });
    expect(spawn).toHaveBeenCalledTimes(2);
    first.stdout.emit('data', Buffer.from('[1]'));
    first.emit('close', 0);
    otherAccount.stdout.emit('data', Buffer.from('[2]'));
    otherAccount.emit('close', 0);
    expect(await Promise.all(batch)).toEqual(Array(12).fill('[1]'));
    await expect(isolated).resolves.toBe('[2]');
    const fresh = execGh(args, 5000, { env });
    expect(spawn).toHaveBeenCalledTimes(3);
    refresh.stdout.emit('data', Buffer.from('[3]'));
    refresh.emit('close', 0);
    await expect(fresh).resolves.toBe('[3]');
  });

  it('bounds distinct detector reads and checks quota again before launching queued reads', async () => {
    const children = Array.from({ length: 4 }, makeChild);
    for (const child of children) spawn.mockReturnValueOnce(child);
    const attempts = Array.from({ length: 6 }, (_, index) => execGh([
      'api', `repos/example/widget/issues/${index + 1}`, '--include',
    ], 5000, { coalesceRead: true }));
    const outcomes = Promise.allSettled(attempts);
    expect(spawn).toHaveBeenCalledTimes(4);
    children[0].stderr.emit('data', Buffer.from('HTTP 429'));
    children[0].stdout.emit('data', Buffer.from('HTTP/2.0 429 Too Many Requests\r\nRetry-After: 120\r\n\r\n{}'));
    children[0].emit('close', 1);
    for (const child of children.slice(1)) child.emit('close', 0);
    const settled = await outcomes;
    expect(settled.slice(4)).toEqual(Array.from({ length: 2 }, () => expect.objectContaining({
      status: 'rejected', reason: expect.objectContaining({ code: 'GITHUB_QUOTA_WAIT' }),
    })));
    expect(spawn).toHaveBeenCalledTimes(4);
  });

  it('routes gh pr view with backoffKey through shared read admission and enforces secondary rate limits and backoff on queued calls', async () => {
    const children = Array.from({ length: 4 }, makeChild);
    for (const child of children) spawn.mockReturnValueOnce(child);
    const attempts = Array.from({ length: 6 }, (_, index) => execGh([
      'pr', 'view', String(index + 1), '--repo', 'github.com/example/widget', '--json', 'state',
    ], 5000, { backoffKey: `github.com/example/repo-${index + 1}` }));
    const outcomes = Promise.allSettled(attempts);
    // Bounded by shared ghReadBudget (MAX_READS = 4) despite backoffKey being set.
    expect(spawn).toHaveBeenCalledTimes(4);
    children[0].stderr.emit('data', Buffer.from('HTTP 429: secondary rate limit'));
    children[0].emit('close', 1);
    for (const child of children.slice(1)) {
      child.stdout.emit('data', Buffer.from('{"state":"OPEN"}'));
      child.emit('close', 0);
    }
    const settled = await outcomes;
    expect(settled.slice(4)).toEqual(Array.from({ length: 2 }, () => expect.objectContaining({
      status: 'rejected', reason: expect.objectContaining({ code: 'GITHUB_QUOTA_WAIT' }),
    })));
    expect(spawn).toHaveBeenCalledTimes(4);
  });

  it('rejects queued gh pr view calls at admission time when an earlier sibling arms backoffKey', async () => {
    const children = Array.from({ length: 4 }, makeChild);
    for (const child of children) spawn.mockReturnValueOnce(child);
    const attempts = Array.from({ length: 5 }, (_, index) => execGh([
      'pr', 'view', String(index + 1), '--repo', 'github.com/example/widget', '--json', 'state',
    ], 5000, { backoffKey: 'github.com/example/widget' }));
    const outcomes = Promise.allSettled(attempts);
    expect(spawn).toHaveBeenCalledTimes(4);
    children[0].stderr.emit('data', Buffer.from('transient network error'));
    children[0].emit('close', 1);
    // Let the freed slot admit attempt[4] while backoffKey is armed.
    await Promise.resolve();
    await Promise.resolve();
    for (const child of children.slice(1)) {
      child.stdout.emit('data', Buffer.from('{"state":"OPEN"}'));
      child.emit('close', 0);
    }
    const settled = await outcomes;
    expect(settled[4]).toMatchObject({
      status: 'rejected',
      reason: expect.objectContaining({ code: 'GH_BACKOFF_ACTIVE' }),
    });
    expect(spawn).toHaveBeenCalledTimes(4);
  });

  it('returns the discovered reset on the first failed list and does not respawn during quota wait', async () => {
    const list = makeChild();
    const probe = makeChild();
    spawn.mockReturnValueOnce(list).mockReturnValueOnce(probe);
    const args = ['issue', 'list', '--repo', 'github.com/example/widget'];
    const outstanding = execGh(args);
    list.stderr.emit('data', Buffer.from('HTTP 403: API rate limit exceeded'));
    list.emit('close', 1);
    const reset = Math.floor(Date.now() / 1000) + 360;
    probe.stdout.emit('data', Buffer.from(JSON.stringify({ resources: { graphql: { remaining: 0, reset } } })));
    probe.emit('close', 0);
    const quota = { code: 'GITHUB_QUOTA_WAIT', retryAt: reset * 1000 };
    await expect(outstanding).rejects.toMatchObject(quota);
    await expect(execGh(args)).rejects.toMatchObject(quota);
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('honors the Retry-After response header for a secondary limit without a quota probe', async () => {
    const child = makeChild();
    spawn.mockReturnValueOnce(child);
    const started = Date.now();
    const attempt = execGh(['api', 'repos/o/r', '--include'], 5000, { env: {} });
    child.stdout.emit('data', Buffer.from('HTTP/2.0 429 Too Many Requests\r\nRetry-After: 120\r\n\r\n{}'));
    child.stderr.emit('data', Buffer.from('HTTP 429'));
    child.emit('close', 1);
    await expect(attempt).rejects.toMatchObject({ retryAt: started + 120_000 });
    await expect(execGh(['api', 'graphql'], 5000, { env: {} })).rejects.toMatchObject({ code: 'GITHUB_QUOTA_WAIT' });
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  it('uses a successful API response to keep the remaining core budget available for interactive reads', async () => {
    const child = makeChild();
    const interactive = makeChild();
    spawn.mockReturnValueOnce(child).mockReturnValueOnce(interactive);
    const env = { GH_TOKEN: 'fixture-budget' };
    const reset = Math.floor(Date.now() / 1000) + 180;
    const api = ['api', 'repos/example/widget/issues', '--include'];
    const first = execGh(api, 5000, { env, coalesceRead: true });
    child.stdout.emit('data', Buffer.from(
      `HTTP/2.0 200 OK\r\nX-RateLimit-Resource: core\r\nX-RateLimit-Limit: 10\r\nX-RateLimit-Remaining: 1\r\nX-RateLimit-Reset: ${reset}\r\n\r\n[]`,
    ));
    child.emit('close', 0);
    await expect(first).resolves.toContain('200 OK');
    await expect(execGh(api, 5000, { env, coalesceRead: true })).rejects.toMatchObject({
      code: 'GITHUB_QUOTA_WAIT', retryAt: reset * 1000,
    });
    expect(spawn).toHaveBeenCalledTimes(1);
    const manual = execGh(api, 5000, { env, coalesceRead: true, interactive: true });
    interactive.emit('close', 0);
    await expect(manual).resolves.toBe('');
    expect(spawn).toHaveBeenCalledTimes(2);
  });

  it('counts api, pr and issue calls by the caller outside github.js', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const first = execGh(['api', 'user', '--jq', '.login'], 5000);
    child.stdout.emit('data', Buffer.from('octocat'));
    child.emit('close', 0);
    await expect(first).resolves.toBe('octocat');
    const secondChild = makeChild();
    spawn.mockReturnValue(secondChild);
    const second = execGh(['pr', 'list'], 5000);
    secondChild.emit('close', 0);
    await second;
    const issueChild = makeChild();
    spawn.mockReturnValue(issueChild);
    const issue = getIssueDispatchHint(1);
    issueChild.stdout.emit('data', Buffer.from('{"labels":[]}'));
    issueChild.emit('close', 0);
    await expect(issue).resolves.toMatchObject({ status: 'known' });
    expect(ghCallAccountingSnapshot()).toEqual([
      expect.objectContaining({ caller: expect.stringContaining('github.test.js'), api: 1, pr: 1, issue: 1, total: 3 }),
    ]);
  });

  it('logs the top call sites once the accounting window elapses', async () => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const call = execGh(['pr', 'list'], 5000);
    child.emit('close', 0);
    await call;
    vi.advanceTimersByTime(15 * 60 * 1000);
    const next = makeChild();
    spawn.mockReturnValue(next);
    const second = execGh(['issue', 'view', '1'], 5000);
    next.emit('close', 0);
    await second;
    expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/📊 gh calls 0 api, 1 pr, 0 issue/));
  });

  it('bounds read-only gh api GET calls to 4 concurrent spawns without single-flight coalescing', async () => {
    const activeChildren = Array.from({ length: 10 }, makeChild);
    for (const child of activeChildren) spawn.mockReturnValueOnce(child);
    const args = ['api', '--hostname', 'github.com', '--method', 'GET', 'repos/example/widget/collaborators/alice/permission'];
    const pending = Array.from({ length: 10 }, () => execGh(args, 5000));
    expect(spawn).toHaveBeenCalledTimes(4);

    let completed = 0;
    while (completed < 10) {
      const child = activeChildren[completed];
      expect(spawn.mock.calls.length - completed).toBeLessThanOrEqual(4);
      child.stdout.emit('data', Buffer.from(`{"n":${completed}}`));
      child.emit('close', 0);
      completed++;
      await Promise.resolve();
      await Promise.resolve();
    }
    const results = await Promise.all(pending);
    expect(spawn).toHaveBeenCalledTimes(10);
    expect(results).toHaveLength(10);
  });

  it('bypasses ghReadBudget for mutating gh api calls, rate-limit probes, and local commands', async () => {
    const heldReads = Array.from({ length: 4 }, makeChild);
    for (const child of heldReads) spawn.mockReturnValueOnce(child);
    const reads = Array.from({ length: 4 }, (_, index) => execGh([
      'api', '--hostname', 'github.com', `repos/example/widget/issues/${index + 1}`,
    ], 5000));
    expect(spawn).toHaveBeenCalledTimes(4);

    const bypassCases = [
      [['api', '--method', 'POST', 'repos/o/r/issues'], {}],
      [['api', '-X', 'PATCH', 'repos/o/r/issues/1'], {}],
      [['api', '--method=PUT', 'repos/o/r/subscription'], {}],
      [['api', '-XDELETE', 'repos/o/r/subscription'], {}],
      [['api', 'repos/o/r/issues', '--field', 'title=hi'], {}],
      [['api', 'repos/o/r/issues', '-f', 'title=hi'], {}],
      [['api', 'repos/o/r/issues', '-F', 'num=1'], {}],
      [['api', 'repos/o/r/issues', '--raw-field', 'title=hi'], {}],
      [['api', '--input', '-', 'repos/o/r/pulls/1/reviews'], { input: '{"event":"APPROVE"}' }],
      [['api', 'rate_limit', '--hostname', 'github.com'], {}],
      [['api', '--method', 'GET', 'rate_limit', '--hostname', 'github.com'], {}],
      [['auth', 'token'], {}],
      [['api', '--method', 'POST', 'repos/o/r/issues'], { coalesceRead: true }],
    ];

    for (const [args, opts] of bypassCases) {
      const child = makeChild();
      spawn.mockReturnValueOnce(child);
      const before = spawn.mock.calls.length;
      const call = execGh(args, 5000, opts);
      expect(spawn).toHaveBeenCalledTimes(before + 1);
      child.stdout.emit('data', Buffer.from('ok'));
      child.emit('close', 0);
      await expect(call).resolves.toBe('ok');
    }

    for (const child of heldReads) child.emit('close', 0);
    await Promise.all(reads);
  });

  it('penalizes ghReadBudget concurrency on secondary rate limit from a collaborator lookup', async () => {
    const env = { GH_TOKEN: 'fixture-secondary-penalty' };
    const rateLimited = makeChild();
    spawn.mockReturnValueOnce(rateLimited);
    const lookup = execGh([
      'api', '--hostname', 'github.com', '--method', 'GET', 'repos/example/widget/collaborators/alice/permission',
    ], 5000, { env });
    rateLimited.stderr.emit('data', Buffer.from('HTTP 429: You have exceeded a secondary rate limit\nRetry-After: 5'));
    rateLimited.emit('close', 1);
    await expect(lookup).rejects.toMatchObject({ code: 'GITHUB_QUOTA_WAIT' });

    vi.advanceTimersByTime(6000);
    const nextChildren = Array.from({ length: 4 }, makeChild);
    for (const child of nextChildren) spawn.mockReturnValueOnce(child);
    const batch = Array.from({ length: 4 }, (_, index) => execGh([
      'api', '--hostname', 'github.com', '--method', 'GET', `repos/example/widget/collaborators/user-${index}/permission`,
    ], 5000, { env }));
    // Penalized from MAX_READS (4) down to 2 concurrent reads for this credential scope.
    expect(spawn).toHaveBeenCalledTimes(3);
    nextChildren[0].emit('close', 0);
    nextChildren[1].emit('close', 0);
    await Promise.resolve();
    await Promise.resolve();
    expect(spawn).toHaveBeenCalledTimes(5);
    nextChildren[2].emit('close', 0);
    nextChildren[3].emit('close', 0);
    await Promise.all(batch);
  });

  it('prioritizes interactive gh api reads ahead of queued background gh api reads', async () => {
    const active = Array.from({ length: 4 }, makeChild);
    const queuedInteractive = makeChild();
    const queuedBackground = makeChild();
    spawn
      .mockReturnValueOnce(active[0])
      .mockReturnValueOnce(active[1])
      .mockReturnValueOnce(active[2])
      .mockReturnValueOnce(active[3])
      .mockReturnValueOnce(queuedInteractive)
      .mockReturnValueOnce(queuedBackground);

    const running = active.map((_, i) => execGh(['api', `repos/o/r/issues/${i + 1}`], 5000));
    const background = execGh(['api', 'repos/o/r/collaborators/bg/permission'], 5000);
    const interactive = execGh(['api', 'repos/o/r/collaborators/ui/permission'], 5000, { interactive: true });
    expect(spawn).toHaveBeenCalledTimes(4);

    active[0].emit('close', 0);
    await Promise.resolve();
    await Promise.resolve();
    expect(spawn).toHaveBeenCalledTimes(5);
    expect(spawn.mock.calls[4][1]).toContain('repos/o/r/collaborators/ui/permission');

    queuedInteractive.emit('close', 0);
    for (const child of active.slice(1)) child.emit('close', 0);
    await Promise.resolve();
    await Promise.resolve();
    queuedBackground.emit('close', 0);
    await Promise.all([...running, background, interactive]);
  });

  it('preserves AbortSignal cancellation on read-only gh api calls without spawning', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(execGh(['api', '--method', 'GET', 'repos/o/r/collaborators/alice/permission'], 5000, {
      signal: controller.signal,
    })).rejects.toMatchObject({ name: 'AbortError' });
    expect(spawn).not.toHaveBeenCalled();
  });

  it('caps concurrent gh processes at 4 across an 8-app x 50-author batch', async () => {
    vi.useRealTimers();
    const { mapWithConcurrency } = await import('../../lib/mapWithConcurrency.js');
    const { createGithubActorTrust } = await import('../forgeActorTrust.js');
    let inFlight = 0;
    let peakInFlight = 0;
    spawn.mockImplementation((_cmd, args) => {
      const child = makeChild();
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      const endpoint = args.at(-1);
      const login = endpoint.split('/').at(-2);
      setTimeout(() => {
        inFlight--;
        child.stdout.emit('data', Buffer.from(JSON.stringify({ permission: 'read', user: { login } })));
        child.emit('close', 0);
      }, 1);
      return child;
    });

    try {
      const apps = Array.from({ length: 8 }, (_, index) => `app-${index + 1}`);
      const authors = Array.from({ length: 50 }, (_, index) => `contributor-${index + 1}`);
      const results = await mapWithConcurrency(apps, 4, async (appId) => {
        const trust = await createGithubActorTrust({
          runGh: (args) => execGh(args, 5000, { interactive: true }),
          host: 'github.com',
          repoFullName: `acme/${appId}`,
          currentUser: 'maintainer',
        });
        return mapWithConcurrency(authors, 4, (author) => trust.isTrusted(author));
      });

      expect(peakInFlight).toBeLessThanOrEqual(4);
      expect(peakInFlight).toBe(4);
      expect(results).toHaveLength(8);
      expect(results.every(appVerdicts => appVerdicts.length === 50 && appVerdicts.every(v => v === false))).toBe(true);
      expect(spawn).toHaveBeenCalledTimes(400);
    } finally {
      spawn.mockReset();
    }
  });
});

// The merge-follow-up reaper turns "the forge says this PR is OPEN" into a
// needs-manual-finish failure and "we could not ask" into leave-prior-behavior-
// alone, so collapsing those two answers is the whole hazard this shape exists
// to prevent (same discipline as findPullRequestForBranch, #3358).
describe('getPullRequestState', () => {
  beforeEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    __resetGhCallBackoff();
    __resetGhHealthCache();
  });

  const run = (prRef, drive) => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const promise = getPullRequestState(prRef);
    // The read goes through prProbe's lazily imported helper, so gh is spawned a
    // microtask-turn later than the call; drive the child only once it exists.
    vi.waitFor(() => expect(spawn).toHaveBeenCalled()).then(() => drive(child));
    return promise;
  };

  it('reports a known MERGED state, upper-cased', async () => {
    await expect(run('https://example.test/o/r/pull/7', (c) => {
      c.stdout.emit('data', Buffer.from('{"state":"merged"}'));
      c.emit('close', 0);
    })).resolves.toEqual({ status: 'known', state: 'MERGED', detail: null });
  });

  it('reports a known OPEN state rather than collapsing it into "not merged"', async () => {
    const res = await run('7', (c) => {
      c.stdout.emit('data', Buffer.from('{"state":"OPEN"}'));
      c.emit('close', 0);
    });
    expect(res).toEqual({ status: 'known', state: 'OPEN', detail: null });
  });

  it('passes the PR reference straight to `gh pr view --json state`', async () => {
    await run('https://example.test/o/r/pull/7', (c) => {
      c.stdout.emit('data', Buffer.from('{"state":"MERGED"}'));
      c.emit('close', 0);
    });
    expect(spawn).toHaveBeenCalledWith(
      'gh',
      ['pr', 'view', 'https://example.test/o/r/pull/7', '--json', 'state'],
      expect.anything()
    );
  });

  it('reports unavailable — NOT a state — when gh fails (the firewalled-gh case)', async () => {
    const res = await run('7', (c) => {
      c.stderr.emit('data', Buffer.from('dial tcp: connect: bad file descriptor'));
      c.emit('close', 1);
    });
    expect(res.status).toBe('unavailable');
    expect(res.state).toBeNull();
    expect(res.detail).toMatch(/bad file descriptor/);
  });

  it('reports unavailable when a zero-exit gh emits nothing parseable', async () => {
    const res = await run('7', (c) => {
      c.stdout.emit('data', Buffer.from('not json'));
      c.emit('close', 0);
    });
    expect(res).toEqual({ status: 'unavailable', state: null, detail: 'gh returned unparseable output' });
  });

  it('reports unavailable without shelling out when given no reference', async () => {
    await expect(getPullRequestState('')).resolves.toEqual({ status: 'unavailable', state: null, detail: 'no PR reference' });
    expect(spawn).not.toHaveBeenCalled();
  });
});

// branch-reconcile's per-branch dispatch-hint line (#6373) reads exactly this
// answer, and a failed/unavailable read must be indistinguishable from "no
// labels" to that caller — never a thrown error, never a state that could be
// mistaken for a real (if empty) hint.
describe('getIssueDispatchHint', () => {
  beforeEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    __resetGhCallBackoff();
    __resetGhHealthCache();
  });

  const run = (issueNumber, drive) => {
    const child = makeChild();
    spawn.mockReturnValue(child);
    const promise = getIssueDispatchHint(issueNumber);
    drive(child);
    return promise;
  };

  it('recovers both axes from the issue\'s labels', async () => {
    const res = await run(77, (c) => {
      c.stdout.emit('data', Buffer.from(JSON.stringify({
        labels: [{ name: 'model:heavy' }, { name: 'effort:max' }, { name: 'area:cos-agents' }]
      })));
      c.emit('close', 0);
    });
    expect(res).toEqual({ status: 'known', model: 'heavy', effort: 'max' });
  });

  it('reports known with both axes null when the issue carries neither label', async () => {
    const res = await run(77, (c) => {
      c.stdout.emit('data', Buffer.from(JSON.stringify({ labels: [{ name: 'bug' }] })));
      c.emit('close', 0);
    });
    expect(res).toEqual({ status: 'known', model: null, effort: null });
  });

  it('ignores an unrecognized axis value rather than misreading it', async () => {
    const res = await run(77, (c) => {
      c.stdout.emit('data', Buffer.from(JSON.stringify({ labels: [{ name: 'model:huge' }] })));
      c.emit('close', 0);
    });
    expect(res).toEqual({ status: 'known', model: null, effort: null });
  });

  it('passes the issue number straight to `gh issue view --json labels`', async () => {
    await run(77, (c) => {
      c.stdout.emit('data', Buffer.from('{"labels":[]}'));
      c.emit('close', 0);
    });
    expect(spawn).toHaveBeenCalledWith('gh', ['issue', 'view', '77', '--json', 'labels'], expect.anything());
  });

  it('reports unavailable — never a thrown error — when gh fails', async () => {
    const res = await run(77, (c) => {
      c.stderr.emit('data', Buffer.from('dial tcp: connect: bad file descriptor'));
      c.emit('close', 1);
    });
    expect(res).toEqual({ status: 'unavailable', model: null, effort: null });
  });

  it('reports unavailable when a zero-exit gh emits nothing parseable', async () => {
    const res = await run(77, (c) => {
      c.stdout.emit('data', Buffer.from('not json'));
      c.emit('close', 0);
    });
    expect(res).toEqual({ status: 'unavailable', model: null, effort: null });
  });

  it('reports unavailable without shelling out when given no issue number', async () => {
    await expect(getIssueDispatchHint(null)).resolves.toEqual({ status: 'unavailable', model: null, effort: null });
    expect(spawn).not.toHaveBeenCalled();
  });
});

const childReturning = (stdout) => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.write = vi.fn();
  child.stdin.end = vi.fn();
  child.kill = vi.fn();
  queueMicrotask(() => {
    child.stdout.emit('data', Buffer.from(stdout));
    child.emit('close', 0);
  });
  return child;
};

const childFailing = (stderr) => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.write = vi.fn();
  child.stdin.end = vi.fn();
  child.kill = vi.fn();
  queueMicrotask(() => {
    child.stderr.emit('data', Buffer.from(stderr));
    child.emit('close', 1);
  });
  return child;
};

const hangingChild = () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.write = vi.fn();
  child.stdin.end = vi.fn();
  child.kill = vi.fn();
  return child;
};

describe('GitHub repository sync account selection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mock.spawn.mockReset();
    rmSync(reposFile(), { force: true });
    __resetGhCallBackoff();
    __resetGhHealthCache();
    seedRepos({
      repos: { 'legacy-owner/old-repo': { fullName: 'legacy-owner/old-repo' } },
      secrets: {},
      lastRepoSync: null,
      githubUser: 'legacy-owner',
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('targets github.com explicitly and reports when an environment token is in control', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-example-token');
    mock.spawn.mockImplementation(() => childReturning('example-user'));

    await expect(getGitHubAuthStatus()).resolves.toMatchObject({
      authenticated: true,
      login: 'example-user',
      credentialSource: 'env',
    });
    expect(mock.spawn.mock.calls[0][1]).toEqual([
      'api', 'user', '--hostname', 'github.com', '--jq', '.login',
    ]);
  });

  it('redacts command arguments from timeout errors and kill-failure logs', async () => {
    vi.useFakeTimers();
    const child = hangingChild();
    child.kill.mockImplementation(() => { throw new Error('simulated kill failure'); });
    mock.spawn.mockReturnValue(child);
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = execGh(['repo', 'list', 'private-account-name'], 10).catch(error => error);
    await vi.advanceTimersByTimeAsync(10);
    const error = await result;

    expect(error.message).toBe('gh command timed out after 10ms');
    expect(error.message).not.toContain('private-account-name');
    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('failed to kill timed-out gh command'));
    expect(errorLog.mock.calls.flat().join(' ')).not.toContain('private-account-name');
    errorLog.mockRestore();
    vi.useRealTimers();
  });

  it('gives an environment-specific remedy when GitHub rejects an overriding token', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-rejected-token');
    mock.spawn.mockImplementation(() => childFailing('HTTP 401: Bad credentials'));

    await expect(getGitHubAuthStatus()).resolves.toMatchObject({
      authenticated: false,
      status: 'not-authenticated',
      credentialSource: 'env',
      remedy: expect.stringMatching(/update or remove.*environment credential/i),
    });
  });

  it('refuses to sync cached owner data when gh is not authenticated', async () => {
    mock.spawn.mockImplementation(() => childFailing('You are not logged in. Run gh auth login.'));

    await expect(syncRepos()).rejects.toMatchObject({
      status: 401,
      code: 'GITHUB_NOT_AUTHENTICATED',
    });
    expect(mock.spawn).toHaveBeenCalledTimes(1);
    expect(mock.spawn.mock.calls[0][1]).toEqual([
      'api', 'user', '--hostname', 'github.com', '--jq', '.login',
    ]);
  });

  it('preserves the same quota wait on repo sync and cached mutations instead of falsely rejecting authentication', async () => {
    const before = persistedRepos();
    mock.spawn.mockImplementation(() => childFailing('HTTP 429: secondary rate limit'));
    const error = await syncRepos().catch(err => err);
    expect(error).toMatchObject({ status: 503, code: 'GITHUB_QUOTA_WAIT', retryAt: expect.any(Number) });
    expect(error.retryAt).toBeGreaterThan(Date.now());
    await expect(updateRepoFlags('legacy-owner/old-repo', { flags: { npmProject: true } })).rejects.toMatchObject({
      status: 503, code: 'GITHUB_QUOTA_WAIT', retryAt: error.retryAt,
    });
    expect(mock.spawn).toHaveBeenCalledTimes(1);
    expect(persistedRepos()).toEqual(before);
  });

  it('syncs the active gh account instead of the stored legacy owner', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-example-token');
    mock.spawn.mockImplementation((_command, args) => (
      args[0] === 'api' ? childReturning('example-user') : childReturning('[]')
    ));

    const result = await syncRepos();

    expect(mock.spawn).toHaveBeenNthCalledWith(
      1,
      'gh',
      ['api', 'user', '--hostname', 'github.com', '--jq', '.login'],
      expect.anything(),
    );
    expect(mock.spawn).toHaveBeenNthCalledWith(
      2,
      'gh',
      expect.arrayContaining(['repo', 'list', 'example-user']),
      expect.anything(),
    );
    expect(mock.spawn.mock.calls[1][1]).not.toContain('legacy-owner');
    expect(mock.spawn.mock.calls[1][2].env.GH_HOST).toBe('github.com');
    expect(result.githubUser).toBe('example-user');
    expect(result.repos).toEqual({});
  });

  it('pins a CLI account token into repository listing commands', async () => {
    vi.stubEnv('GH_TOKEN', '');
    vi.stubEnv('GITHUB_TOKEN', '');
    mock.spawn.mockImplementation((_command, args) => {
      if (args[0] === 'api') return childReturning('example-user');
      if (args[0] === 'auth') return childReturning('fake-pinned-token');
      return childReturning('[]');
    });

    await syncRepos();

    expect(mock.spawn.mock.calls[1][1]).toEqual([
      'auth', 'token', '--user', 'example-user', '--hostname', 'github.com',
    ]);
    expect(mock.spawn.mock.calls[2][2].env).toMatchObject({
      GH_HOST: 'github.com',
      GH_TOKEN: 'fake-pinned-token',
    });
    expect(mock.spawn.mock.calls[2][2].env.GITHUB_TOKEN).toBeUndefined();
  });

  it('falls back to the unqualified token command on a gh build without --user', async () => {
    vi.stubEnv('GH_TOKEN', '');
    vi.stubEnv('GITHUB_TOKEN', '');
    mock.spawn.mockImplementation((_command, args) => {
      if (args[0] === 'api') return childReturning('example-user');
      // Older gh: `auth token --user <login>` fails, but the unqualified form
      // (single active account) still resolves.
      if (args.includes('--user')) return childFailing('unknown flag: --user');
      if (args[0] === 'auth') return childReturning('fake-pinned-token');
      return childReturning('[]');
    });

    await syncRepos();

    expect(mock.spawn.mock.calls[2][1]).toEqual(['auth', 'token', '--hostname', 'github.com']);
    expect(mock.spawn.mock.calls[3][2].env).toMatchObject({
      GH_HOST: 'github.com',
      GH_TOKEN: 'fake-pinned-token',
    });
  });

  it('refuses to push secrets while cached repositories belong to another account', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-example-token');
    seedRepos({
      repos: {
        'legacy-owner/old-repo': {
          fullName: 'legacy-owner/old-repo',
          managedSecrets: ['EXAMPLE_SECRET'],
          isArchived: false,
        },
      },
      secrets: { EXAMPLE_SECRET: { hasValue: true } },
      lastRepoSync: null,
      githubUser: 'legacy-owner',
    });
    mock.spawn.mockImplementation(() => childReturning('example-user'));

    await expect(syncSecretToRepos('EXAMPLE_SECRET')).rejects.toMatchObject({
      status: 409,
      code: 'GITHUB_ACCOUNT_MISMATCH',
    });
    expect(mock.spawn).toHaveBeenCalledTimes(1);
  });

  it('does not store a secret when its automatic sync would target another account cache', async () => {
    mock.spawn.mockImplementation(() => childReturning('example-user'));

    await expect(setSecret('EXAMPLE_SECRET', 'replacement-fake-value')).rejects.toMatchObject({
      status: 409,
      code: 'GITHUB_ACCOUNT_MISMATCH',
    });
    expect(mock.updateSettings).not.toHaveBeenCalled();
    expect(persistedRepos().secrets).toEqual({});
  });

  it('refuses to archive a cached repository owned by another account', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-example-token');
    mock.spawn.mockImplementation(() => childReturning('example-user'));

    await expect(setRepoArchived('legacy-owner/old-repo', true)).rejects.toMatchObject({
      status: 409,
      code: 'GITHUB_ACCOUNT_MISMATCH',
    });
    expect(mock.spawn).toHaveBeenCalledTimes(1);
  });

  it('refuses to update flags on a cached repository owned by another account', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-example-token');
    mock.spawn.mockImplementation(() => childReturning('example-user'));

    await expect(updateRepoFlags('legacy-owner/old-repo', { flags: { npmProject: true } })).rejects.toMatchObject({
      status: 409,
      code: 'GITHUB_ACCOUNT_MISMATCH',
    });
  });

  it('refuses to update flags while gh is not authenticated', async () => {
    mock.spawn.mockImplementation(() => childFailing('You are not logged in. Run gh auth login.'));

    await expect(updateRepoFlags('legacy-owner/old-repo', { flags: { npmProject: true } })).rejects.toMatchObject({
      status: 401,
      code: 'GITHUB_NOT_AUTHENTICATED',
    });
  });

  it('refuses to archive a repository that is not in the authenticated account cache', async () => {
    seedRepos({
      repos: {},
      secrets: {},
      lastRepoSync: null,
      githubUser: 'example-user',
    });
    mock.spawn.mockImplementation(() => childReturning('example-user'));

    await expect(setRepoArchived('another-owner/unknown-repo', true)).rejects.toMatchObject({
      status: 404,
      code: 'REPO_NOT_FOUND',
    });
    expect(mock.spawn).not.toHaveBeenCalled();
  });

  it('archives a cached repository when the active account matches', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-example-token');
    seedRepos({
      repos: {
        'example-user/example-repo': {
          name: 'example-repo',
          fullName: 'example-user/example-repo',
          isArchived: false,
          flags: {},
          managedSecrets: [],
        },
      },
      secrets: {},
      lastRepoSync: null,
      githubUser: 'example-user',
    });
    mock.spawn.mockImplementation(() => childReturning('example-user'));

    await expect(setRepoArchived('example-user/example-repo', true)).resolves.toMatchObject({
      fullName: 'example-user/example-repo',
      isArchived: true,
    });
    expect(mock.spawn.mock.calls[1][1]).toEqual([
      'repo', 'archive', 'example-user/example-repo', '--yes',
    ]);
    expect(mock.spawn.mock.calls[1][2].env.GH_HOST).toBe('github.com');
  });

  it('pushes a secret only when the active account matches the repository cache', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-example-token');
    seedRepos({
      repos: {
        'example-user/example-repo': {
          name: 'example-repo',
          fullName: 'example-user/example-repo',
          isArchived: false,
          flags: {},
          managedSecrets: ['EXAMPLE_SECRET'],
        },
      },
      secrets: { EXAMPLE_SECRET: { hasValue: true } },
      lastRepoSync: null,
      githubUser: 'example-user',
    });
    mock.spawn.mockImplementation(() => childReturning('example-user'));

    await expect(syncSecretToRepos('EXAMPLE_SECRET')).resolves.toMatchObject({
      synced: 1,
      failed: 0,
    });
    expect(mock.spawn.mock.calls[1][1]).toEqual([
      'secret', 'set', 'EXAMPLE_SECRET', '--repo', 'example-user/example-repo',
    ]);
    expect(mock.spawn.mock.calls[1][2].env.GH_HOST).toBe('github.com');
    expect(mock.spawn.mock.calls[1][2].env.GH_TOKEN).toBe('fake-example-token');
  });

  it('bounds a hung secret push and releases later GitHub mutations', async () => {
    // Only the gh timeout is faked; the store's real file IO must keep running.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubEnv('GH_TOKEN', 'fake-example-token');
    seedRepos({
      repos: {
        'example-user/example-repo': {
          name: 'example-repo',
          fullName: 'example-user/example-repo',
          isArchived: false,
          flags: {},
          managedSecrets: ['EXAMPLE_SECRET'],
        },
      },
      secrets: { EXAMPLE_SECRET: { hasValue: true } },
      lastRepoSync: null,
      githubUser: 'example-user',
    });
    const pushSpawned = Promise.withResolvers();
    mock.spawn.mockImplementation((_command, args) => {
      if (args[0] !== 'secret') return childReturning('example-user');
      pushSpawned.resolve(true);
      return hangingChild();
    });

    try {
      const secretSync = syncSecretToRepos('EXAMPLE_SECRET');
      // Wait for real file IO and the spawn call before advancing the gh timeout.
      expect(await Promise.race([pushSpawned.promise, secretSync.then(() => false)])).toBe(true);
      await vi.advanceTimersByTimeAsync(60000);
      await expect(secretSync).resolves.toMatchObject({ synced: 0, failed: 1 });

      const flagsUpdate = updateRepoFlags('example-user/example-repo', { flags: { npmProject: true } });
      await expect(flagsUpdate).resolves.toMatchObject({ flags: { npmProject: true } });
    } finally {
      vi.useRealTimers();
    }
  });

  const listedRepos = (count) => Array.from({ length: count }, (_, index) => ({
    name: `repo-${index}`,
    nameWithOwner: `example-user/repo-${index}`,
    description: '',
    pushedAt: null,
    isArchived: false,
    isPrivate: false,
    isFork: false,
    parent: null,
    licenseInfo: null,
  }));

  it('does not delete cached repositories when the GitHub listing is actually truncated', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-example-token');
    seedRepos({
      repos: {
        'example-user/keep-me': {
          name: 'keep-me',
          fullName: 'example-user/keep-me',
          flags: {},
          managedSecrets: [],
        },
      },
      secrets: {},
      lastRepoSync: null,
      githubUser: 'example-user',
    });
    // The service now asks for REPO_SYNC_LIMIT + 1 so the extra row IS the
    // truncation signal — 201 here, not 200.
    const listed = listedRepos(201);
    mock.spawn.mockImplementation((_command, args) => (
      args[0] === 'api' ? childReturning('example-user') : childReturning(JSON.stringify(listed))
    ));

    const result = await syncRepos();

    expect(result.truncated).toBe(true);
    expect(result.repos['example-user/keep-me']).toBeTruthy();
    expect(Object.keys(result.repos)).toHaveLength(201); // 200 listed + 1 preserved
  });

  it('does not treat exactly REPO_SYNC_LIMIT repos as truncated', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-example-token');
    seedRepos({
      repos: {
        'example-user/deleted-on-github': {
          name: 'deleted-on-github',
          fullName: 'example-user/deleted-on-github',
          flags: {},
          managedSecrets: [],
        },
      },
      secrets: {},
      lastRepoSync: null,
      githubUser: 'example-user',
    });
    const listed = listedRepos(200);
    mock.spawn.mockImplementation((_command, args) => (
      args[0] === 'api' ? childReturning('example-user') : childReturning(JSON.stringify(listed))
    ));

    const result = await syncRepos();

    // Exactly 200 repos is a complete listing, not a truncated one — a repo
    // that genuinely no longer exists on GitHub is still pruned.
    expect(result.truncated).toBe(false);
    expect(result.repos['example-user/deleted-on-github']).toBeUndefined();
    expect(Object.keys(result.repos)).toHaveLength(200);
  });

  it('preserves a cached repo with configured flags or secrets when a scope-degraded credential omits it, but still prunes an unconfigured one', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-example-token');
    seedRepos({
      repos: {
        // Not returned by the (scope-limited) listing below, but carries user
        // configuration — must be preserved, not deleted, even though the
        // listing is NOT truncated.
        'example-user/private-configured': {
          name: 'private-configured',
          fullName: 'example-user/private-configured',
          flags: { npmProject: true },
          managedSecrets: ['NPM_TOKEN'],
        },
        // Also missing from the listing, but carries no configuration — a
        // real deletion (or an unconfigured repo made private by the same
        // scope loss) is still pruned rather than accumulating forever.
        'example-user/private-unconfigured': {
          name: 'private-unconfigured',
          fullName: 'example-user/private-unconfigured',
          flags: {},
          managedSecrets: [],
        },
      },
      secrets: {},
      lastRepoSync: null,
      githubUser: 'example-user',
    });
    // A credential that lost `repo` scope still exits 0 with a valid, public-
    // only, NON-truncated listing.
    mock.spawn.mockImplementation((_command, args) => (
      args[0] === 'api' ? childReturning('example-user') : childReturning('[]')
    ));

    const result = await syncRepos();

    expect(result.truncated).toBe(false);
    expect(result.repos['example-user/private-configured']).toMatchObject({
      flags: { npmProject: true },
      managedSecrets: ['NPM_TOKEN'],
    });
    expect(result.repos['example-user/private-unconfigured']).toBeUndefined();
    const persisted = persistedRepos();
    expect(persisted.repos['example-user/private-configured'].missingFromRemote).toEqual(expect.any(String));
  });

  const cachedRepo = (name, extra) => ({ name, fullName: `example-user/${name}`, flags: {}, managedSecrets: [], ...extra });
  const seedOwned = (...repos) => seedRepos({
    repos: Object.fromEntries(repos.map(r => [r.fullName, r])), secrets: {}, lastRepoSync: null, githubUser: 'example-user',
  });
  const listingIs = (listed) => mock.spawn.mockImplementation((_command, args) => (
    args[0] === 'api' ? childReturning('example-user') : childReturning(JSON.stringify(listed))
  ));

  it('drops a missing repo whose settings are all off, keeps one with a setting on, and clears the mark when found again', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-example-token');
    seedOwned(cachedRepo('all-off', { flags: { npmProject: false } }), cachedRepo('repo-0', { flags: { deploy: true } }));
    listingIs([]);

    const gone = await syncRepos();
    expect(gone.repos['example-user/all-off']).toBeUndefined();
    expect(gone.repos['example-user/repo-0'].missingFromRemote).toEqual(expect.any(String));

    listingIs(listedRepos(1));
    const found = await syncRepos();
    expect(found.repos['example-user/repo-0'].missingFromRemote).toBeUndefined();
    expect(persistedRepos().repos['example-user/repo-0'].missingFromRemote).toBeUndefined();
  });

  it('skips missing repos during a secret sync and names them', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-example-token');
    seedOwned(
      cachedRepo('here', { managedSecrets: ['EXAMPLE_SECRET'] }),
      cachedRepo('gone', { managedSecrets: ['EXAMPLE_SECRET'], missingFromRemote: '2026-01-01T00:00:00.000Z' }),
    );
    mock.spawn.mockImplementation(() => childReturning('example-user'));

    await expect(syncSecretToRepos('EXAMPLE_SECRET')).resolves.toEqual({
      synced: 1, failed: 0, errors: [], skipped: ['example-user/gone'],
    });
    const pushed = mock.spawn.mock.calls.filter(([, args]) => args[0] === 'secret').map(([, args]) => args.at(-1));
    expect(pushed).toEqual(['example-user/here']);
  });

  it('removes only a repo marked missing, without calling GitHub', async () => {
    seedOwned(cachedRepo('here'), cachedRepo('gone', { missingFromRemote: '2026-01-01T00:00:00.000Z' }));

    await expect(removeMissingRepo('example-user/here')).rejects.toMatchObject({ status: 409, code: 'REPO_NOT_MISSING' });
    await expect(removeMissingRepo('example-user/unknown')).rejects.toMatchObject({ status: 404 });
    await expect(removeMissingRepo('example-user/gone')).resolves.toEqual({ fullName: 'example-user/gone' });

    expect(Object.keys(persistedRepos().repos)).toEqual(['example-user/here']);
    expect(mock.spawn).not.toHaveBeenCalled();
  });

  it('deletes a saved secret from settings, metadata and every repo without calling GitHub', async () => {
    seedOwned(
      cachedRepo('npm', { flags: { npmProject: true }, managedSecrets: ['NPM_TOKEN', 'EXAMPLE_SECRET'] }),
      { ...cachedRepo('other', { managedSecrets: ['NPM_TOKEN'] }), fullName: 'legacy-owner/other' },
    );
    seedRepos({ ...persistedRepos(), secrets: { NPM_TOKEN: { hasValue: true }, EXAMPLE_SECRET: { hasValue: true } } });
    let settings = { theme: 'dark', secrets: { NPM_TOKEN: 'fake-npm-value', EXAMPLE_SECRET: 'fake-value' } };
    mock.getSettings.mockResolvedValueOnce(settings);
    mock.updateSettingsWith.mockImplementation(async (mutate) => { settings = await mutate(settings); });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    const result = await deleteSecret('NPM_TOKEN');

    expect(settings).toEqual({ theme: 'dark', secrets: { EXAMPLE_SECRET: 'fake-value' } });
    const persisted = persistedRepos();
    expect(Object.keys(persisted.secrets)).toEqual(['EXAMPLE_SECRET']);
    expect(persisted.repos['example-user/npm']).toMatchObject({ flags: { npmProject: false }, managedSecrets: ['EXAMPLE_SECRET'] });
    expect(persisted.repos['legacy-owner/other'].managedSecrets).toEqual([]);
    expect(Object.keys(result.repos)).toEqual(['example-user/npm']);
    expect(JSON.stringify([result, log.mock.calls])).not.toContain('fake-npm-value');
    expect(mock.spawn).not.toHaveBeenCalled();
    log.mockRestore();
  });

  it('answers 404 for an unknown secret name and writes nothing', async () => {
    seedOwned(cachedRepo('here'));

    await expect(deleteSecret('UNKNOWN_SECRET')).rejects.toMatchObject({ status: 404, code: 'SECRET_NOT_FOUND' });
    expect(mock.updateSettingsWith).not.toHaveBeenCalled();
  });

  it('rejects an unparseable repository listing instead of throwing a bare SyntaxError', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-example-token');
    seedRepos({
      repos: {}, secrets: {}, lastRepoSync: null, githubUser: 'example-user',
    });
    mock.spawn.mockImplementation((_command, args) => (
      args[0] === 'api' ? childReturning('example-user') : childReturning('not json')
    ));

    await expect(syncRepos()).rejects.toMatchObject({
      status: 502,
      code: 'GITHUB_LISTING_UNPARSEABLE',
    });
  });

  it('preserves another account\'s repository configuration across account switches', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-example-token');
    seedRepos({
      repos: {
        'legacy-owner/configured-repo': {
          name: 'configured-repo',
          fullName: 'legacy-owner/configured-repo',
          flags: { npmProject: true },
          managedSecrets: ['NPM_TOKEN'],
          lastSecretSync: '2026-01-01T00:00:00.000Z',
        },
      },
      secrets: {},
      lastRepoSync: null,
      githubUser: 'legacy-owner',
    });
    mock.spawn.mockImplementation((_command, args) => (
      args[0] === 'api' ? childReturning('example-user') : childReturning('[]')
    ));

    const result = await syncRepos();

    expect(result.repos).toEqual({});
    const persisted = persistedRepos();
    expect(persisted.repos['legacy-owner/configured-repo']).toMatchObject({
      flags: { npmProject: true },
      managedSecrets: ['NPM_TOKEN'],
      lastSecretSync: '2026-01-01T00:00:00.000Z',
    });
  });

  it('serializes concurrent updates to the shared repository cache', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-example-token');
    seedRepos({
      repos: {
        'example-user/example-repo': {
          name: 'example-repo',
          fullName: 'example-user/example-repo',
          flags: {},
          managedSecrets: [],
        },
      },
      secrets: {},
      lastRepoSync: null,
      githubUser: 'example-user',
    });
    mock.spawn.mockImplementation(() => childReturning('example-user'));

    await Promise.all([
      updateRepoFlags('example-user/example-repo', { flags: { deploy: true } }),
      updateRepoFlags('example-user/example-repo', { managedSecrets: ['EXAMPLE_SECRET'] }),
    ]);

    expect(persistedRepos().repos['example-user/example-repo']).toMatchObject({
      flags: { deploy: true },
      managedSecrets: ['EXAMPLE_SECRET'],
    });
  });
});

describe('GitHub mutation concurrency and per-resource locking', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mock.spawn.mockReset();
    rmSync(reposFile(), { force: true });
    __resetGhCallBackoff();
    __resetGhHealthCache();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const cachedRepo = (name, extra = {}) => ({
    name,
    fullName: `example-user/${name}`,
    isArchived: false,
    flags: {},
    managedSecrets: [],
    ...extra,
  });

  const seedAccount = (repos, secrets = {}) => seedRepos({
    repos: Object.fromEntries(repos.map(r => [r.fullName, r])),
    secrets,
    lastRepoSync: null,
    githubUser: 'example-user',
  });

  it('completes deleteSecret, removeMissingRepo, and setRepoArchived while a slow syncSecretToRepos is blocked at a completion barrier', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-example-token');
    seedAccount(
      [
        cachedRepo('secret-repo', { managedSecrets: ['SLOW_SECRET'] }),
        cachedRepo('other-repo'),
        cachedRepo('gone-repo', { missingFromRemote: '2026-01-01T00:00:00.000Z' }),
      ],
      {
        SLOW_SECRET: { hasValue: true },
        OTHER_SECRET: { hasValue: true },
      },
    );

    let settings = { secrets: { SLOW_SECRET: 'slow-val', OTHER_SECRET: 'other-val' } };
    mock.getSettings.mockImplementation(async () => structuredClone(settings));
    mock.updateSettingsWith.mockImplementation(async (mutate) => {
      settings = await mutate(structuredClone(settings));
      return settings;
    });

    const slowPushStarted = Promise.withResolvers();
    const slowPushBarrier = Promise.withResolvers();
    let slowPushCompleted = false;
    mock.spawn.mockImplementation((_command, args) => {
      if (args[0] === 'api') return childReturning('example-user');
      if (args[0] === 'secret') {
        const child = hangingChild();
        slowPushStarted.resolve(child);
        slowPushBarrier.promise.then(() => {
          slowPushCompleted = true;
          child.emit('close', 0);
        });
        return child;
      }
      if (args[0] === 'repo' && args[1] === 'archive') {
        return childReturning('');
      }
      return childReturning('');
    });

    const slowSync = syncSecretToRepos('SLOW_SECRET');
    await slowPushStarted.promise;

    const [deleted, removed, archived] = await Promise.all([
      deleteSecret('OTHER_SECRET'),
      removeMissingRepo('example-user/gone-repo'),
      setRepoArchived('example-user/other-repo', true),
    ]);

    // All three concurrent operations must finish before the slow secret push barrier is released.
    expect(slowPushCompleted).toBe(false);
    expect(deleted.name).toBe('OTHER_SECRET');
    expect(removed).toEqual({ fullName: 'example-user/gone-repo' });
    expect(archived).toMatchObject({ fullName: 'example-user/other-repo', isArchived: true });

    slowPushBarrier.resolve();
    await expect(slowSync).resolves.toMatchObject({ synced: 1, failed: 0 });
    expect(slowPushCompleted).toBe(true);
  });

  it('coalesces concurrent syncRepos calls for the same account into one gh repo list subprocess', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-example-token');
    seedAccount([]);

    const listChild = hangingChild();
    let repoListSpawns = 0;
    const listStarted = Promise.withResolvers();
    mock.spawn.mockImplementation((_command, args) => {
      if (args[0] === 'api') return childReturning('example-user');
      if (args[0] === 'repo' && args[1] === 'list') {
        repoListSpawns += 1;
        listStarted.resolve();
        return listChild;
      }
      return childReturning('');
    });

    const first = syncRepos();
    const second = syncRepos();
    await listStarted.promise;

    // Give the second call a turn to complete its auth probe and join the in-flight sync.
    await vi.waitFor(() => {
      const apiCalls = mock.spawn.mock.calls.filter(([, args]) => args[0] === 'api').length;
      expect(apiCalls).toBeGreaterThanOrEqual(1);
    });

    listChild.stdout.emit('data', Buffer.from(JSON.stringify([{
      name: 'shared-repo',
      nameWithOwner: 'example-user/shared-repo',
      description: 'desc',
      pushedAt: '2026-01-01T00:00:00Z',
      isArchived: false,
      isPrivate: false,
      isFork: false,
      parent: null,
      licenseInfo: null,
    }])));
    listChild.emit('close', 0);

    const [res1, res2] = await Promise.all([first, second]);
    expect(repoListSpawns).toBe(1);
    expect(res1).toEqual(res2);
    expect(res1.repos['example-user/shared-repo']).toMatchObject({ fullName: 'example-user/shared-repo' });
  });

  it('persists concurrent setSecret calls for different secrets without lost updates and overlaps their gh pushes', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-example-token');
    seedAccount([
      cachedRepo('repo-a', { managedSecrets: ['SECRET_A'] }),
      cachedRepo('repo-b', { managedSecrets: ['SECRET_B'] }),
    ]);

    // Simulate serialized read-modify-write in settings.js with async delay so
    // non-atomic getSettings + updateSettings would drop one of the writes.
    let settings = { secrets: {} };
    let settingsQueue = Promise.resolve();
    mock.getSettings.mockImplementation(async () => structuredClone(settings));
    mock.updateSettingsWith.mockImplementation((mutate) => {
      const next = settingsQueue.then(async () => {
        const current = structuredClone(settings);
        await new Promise((r) => setTimeout(r, 5));
        settings = await mutate(current);
        return settings;
      });
      settingsQueue = next.catch(() => {});
      return next;
    });

    const pushChildren = new Map();
    mock.spawn.mockImplementation((_command, args) => {
      if (args[0] === 'api') return childReturning('example-user');
      if (args[0] === 'secret') {
        const child = hangingChild();
        pushChildren.set(args[2], child);
        return child;
      }
      return childReturning('');
    });

    const setA = setSecret('SECRET_A', 'val-a');
    const setB = setSecret('SECRET_B', 'val-b');

    // Both secret pushes must start before either finishes (proving per-secret parallelism).
    await vi.waitFor(() => {
      expect(pushChildren.has('SECRET_A')).toBe(true);
      expect(pushChildren.has('SECRET_B')).toBe(true);
    });

    pushChildren.get('SECRET_A').emit('close', 0);
    pushChildren.get('SECRET_B').emit('close', 0);

    await expect(Promise.all([setA, setB])).resolves.toEqual([
      { synced: 1, failed: 0, errors: [], skipped: [] },
      { synced: 1, failed: 0, errors: [], skipped: [] },
    ]);

    expect(mock.updateSettings).not.toHaveBeenCalled();
    expect(settings.secrets).toEqual({ SECRET_A: 'val-a', SECRET_B: 'val-b' });
    expect(Object.keys(persistedRepos().secrets).sort()).toEqual(['SECRET_A', 'SECRET_B']);
  });

  it('serializes concurrent setSecret/syncSecretToRepos calls for the same secret name', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-example-token');
    seedAccount(
      [cachedRepo('repo-a', { managedSecrets: ['SAME_SECRET'] })],
      { SAME_SECRET: { hasValue: true } },
    );

    let settings = { secrets: { SAME_SECRET: 'v0' } };
    mock.getSettings.mockImplementation(async () => structuredClone(settings));
    mock.updateSettingsWith.mockImplementation(async (mutate) => {
      settings = await mutate(structuredClone(settings));
      return settings;
    });

    const secretChildren = [];
    mock.spawn.mockImplementation((_command, args) => {
      if (args[0] === 'api') return childReturning('example-user');
      if (args[0] === 'secret') {
        const child = hangingChild();
        secretChildren.push(child);
        return child;
      }
      return childReturning('');
    });

    const first = setSecret('SAME_SECRET', 'v1');
    const second = syncSecretToRepos('SAME_SECRET');

    await vi.waitFor(() => expect(secretChildren).toHaveLength(1));
    // While the first secret push is in flight, the second must not have spawned yet.
    await new Promise((r) => setTimeout(r, 20));
    expect(secretChildren).toHaveLength(1);

    secretChildren[0].emit('close', 0);
    await vi.waitFor(() => expect(secretChildren).toHaveLength(2));
    secretChildren[1].emit('close', 0);

    await expect(Promise.all([first, second])).resolves.toEqual([
      { synced: 1, failed: 0, errors: [], skipped: [] },
      { synced: 1, failed: 0, errors: [], skipped: [] },
    ]);
  });

  it('serializes concurrent setRepoArchived on the same repo in submission order while overlapping different repos', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-example-token');
    seedAccount([cachedRepo('repo-a'), cachedRepo('repo-b')]);

    const archiveCalls = [];
    mock.spawn.mockImplementation((_command, args) => {
      if (args[0] === 'api') return childReturning('example-user');
      if (args[0] === 'repo' && (args[1] === 'archive' || args[1] === 'unarchive')) {
        const child = hangingChild();
        archiveCalls.push({ cmd: args[1], repo: args[2], child });
        return child;
      }
      return childReturning('');
    });

    const firstA = setRepoArchived('example-user/repo-a', true);
    const secondA = setRepoArchived('example-user/repo-a', false);
    const firstB = setRepoArchived('example-user/repo-b', true);

    // First call on repo-a and call on repo-b must overlap, while second call on repo-a waits.
    await vi.waitFor(() => {
      expect(archiveCalls.some((c) => c.repo === 'example-user/repo-a' && c.cmd === 'archive')).toBe(true);
      expect(archiveCalls.some((c) => c.repo === 'example-user/repo-b' && c.cmd === 'archive')).toBe(true);
    });
    expect(archiveCalls.filter((c) => c.repo === 'example-user/repo-a')).toHaveLength(1);

    // Finish repo-b and the first repo-a call; only then should the second repo-a call spawn.
    archiveCalls.find((c) => c.repo === 'example-user/repo-b').child.emit('close', 0);
    archiveCalls.find((c) => c.repo === 'example-user/repo-a' && c.cmd === 'archive').child.emit('close', 0);

    await vi.waitFor(() => {
      expect(archiveCalls.filter((c) => c.repo === 'example-user/repo-a')).toHaveLength(2);
    });
    const unarchiveA = archiveCalls.find((c) => c.repo === 'example-user/repo-a' && c.cmd === 'unarchive');
    expect(unarchiveA).toBeTruthy();
    unarchiveA.child.emit('close', 0);

    const [resFirstA, resSecondA, resFirstB] = await Promise.all([firstA, secondA, firstB]);
    expect(resFirstA.isArchived).toBe(true);
    expect(resSecondA.isArchived).toBe(false);
    expect(resFirstB.isArchived).toBe(true);
    expect(persistedRepos().repos['example-user/repo-a'].isArchived).toBe(false);
    expect(persistedRepos().repos['example-user/repo-b'].isArchived).toBe(true);
  });

  it('allows deleteSecret during an in-flight syncSecretToRepos for the same secret and skips stale lastSecretSync', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-example-token');
    seedAccount(
      [cachedRepo('repo-a', { managedSecrets: ['SECRET_A'], lastSecretSync: null })],
      { SECRET_A: { hasValue: true } },
    );

    let settings = { secrets: { SECRET_A: 'secret-val-a' } };
    mock.getSettings.mockImplementation(async () => structuredClone(settings));
    mock.updateSettingsWith.mockImplementation(async (mutate) => {
      settings = await mutate(structuredClone(settings));
      return settings;
    });

    const pushStarted = Promise.withResolvers();
    mock.spawn.mockImplementation((_command, args) => {
      if (args[0] === 'api') return childReturning('example-user');
      if (args[0] === 'secret') {
        const child = hangingChild();
        pushStarted.resolve(child);
        return child;
      }
      return childReturning('');
    });

    const syncPromise = syncSecretToRepos('SECRET_A');
    const pushChild = await pushStarted.promise;

    // Deleting SECRET_A while its sync is in flight must complete immediately before gh closes.
    const deleteResult = await deleteSecret('SECRET_A');
    expect(deleteResult.name).toBe('SECRET_A');
    expect(persistedRepos().secrets.SECRET_A).toBeUndefined();
    expect(settings.secrets.SECRET_A).toBeUndefined();

    // Now finish the in-flight gh secret set; lastSecretSync must NOT be stamped for the deleted secret.
    pushChild.emit('close', 0);
    await expect(syncPromise).resolves.toMatchObject({ synced: 1, failed: 0 });
    expect(persistedRepos().repos['example-user/repo-a'].lastSecretSync).toBeNull();
    expect(persistedRepos().secrets.SECRET_A).toBeUndefined();
  });

  it('serializes deleteSecret and setSecret local mutations for the same key while keeping unrelated deletes unblocked', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-example-token');
    seedAccount(
      [cachedRepo('repo-a', { managedSecrets: ['SECRET_A'] })],
      { SECRET_A: { hasValue: true }, OTHER_SECRET: { hasValue: true } },
    );

    let settings = { secrets: { SECRET_A: 'v0', OTHER_SECRET: 'other-v0' } };
    mock.getSettings.mockImplementation(async () => structuredClone(settings));

    const setWriteEntered = Promise.withResolvers();
    const releaseSetWrite = Promise.withResolvers();
    let deleteSameEnteredSettings = false;

    mock.updateSettingsWith.mockImplementation(async (mutate) => {
      const probe = await mutate(structuredClone(settings));
      const isSetA = probe.secrets?.SECRET_A === 'v1' && settings.secrets?.SECRET_A !== 'v1';
      const isDeleteA = !Object.hasOwn(probe.secrets || {}, 'SECRET_A') && Object.hasOwn(settings.secrets || {}, 'SECRET_A');
      if (isSetA) {
        setWriteEntered.resolve();
        await releaseSetWrite.promise;
      } else if (isDeleteA) {
        deleteSameEnteredSettings = true;
      }
      settings = await mutate(structuredClone(settings));
      return settings;
    });

    mock.spawn.mockImplementation((_command, args) => {
      if (args[0] === 'api') return childReturning('example-user');
      return childReturning('');
    });

    const setPromise = setSecret('SECRET_A', 'v1');
    await setWriteEntered.promise;

    // Overlapping delete for the same key must wait behind setSecret's local mutation phase,
    // while an unrelated delete completes immediately.
    const deleteSamePromise = deleteSecret('SECRET_A');
    const deleteOtherResult = await deleteSecret('OTHER_SECRET');
    expect(deleteOtherResult.name).toBe('OTHER_SECRET');
    expect(settings.secrets.OTHER_SECRET).toBeUndefined();
    expect(persistedRepos().secrets.OTHER_SECRET).toBeUndefined();
    expect(deleteSameEnteredSettings).toBe(false);

    // Release setSecret's settings write; both local phases run strictly in order without interleaving.
    releaseSetWrite.resolve();
    const [deleteSameResult, setOutcome] = await Promise.allSettled([deleteSamePromise, setPromise]);
    expect(deleteSameResult.status).toBe('fulfilled');
    expect(deleteSameEnteredSettings).toBe(true);
    // Neither a hidden value in settings nor an orphaned hasValue record in github-repos.json may remain.
    expect(settings.secrets.SECRET_A).toBeUndefined();
    expect(persistedRepos().secrets.SECRET_A).toBeUndefined();
    // If delete ran before fanout read settings, setSecret fails closed with SECRET_NOT_CONFIGURED;
    // if fanout already started, lastSecretSync was skipped on the deleted secret.
    if (setOutcome.status === 'rejected') {
      expect(setOutcome.reason).toMatchObject({ status: 400, code: 'SECRET_NOT_CONFIGURED' });
    }
  });

  it('fails closed in setSecret when an account switch occurs between persistence and fanout', async () => {
    vi.stubEnv('GH_TOKEN', 'token-a');
    seedRepos({
      repos: {
        'account-a/repo-a': {
          name: 'repo-a',
          fullName: 'account-a/repo-a',
          isArchived: false,
          flags: {},
          managedSecrets: ['SHARED_KEY'],
        },
        'account-b/repo-b': {
          name: 'repo-b',
          fullName: 'account-b/repo-b',
          isArchived: false,
          flags: {},
          managedSecrets: ['SHARED_KEY'],
        },
      },
      secrets: {},
      lastRepoSync: null,
      githubUser: 'account-a',
    });

    let settings = { secrets: {} };
    mock.updateSettingsWith.mockImplementation(async (mutate) => {
      settings = await mutate(structuredClone(settings));
      return settings;
    });

    const fanoutReadEntered = Promise.withResolvers();
    const releaseFanoutRead = Promise.withResolvers();
    mock.getSettings.mockImplementation(async () => {
      fanoutReadEntered.resolve();
      await releaseFanoutRead.promise;
      return structuredClone(settings);
    });

    let secretPushSpawns = 0;
    mock.spawn.mockImplementation((_command, args, opts) => {
      const token = opts?.env?.GH_TOKEN;
      if (args[0] === 'api') {
        return childReturning(token === 'token-b' ? 'account-b' : 'account-a');
      }
      if (args[0] === 'repo' && args[1] === 'list') {
        const owner = args[2];
        return childReturning(JSON.stringify([{
          name: owner === 'account-b' ? 'repo-b' : 'repo-a',
          nameWithOwner: `${owner}/${owner === 'account-b' ? 'repo-b' : 'repo-a'}`,
          description: '',
          pushedAt: '2026-01-01T00:00:00Z',
          isArchived: false,
          isPrivate: false,
          isFork: false,
          parent: null,
          licenseInfo: null,
        }]));
      }
      if (args[0] === 'secret') {
        secretPushSpawns += 1;
        return childReturning('');
      }
      return childReturning('');
    });

    const setPromise = setSecret('SHARED_KEY', 'account-a-secret-value');
    await fanoutReadEntered.promise;

    // Switch active account to account-b and sync its repos between setSecret persistence and fanout.
    vi.stubEnv('GH_TOKEN', 'token-b');
    await syncRepos();
    expect(persistedRepos().githubUser).toBe('account-b');

    // Resume fanout; setSecret must retain account-a's pinned auth and fail closed instead of pushing to account-b.
    releaseFanoutRead.resolve();
    await expect(setPromise).rejects.toMatchObject({
      status: 409,
      code: 'GITHUB_ACCOUNT_MISMATCH',
    });
    expect(secretPushSpawns).toBe(0);
  });

  it('prevents a slow syncRepos from overwriting a newer setRepoArchived isArchived state', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-example-token');
    seedAccount([cachedRepo('repo-a', { isArchived: false })]);

    const listChild = hangingChild();
    const listStarted = Promise.withResolvers();
    mock.spawn.mockImplementation((_command, args) => {
      if (args[0] === 'api') return childReturning('example-user');
      if (args[0] === 'repo' && args[1] === 'list') {
        listStarted.resolve();
        return listChild;
      }
      if (args[0] === 'repo' && args[1] === 'archive') {
        return childReturning('');
      }
      return childReturning('');
    });

    const slowSync = syncRepos();
    await listStarted.promise;

    // Archive completes while the older repo listing is still in flight.
    const archived = await setRepoArchived('example-user/repo-a', true);
    expect(archived.isArchived).toBe(true);
    expect(persistedRepos().repos['example-user/repo-a'].isArchived).toBe(true);

    // Slow listing returns stale isArchived: false; cache must preserve the newer true state.
    listChild.stdout.emit('data', Buffer.from(JSON.stringify([{
      name: 'repo-a',
      nameWithOwner: 'example-user/repo-a',
      description: 'stale snapshot',
      pushedAt: '2026-01-01T00:00:00Z',
      isArchived: false,
      isPrivate: false,
      isFork: false,
      parent: null,
      licenseInfo: null,
    }])));
    listChild.emit('close', 0);

    const syncResult = await slowSync;
    expect(syncResult.repos['example-user/repo-a'].isArchived).toBe(true);
    expect(persistedRepos().repos['example-user/repo-a'].isArchived).toBe(true);
  });

  it('prevents a slow syncRepos for account A from overwriting a newer syncRepos for account B', async () => {
    vi.stubEnv('GH_TOKEN', 'token-a');
    seedAccount([]);

    const listAChild = hangingChild();
    const listAStarted = Promise.withResolvers();
    mock.spawn.mockImplementation((_command, args, opts) => {
      const token = opts?.env?.GH_TOKEN;
      if (args[0] === 'api') {
        return childReturning(token === 'token-b' ? 'account-b' : 'account-a');
      }
      if (args[0] === 'repo' && args[1] === 'list') {
        if (args[2] === 'account-a') {
          listAStarted.resolve();
          return listAChild;
        }
        return childReturning(JSON.stringify([{
          name: 'repo-b',
          nameWithOwner: 'account-b/repo-b',
          description: 'b repo',
          pushedAt: '2026-01-02T00:00:00Z',
          isArchived: false,
          isPrivate: false,
          isFork: false,
          parent: null,
          licenseInfo: null,
        }]));
      }
      return childReturning('');
    });

    const syncA = syncRepos();
    await listAStarted.promise;

    // Switch to account-b and complete a newer sync while account-a's listing is still pending.
    vi.stubEnv('GH_TOKEN', 'token-b');
    const syncB = await syncRepos();
    expect(syncB.githubUser).toBe('account-b');
    expect(persistedRepos().githubUser).toBe('account-b');

    // Now finish account-a's older listing; it must fail closed and leave account-b active.
    listAChild.stdout.emit('data', Buffer.from(JSON.stringify([{
      name: 'repo-a',
      nameWithOwner: 'account-a/repo-a',
      description: 'a repo',
      pushedAt: '2026-01-01T00:00:00Z',
      isArchived: false,
      isPrivate: false,
      isFork: false,
      parent: null,
      licenseInfo: null,
    }])));
    listAChild.emit('close', 0);

    await expect(syncA).rejects.toMatchObject({
      status: 409,
      code: 'GITHUB_ACCOUNT_MISMATCH',
    });
    expect(persistedRepos().githubUser).toBe('account-b');
    expect(persistedRepos().repos['account-b/repo-b']).toMatchObject({ fullName: 'account-b/repo-b' });
    expect(persistedRepos().repos['account-a/repo-a']).toBeUndefined();
  });

  it('bounds total concurrent gh secret set subprocesses across multiple secret keys', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-example-token');
    seedAccount(
      [
        cachedRepo('repo-1', { managedSecrets: ['SECRET_A'] }),
        cachedRepo('repo-2', { managedSecrets: ['SECRET_A'] }),
        cachedRepo('repo-3', { managedSecrets: ['SECRET_A'] }),
        cachedRepo('repo-4', { managedSecrets: ['SECRET_B'] }),
        cachedRepo('repo-5', { managedSecrets: ['SECRET_B'] }),
        cachedRepo('repo-6', { managedSecrets: ['SECRET_B'] }),
      ],
      {
        SECRET_A: { hasValue: true },
        SECRET_B: { hasValue: true },
      },
    );

    const settings = { secrets: { SECRET_A: 'val-a', SECRET_B: 'val-b' } };
    mock.getSettings.mockImplementation(async () => structuredClone(settings));

    const pendingChildren = [];
    let activePushes = 0;
    let maxActivePushes = 0;
    let totalSpawns = 0;
    mock.spawn.mockImplementation((_command, args) => {
      if (args[0] === 'api') return childReturning('example-user');
      if (args[0] === 'secret') {
        const child = hangingChild();
        activePushes += 1;
        totalSpawns += 1;
        maxActivePushes = Math.max(maxActivePushes, activePushes);
        pendingChildren.push(child);
        return child;
      }
      return childReturning('');
    });

    const syncA = syncSecretToRepos('SECRET_A');
    const syncB = syncSecretToRepos('SECRET_B');

    // Wait until the global semaphore fills to CONCURRENCY (3), then confirm a 4th does not spawn.
    await vi.waitFor(() => expect(pendingChildren).toHaveLength(3));
    await new Promise((r) => setTimeout(r, 20));
    expect(activePushes).toBe(3);
    expect(maxActivePushes).toBe(3);

    // Drain each child one by one, verifying concurrency never exceeds 3 across both keys.
    let completed = 0;
    while (completed < 6) {
      await vi.waitFor(() => expect(pendingChildren.length).toBeGreaterThan(0));
      const child = pendingChildren.shift();
      activePushes -= 1;
      completed += 1;
      child.emit('close', 0);
      expect(maxActivePushes).toBeLessThanOrEqual(3);
    }

    await expect(Promise.all([syncA, syncB])).resolves.toEqual([
      { synced: 3, failed: 0, errors: [], skipped: [] },
      { synced: 3, failed: 0, errors: [], skipped: [] },
    ]);
    expect(totalSpawns).toBe(6);
    expect(maxActivePushes).toBe(3);
  });

  it('cancels queued secret pushes after deleteSecret returns while the first three pushes are held', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-example-token');
    seedAccount(
      [
        cachedRepo('repo-1', { managedSecrets: ['SECRET_A'], lastSecretSync: null }),
        cachedRepo('repo-2', { managedSecrets: ['SECRET_A'], lastSecretSync: null }),
        cachedRepo('repo-3', { managedSecrets: ['SECRET_A'], lastSecretSync: null }),
        cachedRepo('repo-4', { managedSecrets: ['SECRET_A'], lastSecretSync: null }),
        cachedRepo('repo-5', { managedSecrets: ['SECRET_A'], lastSecretSync: null }),
      ],
      { SECRET_A: { hasValue: true } },
    );

    let settings = { secrets: { SECRET_A: 'secret-val-a' } };
    mock.getSettings.mockImplementation(async () => structuredClone(settings));
    mock.updateSettingsWith.mockImplementation(async (mutate) => {
      settings = await mutate(structuredClone(settings));
      return settings;
    });

    const dispatched = [];
    mock.spawn.mockImplementation((_command, args) => {
      if (args[0] === 'api') return childReturning('example-user');
      if (args[0] === 'secret') {
        const child = hangingChild();
        dispatched.push({ repo: args[4], child });
        return child;
      }
      return childReturning('');
    });

    const syncPromise = syncSecretToRepos('SECRET_A');

    // Hold the first three in-flight pushes while repo-4 and repo-5 remain queued.
    await vi.waitFor(() => expect(dispatched).toHaveLength(3));
    expect(dispatched.map((d) => d.repo)).toEqual([
      'example-user/repo-1',
      'example-user/repo-2',
      'example-user/repo-3',
    ]);

    // Delete the secret before releasing the first three slots.
    const deleteResult = await deleteSecret('SECRET_A');
    expect(deleteResult.name).toBe('SECRET_A');
    expect(settings.secrets.SECRET_A).toBeUndefined();
    expect(persistedRepos().secrets.SECRET_A).toBeUndefined();

    // Release all three held pushes; queued repo-4 and repo-5 must cancel without spawning gh.
    for (const entry of dispatched) {
      entry.child.emit('close', 0);
    }

    await expect(syncPromise).resolves.toEqual({
      synced: 3,
      failed: 0,
      errors: [],
      skipped: [],
      canceled: ['example-user/repo-4', 'example-user/repo-5'],
    });
    expect(dispatched).toHaveLength(3);
    for (const repoName of ['repo-1', 'repo-2', 'repo-3', 'repo-4', 'repo-5']) {
      expect(persistedRepos().repos[`example-user/${repoName}`].lastSecretSync).toBeNull();
    }
  });

  it('cancels secret pushes waiting on the shared semaphore when deleted before acquiring a permit', async () => {
    vi.stubEnv('GH_TOKEN', 'fake-example-token');
    seedAccount(
      [
        cachedRepo('repo-b1', { managedSecrets: ['SECRET_B'] }),
        cachedRepo('repo-b2', { managedSecrets: ['SECRET_B'] }),
        cachedRepo('repo-b3', { managedSecrets: ['SECRET_B'] }),
        cachedRepo('repo-a1', { managedSecrets: ['SECRET_A'] }),
        cachedRepo('repo-a2', { managedSecrets: ['SECRET_A'] }),
      ],
      {
        SECRET_A: { hasValue: true },
        SECRET_B: { hasValue: true },
      },
    );

    let settings = { secrets: { SECRET_A: 'val-a', SECRET_B: 'val-b' } };
    mock.getSettings.mockImplementation(async () => structuredClone(settings));
    mock.updateSettingsWith.mockImplementation(async (mutate) => {
      settings = await mutate(structuredClone(settings));
      return settings;
    });

    const dispatchedB = [];
    const dispatchedA = [];
    mock.spawn.mockImplementation((_command, args) => {
      if (args[0] === 'api') return childReturning('example-user');
      if (args[0] === 'secret') {
        const child = hangingChild();
        if (args[2] === 'SECRET_B') dispatchedB.push(child);
        if (args[2] === 'SECRET_A') dispatchedA.push(child);
        return child;
      }
      return childReturning('');
    });

    // Occupy all 3 global semaphore permits with SECRET_B first.
    const syncB = syncSecretToRepos('SECRET_B');
    await vi.waitFor(() => expect(dispatchedB).toHaveLength(3));

    // Start SECRET_A so its tasks snapshot value/targets and queue behind the semaphore permits.
    const syncA = syncSecretToRepos('SECRET_A');
    await vi.waitFor(() => expect(mock.getSettings).toHaveBeenCalledTimes(2));
    // Yield a macrotask so SECRET_A's tasks enter withSecretPushSlot's waiter queue.
    await new Promise((r) => setTimeout(r, 15));
    expect(dispatchedA).toHaveLength(0);

    // Delete SECRET_A while its tasks are waiting on the semaphore, then release SECRET_B's permits.
    await deleteSecret('SECRET_A');
    for (const child of dispatchedB) {
      child.emit('close', 0);
    }

    const [resA, resB] = await Promise.all([syncA, syncB]);
    expect(dispatchedA).toHaveLength(0);
    expect(resA).toEqual({
      synced: 0,
      failed: 0,
      errors: [],
      skipped: [],
      canceled: ['example-user/repo-a1', 'example-user/repo-a2'],
    });
    expect(resB).toEqual({ synced: 3, failed: 0, errors: [], skipped: [] });
  });
});
