import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('./execGit.js', async importOriginal => ({ ...await importOriginal(), execGit: vi.fn() }));

import { execGit } from './execGit.js';
import { commitsSince, committedDuringRun, toEpochMs } from './gitCommitProbe.js';

const SINCE = Date.parse('2026-08-08T18:23:30.000Z');
const CE = { committerEmail: 'agent@example.com' };

beforeEach(() => {
  vi.resetAllMocks();
});

describe('commitsSince (#3637)', () => {
  it('counts commits inside the run window, scoped by committer date and identity', async () => {
    vi.mocked(execGit).mockResolvedValueOnce({ exitCode: 0, stdout: 'Example Agent <agent@example.com> 1754696324 +0000\n', stderr: '' });
    vi.mocked(execGit).mockResolvedValue({ exitCode: 0, stdout: '2\n', stderr: '' });
    expect(await commitsSince('/tmp/ws', SINCE, { committerEmail: 'pinned@example.com' })).toBe(2);
    // Both the run's pinned identity and the checkout's own identity count as local work.
    expect(execGit).toHaveBeenLastCalledWith(
      ['rev-list', '--count', '--since=2026-08-08T18:23:30.000Z', '--fixed-strings', '--regexp-ignore-case', '--committer=<pinned@example.com>', '--committer=<agent@example.com>', 'HEAD'],
      '/tmp/ws',
      { ignoreExitCode: true, timeout: 10_000 }
    );
  });

  it('is 0 when nothing was committed during the run', async () => {
    vi.mocked(execGit).mockResolvedValue({ exitCode: 0, stdout: '0\n', stderr: '' });
    expect(await commitsSince('/tmp/ws', SINCE, CE)).toBe(0);
  });

  // A repo with no commits yet makes `rev-list HEAD` exit non-zero with an empty
  // stdout — parsing that as work would launder a no-op run into a success.
  it('is unknown on a non-zero git exit (no HEAD / broken checkout)', async () => {
    vi.mocked(execGit).mockResolvedValue({ exitCode: 128, stdout: '', stderr: 'bad revision' });
    expect(await commitsSince('/tmp/ws', SINCE, CE)).toBeNull();
  });

  it('is unknown (never throws) when execGit rejects', async () => {
    vi.mocked(execGit).mockRejectedValue(new Error('timed out'));
    expect(await commitsSince('/tmp/ws', SINCE, CE)).toBeNull();
  });

  it('is unknown for unparseable output', async () => {
    vi.mocked(execGit).mockResolvedValue({ exitCode: 0, stdout: '1invalid\n', stderr: '' });
    expect(await commitsSince('/tmp/ws', SINCE, CE)).toBeNull();
  });

  it('is unknown for a bad path or a non-finite timestamp without touching git', async () => {
    expect(await commitsSince(null, SINCE)).toBeNull();
    expect(await commitsSince('', SINCE)).toBeNull();
    expect(await commitsSince('/tmp/ws', undefined)).toBeNull();
    expect(await commitsSince('/tmp/ws', NaN)).toBeNull();
    expect(execGit).not.toHaveBeenCalled();
  });

  // `Number.isFinite` passes these, but `new Date(x).toISOString()` throws
  // RangeError on them — which would break the non-throwing contract on a path
  // that runs outside the request lifecycle.
  it('is unknown (never throws) for a finite but out-of-range epoch', async () => {
    // The Date range is ±8.64e15 ms; beyond it `toISOString()` throws.
    expect(await commitsSince('/tmp/ws', 1e16)).toBeNull();
    expect(await commitsSince('/tmp/ws', -1e16)).toBeNull();
    expect(execGit).not.toHaveBeenCalled();
  });

  // The retired marker grep bounded its git at 10s; execGit's own default is 30s,
  // and this runs on the agent-completion path, so the tighter bound is explicit.
  it('bounds the git call at 10s rather than taking execGit’s 30s default', async () => {
    vi.mocked(execGit).mockResolvedValue({ exitCode: 0, stdout: '0\n', stderr: '' });
    await commitsSince('/tmp/ws', SINCE, CE);
    expect(execGit).toHaveBeenCalledWith(expect.anything(), '/tmp/ws', { ignoreExitCode: true, timeout: 10_000 });
  });
});

describe('toEpochMs (#3637)', () => {
  // The in-memory agent maps stamp `Date.now()` (a number); the persisted record
  // stamps an ISO string. A bare `Date.parse` silently drops the numeric half —
  // `Date.parse(1754696324000)` stringifies its argument and returns NaN — which
  // would skip the commit probe for every live runner/TUI/CLI run.
  it('passes a numeric epoch through untouched', () => {
    expect(toEpochMs(1754696324000)).toBe(1754696324000);
    expect(toEpochMs(0)).toBe(0);
  });

  it('parses the persisted ISO string', () => {
    expect(toEpochMs('2026-08-09T00:00:00.000Z')).toBe(Date.parse('2026-08-09T00:00:00.000Z'));
  });

  it('accepts a Date instance', () => {
    expect(toEpochMs(new Date(1754696324000))).toBe(1754696324000);
  });

  it('is NaN for anything unusable, so callers can gate on Number.isFinite', () => {
    for (const bad of [null, undefined, {}, [], 'not-a-date']) {
      expect(Number.isFinite(toEpochMs(bad))).toBe(false);
    }
  });
});

describe('committedDuringRun (#3637)', () => {
  it('is true when the run left at least one commit behind', async () => {
    vi.mocked(execGit).mockResolvedValue({ exitCode: 0, stdout: '1\n', stderr: '' });
    expect(await committedDuringRun('/tmp/ws', SINCE, CE)).toBe(true);
  });

  it('is false when the run committed nothing', async () => {
    vi.mocked(execGit).mockResolvedValue({ exitCode: 0, stdout: '0\n', stderr: '' });
    expect(await committedDuringRun('/tmp/ws', SINCE, CE)).toBe(false);
  });
});
