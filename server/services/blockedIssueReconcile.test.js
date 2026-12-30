/**
 * Unit tests for the Blocked-Issue Reconciler deterministic core.
 *
 * - parseBlockingIssueNumbers — the `Blocked by #N` line parser, narrow on
 *   purpose (must not pick up an unrelated `#N` mention elsewhere in the body).
 * - classifyBlockedIssues — pure "are ALL named blockers closed" classifier,
 *   with the absent-state-must-not-read-as-closed discipline.
 * - gatherBlockedIssueState — end-to-end over mocked gh/glab.
 * - unblockIssues — the one WRITE this module performs: comment-then-unlabel,
 *   on both forges, with failure handling.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const ensureForgeReachableMock = vi.fn(async () => ({ ok: true, status: 'ok', detail: null, remedy: null }));
const execGhMock = vi.fn(async () => '[]');
vi.mock('./github/github.js', () => ({
  execGh: (...args) => execGhMock(...args),
  ensureForgeReachable: (...args) => ensureForgeReachableMock(...args),
}));
const execGlabMock = vi.fn(async () => 'ok');
const execGlabJsonMock = vi.fn(async () => ({ rows: [], reason: 'ok' }));
vi.mock('./gitlab.js', () => ({
  execGlab: (...args) => execGlabMock(...args),
  execGlabJson: (...args) => execGlabJsonMock(...args),
}));
const resolveForgeForRepoMock = vi.hoisted(() => vi.fn(async () => ({ env: process.env })));
vi.mock('./forgeAuth.js', () => ({ resolveForgeForRepo: (...args) => resolveForgeForRepoMock(...args) }));
vi.mock('../lib/gitRemote.js', () => ({
  getOriginInfo: vi.fn(async () => ({ isGithub: true, host: 'github.com', fullName: 'atomantic/PortOS' })),
  readOriginRemoteUrl: vi.fn(async () => 'git@github.com:atomantic/PortOS.git'),
}));
// workTracker.js is intentionally NOT mocked — same rationale as
// issueReconcile.test.js: it is the canonical origin→forge classifier and its
// only effectful dependency (gitRemote.js) is mocked above.
vi.mock('../lib/fileUtils.js', () => ({
  safeJSONParse: (raw, fallback) => { try { return JSON.parse(raw); } catch { return fallback; } },
}));

import {
  parseBlockingIssueNumbers, classifyBlockedIssues, gatherBlockedIssueState, unblockIssues, BLOCKED_LABEL,
} from './blockedIssueReconcile.js';
import { getOriginInfo, readOriginRemoteUrl } from '../lib/gitRemote.js';

beforeEach(() => {
  vi.clearAllMocks();
  ensureForgeReachableMock.mockResolvedValue({ ok: true, status: 'ok', detail: null, remedy: null });
  execGhMock.mockImplementation(async args => args.at(-1) === 'user' ? JSON.stringify({ login: 'maintainer' }) : '[]');
  execGlabMock.mockResolvedValue('ok');
  execGlabJsonMock.mockResolvedValue({ rows: [], reason: 'ok' });
  getOriginInfo.mockResolvedValue({ isGithub: true, host: 'github.com', fullName: 'atomantic/PortOS' });
  readOriginRemoteUrl.mockResolvedValue('git@github.com:atomantic/PortOS.git');
});

describe('parseBlockingIssueNumbers', () => {
  it('parses a single blocker', () => {
    expect(parseBlockingIssueNumbers('Some text\nBlocked by #123\nmore text')).toEqual([123]);
  });
  it('parses multiple blockers on one line, comma or "and" separated', () => {
    expect(parseBlockingIssueNumbers('Blocked by #123, #456 and #789')).toEqual([123, 456, 789]);
  });
  it('is case-insensitive and tolerates a trailing colon', () => {
    expect(parseBlockingIssueNumbers('blocked BY: #42')).toEqual([42]);
  });
  it('tolerates a leading bullet/dash', () => {
    expect(parseBlockingIssueNumbers('- Blocked by #7')).toEqual([7]);
  });
  it('dedupes and sorts', () => {
    expect(parseBlockingIssueNumbers('Blocked by #9\nBlocked by #9, #3')).toEqual([3, 9]);
  });
  it('does NOT match an unrelated #N mention elsewhere in the body', () => {
    expect(parseBlockingIssueNumbers('See #123 for background.\nRelated: #456')).toEqual([]);
  });
  it('does NOT match "Refs #N" or "Related: #N" as a dependency', () => {
    expect(parseBlockingIssueNumbers('Refs #99\nRelated: #100')).toEqual([]);
  });
  it('returns [] for a body with no Blocked by line', () => {
    expect(parseBlockingIssueNumbers('Just a plain description.')).toEqual([]);
  });
  it('returns [] for an absent/empty body', () => {
    expect(parseBlockingIssueNumbers('')).toEqual([]);
    expect(parseBlockingIssueNumbers(undefined)).toEqual([]);
  });
});

describe('classifyBlockedIssues', () => {
  it('marks an issue ready when its single blocker is closed', () => {
    const [result] = classifyBlockedIssues(
      [{ number: 1, title: 'A', url: '', body: 'Blocked by #10' }],
      new Map([[10, 'closed']])
    );
    expect(result.openBlockers).toEqual([]);
    expect(result.closedBlockers).toEqual([10]);
  });
  it('keeps an issue blocked when one of several blockers is still open', () => {
    const [result] = classifyBlockedIssues(
      [{ number: 1, title: 'A', url: '', body: 'Blocked by #10, #11' }],
      new Map([[10, 'closed'], [11, 'open']])
    );
    expect(result.openBlockers).toEqual([11]);
    expect(result.closedBlockers).toEqual([10]);
  });
  it('treats a blocker with unresolved state as still open (absent must not read as closed)', () => {
    const [result] = classifyBlockedIssues(
      [{ number: 1, title: 'A', url: '', body: 'Blocked by #10' }],
      new Map() // #10's state could not be fetched
    );
    expect(result.openBlockers).toEqual([10]);
  });
  it('excludes an issue with no parsed blocker (the human/hardware case)', () => {
    const result = classifyBlockedIssues(
      [{ number: 1, title: 'A', url: '', body: 'Waiting on hardware.' }],
      new Map()
    );
    expect(result).toEqual([]);
  });
});

describe('gatherBlockedIssueState (GitHub)', () => {
  const blockedIssue = (body = 'Blocked by #10', login = 'maintainer') =>
    ({ number: 5, author: { login }, title: 'Feature X', body, url: 'u' });
  // Routes by argv: the blocked-issue list, `api repos/.../issues/N` blocker
  // lookups (value or Error per number), and the trust helper's user lookup.
  const mockGh = (list, blockers = {}) => {
    execGhMock.mockImplementation(async (args) => {
      if (args[0] === 'issue') return JSON.stringify(list);
      if (args.at(-1).endsWith('/collaborators/maintainer/permission')) return JSON.stringify({ user: { login: 'maintainer' }, permission: 'write' });
      if (args[0] === 'api' && args[1].startsWith('repos/')) {
        const hit = blockers[Number(args[1].split('/').pop())];
        if (hit instanceof Error) throw hit;
        return hit === undefined ? '{}' : JSON.stringify(hit);
      }
      return args.at(-1) === 'user' ? JSON.stringify({ login: 'maintainer' }) : '[]';
    });
  };
  const ready = async () => (await gatherBlockedIssueState('/repo')).ready;

  it('returns ready=[] when the blocked list is empty', async () => {
    mockGh([]);
    const result = await gatherBlockedIssueState('/repo');
    expect(result.forge).toBe('github');
    expect(result.ready).toEqual([]);
    expect(execGhMock.mock.calls[0][2]).toMatchObject({ backoffKey: 'github.com/atomantic/PortOS' });
  });

  it('resolves a blocked issue whose named blocker is now closed', async () => {
    mockGh([blockedIssue()], { 10: { state: 'closed' } });
    expect(await ready()).toEqual([
      expect.objectContaining({ number: 5, blockingNumbers: [10], closedBlockers: [10], openBlockers: [] }),
    ]);
    const lookup = execGhMock.mock.calls.find(([args]) => args[0] === 'api' && args[1].startsWith('repos/'));
    expect(lookup[0].slice(1)).toEqual(['repos/atomantic/PortOS/issues/10', '--hostname', 'github.com']);
    expect(lookup[2]).toMatchObject({ backoffKey: 'github.com/atomantic/PortOS' });
  });

  it('unblocks on a merged PR blocker but not an open or closed-unmerged one', async () => {
    const pr = (state, merged_at) => ({ state, pull_request: { merged_at } });
    mockGh([blockedIssue('Blocked by #11')], { 11: pr('closed', '2026-10-01T00:00:00Z') });
    expect(await ready()).toHaveLength(1);
    mockGh([blockedIssue('Blocked by #11')], { 11: pr('open', null) });
    expect(await ready()).toEqual([]);
    mockGh([blockedIssue('Blocked by #11')], { 11: pr('closed', null) });
    expect(await ready()).toEqual([]);
  });

  it('requires every named blocker, issue or PR, to be satisfied', async () => {
    mockGh([blockedIssue('Blocked by #10, #11')], {
      10: { state: 'closed' }, 11: { state: 'open', pull_request: { merged_at: null } },
    });
    expect(await ready()).toEqual([]);
  });

  it('leaves the issue blocked when a blocker lookup fails', async () => {
    mockGh([blockedIssue('Blocked by #10, #11')], { 10: { state: 'closed' }, 11: new Error('gh blip') });
    expect(await ready()).toEqual([]);
  });

  it('does not unblock externally authored or unknown-author issues even with closed dependencies', async () => {
    mockGh([
      blockedIssue('Blocked by #10', 'external'),
      { number: 6, body: 'Blocked by #10' },
    ], { 10: { state: 'closed' } });
    expect(await ready()).toEqual([]);
  });

  it('leaves a blocked issue out of ready when its blocker is still open', async () => {
    mockGh([blockedIssue()], { 10: { state: 'open' } });
    expect(await ready()).toEqual([]);
  });

  it('returns null (skip, not "nothing to unblock") when gh is unreachable', async () => {
    ensureForgeReachableMock.mockResolvedValueOnce({ ok: false, status: 'error', detail: 'offline', remedy: null });
    const result = await gatherBlockedIssueState('/repo');
    expect(result).toBeNull();
  });

  it('returns null when the blocked-issue list call fails', async () => {
    execGhMock.mockRejectedValueOnce(new Error('gh blip'));
    const result = await gatherBlockedIssueState('/repo');
    expect(result).toBeNull();
  });

  it('returns null and warns when the blocked list fills the cap', async () => {
    const list = Array.from({ length: 200 }, (_, i) => ({ ...blockedIssue('Blocked by #10'), number: i + 1 }));
    mockGh(list, { 10: { state: 'closed' } });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await gatherBlockedIssueState('/repo')).toBeNull();
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/incomplete/i));
      expect(execGhMock.mock.calls[0][0]).toEqual(expect.arrayContaining(['--limit', '200']));
      expect(execGhMock.mock.calls.some(([args]) => args[0] === 'api')).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('gatherBlockedIssueState (GitLab)', () => {
  const glIssue = (iid, description = '') => ({ iid, title: `Issue ${iid}`, description, web_url: 'u' });
  const fullPage = (start) => Array.from({ length: 100 }, (_, i) => glIssue(start + i));

  beforeEach(() => {
    getOriginInfo.mockResolvedValue({ isGithub: false, host: 'gitlab.com', fullName: 'group/proj' });
    readOriginRemoteUrl.mockResolvedValue('git@gitlab.com:group/proj.git');
  });

  it('unblocks from glab issue view when the closed blocker is past the first list page', async () => {
    execGlabJsonMock.mockResolvedValueOnce({
      rows: [glIssue(5, 'Blocked by #250')],
      reason: 'ok',
    });
    execGlabMock.mockResolvedValueOnce(JSON.stringify({ iid: 250, state: 'closed' }));
    const result = await gatherBlockedIssueState('/repo');
    expect(result.forge).toBe('gitlab');
    expect(result.ready).toEqual([
      expect.objectContaining({ number: 5, closedBlockers: [250], openBlockers: [] }),
    ]);
    expect(execGlabJsonMock.mock.calls.map(([args]) => args)).toEqual([
      ['issue', 'list', '--label', 'blocked', '--per-page', '100', '--page', '1'],
    ]);
    expect(execGlabJsonMock.mock.calls.some(([args]) => args.includes('--all'))).toBe(false);
    expect(execGlabMock).toHaveBeenCalledWith(
      ['issue', 'view', '250', '--output', 'json'],
      '/repo',
    );
  });

  it('reads the next blocked page when the first page is full', async () => {
    execGlabJsonMock
      .mockResolvedValueOnce({ rows: fullPage(1), reason: 'ok' })
      .mockResolvedValueOnce({ rows: [glIssue(250, 'Blocked by #900')], reason: 'ok' });
    execGlabMock.mockResolvedValueOnce(JSON.stringify({ iid: 900, state: 'closed' }));
    const result = await gatherBlockedIssueState('/repo');
    expect(result.ready).toEqual([
      expect.objectContaining({ number: 250, closedBlockers: [900], openBlockers: [] }),
    ]);
    expect(execGlabJsonMock.mock.calls.map(([args]) => args[args.indexOf('--page') + 1])).toEqual(['1', '2']);
  });

  it('leaves the issue blocked when glab issue view fails', async () => {
    execGlabJsonMock.mockResolvedValueOnce({
      rows: [glIssue(5, 'Blocked by #10, #11')],
      reason: 'ok',
    });
    execGlabMock.mockImplementation(async (args) => (
      args[2] === '10' ? JSON.stringify({ iid: 10, state: 'closed' }) : null
    ));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = await gatherBlockedIssueState('/repo');
      expect(result.ready).toEqual([]);
      expect(error).toHaveBeenCalledWith(expect.stringMatching(/blocker view #11 unavailable/));
    } finally {
      error.mockRestore();
    }
  });

  it('returns null and warns when a full page still fills the cap', async () => {
    execGlabJsonMock
      .mockResolvedValueOnce({ rows: fullPage(1).map((row) => ({ ...row, description: 'Blocked by #10' })), reason: 'ok' })
      .mockResolvedValueOnce({ rows: fullPage(101).map((row) => ({ ...row, description: 'Blocked by #11' })), reason: 'ok' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(await gatherBlockedIssueState('/repo')).toBeNull();
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/incomplete/i));
      expect(execGlabMock).not.toHaveBeenCalled();
      expect(execGlabJsonMock).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it('returns null when a later blocked page cannot be read', async () => {
    execGlabJsonMock
      .mockResolvedValueOnce({ rows: fullPage(1), reason: 'ok' })
      .mockResolvedValueOnce({ rows: null, reason: 'cli-failed' });
    const result = await gatherBlockedIssueState('/repo');
    expect(result).toBeNull();
    expect(execGlabMock).not.toHaveBeenCalled();
  });

  it('returns null when glab cannot answer', async () => {
    execGlabJsonMock.mockResolvedValue({ rows: null, reason: 'cli-failed' });
    const result = await gatherBlockedIssueState('/repo');
    expect(result).toBeNull();
  });
});

describe('unblockIssues (GitHub)', () => {
  const ready = [{ number: 5, title: 'Feature X', url: 'u', blockingNumbers: [10], closedBlockers: [10], openBlockers: [] }];
  const ctx = { forge: 'github', repoSpec: 'github.com/o/r', fullName: 'o/r', repoPath: '/repo' };

  it('comments then removes the label, and counts one unblock', async () => {
    execGhMock.mockResolvedValue('');
    const count = await unblockIssues(ready, ctx);
    expect(count).toBe(1);
    const calls = execGhMock.mock.calls.map((c) => c[0]);
    expect(calls[0]).toEqual(['issue', 'comment', '5', '--repo', 'github.com/o/r', '--body', expect.stringContaining('#10')]);
    expect(calls[1]).toEqual(['issue', 'edit', '5', '--repo', 'github.com/o/r', '--remove-label', BLOCKED_LABEL]);
  });

  it('does not count a failed label removal, even if the comment succeeded', async () => {
    execGhMock
      .mockResolvedValueOnce('') // comment succeeds
      .mockRejectedValueOnce(new Error('422')); // edit fails
    const count = await unblockIssues(ready, ctx);
    expect(count).toBe(0);
  });

  it('still attempts the label removal when the comment call fails', async () => {
    execGhMock
      .mockRejectedValueOnce(new Error('comment failed'))
      .mockResolvedValueOnce('');
    const count = await unblockIssues(ready, ctx);
    expect(count).toBe(1);
  });

  it('returns 0 for an empty ready list without calling gh', async () => {
    const count = await unblockIssues([], ctx);
    expect(count).toBe(0);
    expect(execGhMock).not.toHaveBeenCalled();
  });
});

describe('unblockIssues (GitLab)', () => {
  const ready = [{ number: 5, title: 'Feature X', url: 'u', blockingNumbers: [10], closedBlockers: [10], openBlockers: [] }];
  const ctx = { forge: 'gitlab', repoSpec: null, fullName: 'group/proj', repoPath: '/repo' };

  it('notes then unlabels via glab, and counts one unblock', async () => {
    const count = await unblockIssues(ready, ctx);
    expect(count).toBe(1);
    const calls = execGlabMock.mock.calls.map((c) => c[0]);
    expect(calls[0]).toEqual(['issue', 'note', '5', '--message', expect.stringContaining('#10')]);
    expect(calls[1]).toEqual(['issue', 'update', '5', '--unlabel', BLOCKED_LABEL]);
  });

  it('does not count a failed unlabel call', async () => {
    execGlabMock.mockResolvedValueOnce('ok').mockResolvedValueOnce(null);
    const count = await unblockIssues(ready, ctx);
    expect(count).toBe(0);
  });
});

describe('pinned forge account', () => {
  const app = { id: 'example', repoPath: '/repo', forgeAccount: 'pinned-user' };
  const env = { GH_TOKEN: 'fake-pinned-token' };

  it('runs every gh read and write as the pinned account', async () => {
    resolveForgeForRepoMock.mockResolvedValue({ env });
    execGhMock.mockImplementation(async (args) => {
      if (args[0] === 'issue' && args[1] === 'list') {
        return JSON.stringify([{ number: 5, body: 'Blocked by #4', author: { login: 'helper' } }]);
      }
      if (args.at(-1) === 'user') return JSON.stringify({ login: 'pinned-user' });
      if (args.at(-1).includes('/collaborators/')) return JSON.stringify({ permission: 'write', user: { login: 'helper' } });
      if (args[0] === 'api') return JSON.stringify({ state: 'closed' });
      return '';
    });

    const state = await gatherBlockedIssueState('/repo', { app });
    expect(await unblockIssues(state.ready, { ...state, repoPath: '/repo', forgeAccount: app.forgeAccount })).toBe(1);

    expect(resolveForgeForRepoMock).toHaveBeenCalledWith('/repo', { forgeAccount: 'pinned-user' });
    expect(ensureForgeReachableMock.mock.calls[0][1].env).toBe(env);
    expect(execGhMock.mock.calls.some(([args]) => args[1] === 'comment')).toBe(true);
    for (const call of execGhMock.mock.calls) expect(call[2]?.env).toBe(env);
  });

  it('fails closed when the pinned account is unavailable', async () => {
    resolveForgeForRepoMock.mockRejectedValue(new Error('account unavailable'));
    expect(await gatherBlockedIssueState('/repo', { app })).toBeNull();
    expect(await unblockIssues([{ number: 5, closedBlockers: [4] }], {
      forge: 'github', repoSpec: 'github.com/atomantic/PortOS', fullName: 'atomantic/PortOS', repoPath: '/repo', forgeAccount: 'pinned-user',
    })).toBe(0);
    expect(execGhMock).not.toHaveBeenCalled();
    expect(ensureForgeReachableMock).not.toHaveBeenCalled();
    resolveForgeForRepoMock.mockResolvedValue({ env: process.env });
  });
});

describe('bounded concurrency, per-issue ordering, and error isolation', () => {
  function createDeferredGate() {
    let inFlight = 0;
    let peak = 0;
    const pending = [];
    const track = (value, { reject = false, onEnd } = {}) => {
      inFlight += 1;
      if (inFlight > peak) peak = inFlight;
      return new Promise((res, rej) => {
        pending.push(() => {
          inFlight -= 1;
          onEnd?.();
          if (reject) rej(value);
          else res(value);
        });
      });
    };
    const drain = async () => {
      for (let guard = 0; guard < 100; guard += 1) {
        await new Promise((r) => setImmediate(r));
        if (!pending.length) break;
        const batch = pending.splice(0).reverse();
        for (const settle of batch) settle();
      }
    };
    return { track, drain, get peak() { return peak; } };
  }

  it('bounds concurrent trust.isTrusted lookups in getGithubBlockedState, coalesces duplicates, and preserves order', async () => {
    const gate = createDeferredGate();
    const authors = ['dev1', 'dev2', 'dev3', 'dev4', 'dev5', 'dev6', 'dev7', 'dev8', 'dev2', 'dev5'];
    const list = authors.map((login, i) => ({
      number: 50 + i,
      title: `Blocked ${50 + i}`,
      body: 'Blocked by #10',
      url: `https://github.com/atomantic/PortOS/issues/${50 + i}`,
      author: { login },
    }));
    const collabCalls = [];
    execGhMock.mockImplementation((args) => {
      if (args[0] === 'issue') return Promise.resolve(JSON.stringify(list));
      if (args.at(-1) === 'user') return Promise.resolve(JSON.stringify({ login: 'maintainer' }));
      if (args.at(-1)?.includes('/collaborators/')) {
        const login = args.at(-1).split('/collaborators/')[1].split('/')[0];
        collabCalls.push(login);
        const permission = login === 'dev3' ? 'read' : 'write';
        return gate.track(JSON.stringify({ user: { login }, permission }));
      }
      if (args[0] === 'api' && args[1].startsWith('repos/')) {
        return Promise.resolve(JSON.stringify({ state: 'closed' }));
      }
      return Promise.resolve('[]');
    });

    const promise = gatherBlockedIssueState('/repo');
    await gate.drain();
    const state = await promise;

    expect(gate.peak).toBeGreaterThan(1);
    expect(gate.peak).toBeLessThanOrEqual(5);
    expect(collabCalls).toHaveLength(8);
    // Preserves input order and omits untrusted dev3 (#52).
    expect(state.ready.map((i) => i.number)).toEqual([50, 51, 53, 54, 55, 56, 57, 58, 59]);
  });

  it('deduplicates overlapping issue numbers when moving GitLab pagination repeats an issue across pages', async () => {
    getOriginInfo.mockResolvedValue({ isGithub: false, host: 'gitlab.com', fullName: 'group/proj' });
    readOriginRemoteUrl.mockResolvedValue('git@gitlab.com:group/proj.git');
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      iid: 100 + i,
      title: `Blocked ${100 + i}`,
      description: i === 99 ? 'Blocked by #10' : 'No blocker line',
      web_url: `https://gitlab.com/group/proj/-/issues/${100 + i}`,
    }));
    // Offset pagination shifted: #199 reappears on page 2 alongside #200.
    const page2 = [
      { iid: 199, title: 'Blocked 199', description: 'Blocked by #10', web_url: 'https://gitlab.com/group/proj/-/issues/199' },
      { iid: 200, title: 'Blocked 200', description: 'Blocked by #10', web_url: 'https://gitlab.com/group/proj/-/issues/200' },
    ];
    execGlabJsonMock
      .mockResolvedValueOnce({ rows: page1, reason: 'ok' })
      .mockResolvedValueOnce({ rows: page2, reason: 'ok' });
    execGlabMock.mockResolvedValueOnce(JSON.stringify({ iid: 10, state: 'closed' }));

    const state = await gatherBlockedIssueState('/repo');
    expect(state.ready.map((i) => i.number)).toEqual([199, 200]);
  });

  it('keeps unblockIssues sequential, enforces comment-before-edit, deduplicates same-issue inputs, and stops on quota limits (GitHub)', async () => {
    const gate = createDeferredGate();
    const eventsByIssue = new Map();
    const record = (num, ev) => {
      if (!eventsByIssue.has(num)) eventsByIssue.set(num, []);
      eventsByIssue.get(num).push(ev);
    };
    const ready = [70, 71, 72, 73, 74, 70].map((number) => ({
      number,
      title: `Issue ${number}`,
      url: 'u',
      blockingNumbers: [10],
      closedBlockers: [10],
      openBlockers: [],
    }));
    const ctx = { forge: 'github', repoSpec: 'github.com/o/r', fullName: 'o/r', repoPath: '/repo' };

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      execGhMock.mockImplementation((args) => {
        const op = args[1]; // 'comment' | 'edit'
        const num = Number(args[2]);
        record(num, `${op}:start`);
        // Non-quota comment failure on #71 still removes label and counts; non-quota edit failure on #73 does not count.
        const shouldReject = (op === 'comment' && num === 71) || (op === 'edit' && num === 73);
        return gate.track(shouldReject ? new Error(`fail ${op} #${num}`) : '', {
          reject: shouldReject,
          onEnd: () => record(num, `${op}:end`),
        });
      });

      const promise = unblockIssues(ready, ctx);
      await gate.drain();
      const count = await promise;

      expect(gate.peak).toBe(1);
      expect(count).toBe(4);
      for (const num of [70, 71, 72, 73, 74]) {
        expect(eventsByIssue.get(num)).toEqual(['comment:start', 'comment:end', 'edit:start', 'edit:end']);
      }

      // Quota error on #71 comment skips #71 edit and stops before #72..#74.
      const callsCommentLimit = [];
      execGhMock.mockImplementation((args) => {
        callsCommentLimit.push(`${args[1]}:#${args[2]}`);
        if (args[1] === 'comment' && args[2] === '71') {
          return Promise.reject(Object.assign(new Error('You have exceeded a secondary rate limit'), { status: 503, code: 'GITHUB_QUOTA_WAIT', retryAt: Date.now() + 60_000 }));
        }
        return Promise.resolve('');
      });
      expect(await unblockIssues(ready, ctx)).toBe(1);
      expect(callsCommentLimit).toEqual(['comment:#70', 'edit:#70', 'comment:#71']);

      // Quota error on #71 edit stops before #72..#74.
      const callsEditLimit = [];
      execGhMock.mockImplementation((args) => {
        callsEditLimit.push(`${args[1]}:#${args[2]}`);
        if (args[1] === 'edit' && args[2] === '71') {
          return Promise.reject(new Error('HTTP 429: API rate limit exceeded'));
        }
        return Promise.resolve('');
      });
      expect(await unblockIssues(ready, ctx)).toBe(1);
      expect(callsEditLimit).toEqual(['comment:#70', 'edit:#70', 'comment:#71', 'edit:#71']);
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it('keeps unblockIssues sequential, enforces note-before-unlabel, deduplicates same-issue inputs, and stops on rate limits (GitLab)', async () => {
    const gate = createDeferredGate();
    const eventsByIssue = new Map();
    const record = (num, ev) => {
      if (!eventsByIssue.has(num)) eventsByIssue.set(num, []);
      eventsByIssue.get(num).push(ev);
    };
    const ready = [90, 91, 92, 93, 94, 90].map((number) => ({
      number,
      title: `Issue ${number}`,
      url: 'u',
      blockingNumbers: [10],
      closedBlockers: [10],
      openBlockers: [],
    }));
    const ctx = { forge: 'gitlab', repoSpec: null, fullName: 'group/proj', repoPath: '/repo' };

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      execGlabMock.mockImplementation((args) => {
        const op = args[1]; // 'note' | 'update'
        const num = Number(args[2]);
        record(num, `${op}:start`);
        // Non-quota note failure on #92 still unlabels and counts; non-quota update failure on #93 does not count.
        const result = (op === 'note' && num === 92) || (op === 'update' && num === 93) ? null : 'ok';
        return gate.track(result, { onEnd: () => record(num, `${op}:end`) });
      });

      const promise = unblockIssues(ready, ctx);
      await gate.drain();
      const count = await promise;

      expect(gate.peak).toBe(1);
      expect(count).toBe(4);
      for (const num of [90, 91, 92, 93, 94]) {
        expect(eventsByIssue.get(num)).toEqual(['note:start', 'note:end', 'update:start', 'update:end']);
      }

      // HTTP 429 on #91 note skips #91 update and stops before #92..#94.
      const callsNoteLimit = [];
      execGlabMock.mockImplementation((args) => {
        callsNoteLimit.push(`${args[1]}:#${args[2]}`);
        if (args[1] === 'note' && args[2] === '91') return Promise.reject(new Error('HTTP 429 Too Many Requests'));
        return Promise.resolve('ok');
      });
      expect(await unblockIssues(ready, ctx)).toBe(1);
      expect(callsNoteLimit).toEqual(['note:#90', 'update:#90', 'note:#91']);

      // HTTP 429 on #91 update stops before #92..#94.
      const callsUpdateLimit = [];
      execGlabMock.mockImplementation((args) => {
        callsUpdateLimit.push(`${args[1]}:#${args[2]}`);
        if (args[1] === 'update' && args[2] === '91') return Promise.reject(new Error('HTTP 429 Too Many Requests'));
        return Promise.resolve('ok');
      });
      expect(await unblockIssues(ready, ctx)).toBe(1);
      expect(callsUpdateLimit).toEqual(['note:#90', 'update:#90', 'note:#91', 'update:#91']);
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });
});
