import { execFile, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { composeClaimIssuePrompt } from '../server/services/taskPromptDefaults/catalog/claim.js';
import { resolveSwarmBlock } from '../server/services/cos/cosForgeClaimTemplates.js';

const root = join(import.meta.dirname, '../');

const ghFixture = `#!/usr/bin/env node
const { appendFileSync, existsSync } = require('node:fs');
const { spawn } = require('node:child_process');
const args = process.argv.slice(2);
const { CLAIM_SCENARIO: scenario, CLAIM_MUTATIONS: mutations } = process.env;
if (args[0] === 'api' && args.includes('user') && !args.includes('graphql')) {
  console.log('worker');
} else if (args[0] === 'api' && args.includes('graphql')) {
  if (!existsSync(mutations)) process.exit(5);
  if (scenario === 'failed-pr' || scenario === 'competing-ref-failed-pr') process.exit(6);
  const nodes = scenario === 'competing-pr' ? [{
    number: 47, baseRefName: 'main', baseRefOid: 'a'.repeat(40), headRefName: 'next/issue-42',
    headRefOid: 'b'.repeat(40), body: '', commits: { nodes: [], pageInfo: { hasNextPage: false } },
  }] : [];
  console.log(JSON.stringify([{ data: { repository: {
    defaultBranchRef: { name: 'main', target: { oid: 'a'.repeat(40) } },
    pullRequests: { nodes, pageInfo: { hasNextPage: false } },
  } } }]));
} else if (args[0] === 'issue' && args[1] === 'view') {
  const after = existsSync(mutations);
  if (after && scenario === 'failed-read') process.exit(2);
  console.log(JSON.stringify({
    state: 'OPEN',
    author: { login: scenario.endsWith('-issue') ? 'outsider' : 'worker' },
    assignees: after && scenario === 'competing-assignee' ? [{ login: 'worker' }, { login: 'winner' }]
      : after || scenario === 'shared-login' ? [{ login: 'worker' }] : [],
    labels: [
      { name: 'help wanted' },
      ...(after ? [{ name: 'in-progress' }] : []),
      ...(scenario === 'invitation-removal-failed' ? [{ name: 'good first issue' }] : []),
    ],
  }));
} else if (args.at(-1).includes('/issues/42/comments')) {
  console.log('[[]]');
} else if (args.at(-1).endsWith('/issues/42')) {
  const hidden = scenario === 'flagged-issue' ? '\u202E\u2066\u200B\u200B' : '';
  console.log(JSON.stringify({ number: 42, title: 'Crash on save', body: 'Steps to reproduce.' + hidden, user: { login: 'outsider' }, state: 'open', labels: [], url: 'api/issues/42' }));
} else if (args[0] === 'issue' && args[1] === 'edit') {
  appendFileSync(mutations, args.slice(5).join(' ') + '\\n');
  // Releases a test-owned config.lock shortly after the tracker write, so the first key write is guaranteed to meet it.
  if (process.env.CLAIM_UNLOCK_AFTER_EDIT) {
    spawn(process.execPath, ['-e', "setTimeout(() => require('node:fs').rmSync(process.env.CLAIM_LOCK_PATH, { force: true }), 300)"],
      { detached: true, stdio: 'ignore', env: { ...process.env, CLAIM_LOCK_PATH: process.env.CLAIM_UNLOCK_AFTER_EDIT } }).unref();
  }
  if (scenario === 'invitation-removal-failed' && args.includes('good first issue')) process.exit(4);
  if (scenario === 'release-failed' && args.includes('--remove-assignee')) process.exit(4);
} else {
  process.exit(3);
}
`;

const gitFixture = `#!/bin/sh
case "$1" in
  symbolic-ref|for-each-ref) printf '%s\\n' 'claim/issue-42';;
  ls-remote)
    case "$CLAIM_SCENARIO" in failed-refs|release-failed) exit 7;; esac
    case "$CLAIM_SCENARIO" in competing-ref*) printf '%s\\n' 'hash refs/heads/claim/issue-42';; esac;;
  config)
    case "$2" in
      --get) cat "$CLAIM_FLAG";;
      --unset) rm "$CLAIM_FLAG";;
      branch.claim/issue-42.portosClaimMarked) printf '%s\\n' "$3" > "$CLAIM_FLAG";;
      *) exit 3;;
    esac;;
  push) touch "$CLAIM_PUSH";;
  *) exit 3;;
esac
`;

describe('generated GitHub swarm claim', () => {
  it('accounts for yielded candidates and retained checkout reasons alongside delivery', () => {
    const prompt = resolveSwarmBlock('claim-issue', 3);
    expect(prompt).toContain('account for every yielded child alongside delivery outcomes');
    expect(prompt).toContain('observed cleanup hold or pending reason');
  });

  const UNCONFIRMED = '; claim markers left in place, release unconfirmed';

  it.skipIf(process.platform === 'win32').each([
    ['competing-assignee', 'claim-marker-readback-mismatch'],
    ['competing-pr', 'competing-open-pr'],
    ['competing-ref', 'competing-claim-ref'],
    ['competing-ref-failed-pr', 'competing-claim-ref'],
    ['failed-read', `claim-evidence-unavailable${UNCONFIRMED}`],
    ['release-failed', `claim-evidence-unavailable${UNCONFIRMED}`],
    ['failed-refs', 'claim-evidence-unavailable'],
    ['failed-pr', 'open-pr-evidence-unavailable'],
    ['shared-login', 'preexisting-claim-or-ineligible'],
    // Runs the real check: hidden text fails the rules that need no installed guard.
    ['flagged-issue', "issue-needs-review; claim it from the app's Issues tab in PortOS to review it"],
    ['clear', null],
    ['rerun', null],
    ['invitation-removal-failed', null],
  ])('gates source edits and push after fresh claim evidence (%s)', (scenario, reason) => {
    const temp = mkdtempSync(join(tmpdir(), 'github-claim-markers-'));
    try {
      const mutations = join(temp, 'tracker-mutations');
      const sourceEdit = join(temp, 'source-edit');
      const push = join(temp, 'push');
      const flag = join(temp, 'claim-flag');
      writeFileSync(join(temp, 'gh'), ghFixture, { mode: 0o755 });
      writeFileSync(join(temp, 'git'), gitFixture, { mode: 0o755 });

      const prompt = composeClaimIssuePrompt();
      const phase2 = prompt.split('## Phase 2 — Claim (worktree + markers)')[1].split('## Phase 3')[0];
      const markerCommand = phase2.split('\n').find(line => line.includes('scripts/github-claim-markers.js'));
      expect(markerCommand).toBeDefined();
      const command = markerCommand.replace('{portosRoot}', root);
      const result = spawnSync('bash', ['-c', `${command}${scenario === 'rerun' ? `\n${command}` : ''}
touch "$CLAIM_SOURCE_EDIT"
git push`], {
        encoding: 'utf8',
        cwd: temp,
        env: { ...process.env, PATH: `${temp}${delimiter}${process.env.PATH}`,
          GH_HOST: 'github.com', REPO: 'example/widget', NUM: '42', CLAIM_SCENARIO: scenario,
          CLAIM_MUTATIONS: mutations, CLAIM_SOURCE_EDIT: sourceEdit, CLAIM_PUSH: push, CLAIM_FLAG: flag },
      });

      expect(result.stderr).toBe('');
      expect(result.status).toBe(reason ? 1 : 0);
      expect(existsSync(sourceEdit)).toBe(!reason);
      expect(existsSync(push)).toBe(!reason);
      const output = reason ? `yielded candidate #42 (${reason})`
        : Array(scenario === 'rerun' ? 2 : 1).fill('claimed #42').join('\n');
      expect(result.stdout.trim()).toBe(output);
      const expectedMutations = ['shared-login', 'flagged-issue'].includes(scenario) ? [] : ['--add-assignee @me --add-label in-progress'];
      if (scenario === 'invitation-removal-failed') expectedMutations.push('--remove-label good first issue');
      if (!reason) expectedMutations.push('--remove-label help wanted');
      // The stub keeps reporting the invitation label, so a rerun retires it again.
      if (scenario === 'rerun') expectedMutations.push('--remove-label help wanted');
      const released = ['failed-refs', 'failed-pr', 'release-failed'].includes(scenario);
      if (released) expectedMutations.push('--remove-assignee @me --remove-label in-progress');
      // Ownership is remembered only while nothing has released or contested the markers.
      expect(existsSync(flag)).toBe(['clear', 'rerun', 'invitation-removal-failed', 'failed-read', 'release-failed'].includes(scenario));
      const edits = existsSync(mutations) ? readFileSync(mutations, 'utf8').trim().split('\n') : [];
      expect(edits).toEqual(expectedMutations);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('claims an unstarted self-assigned issue only when --allow-self-assignee is passed', () => {
    const temp = mkdtempSync(join(tmpdir(), 'github-claim-markers-self-'));
    try {
      const mutations = join(temp, 'tracker-mutations');
      const flag = join(temp, 'claim-flag');
      writeFileSync(join(temp, 'gh'), ghFixture, { mode: 0o755 });
      writeFileSync(join(temp, 'git'), gitFixture, { mode: 0o755 });
      const result = spawnSync(process.execPath, [
        join(root, 'scripts/github-claim-markers.js'), 'github.com', 'example/widget', '42', '--allow-self-assignee',
      ], {
        encoding: 'utf8',
        cwd: temp,
        env: { ...process.env, PATH: `${temp}${delimiter}${process.env.PATH}`,
          CLAIM_SCENARIO: 'shared-login', CLAIM_MUTATIONS: mutations, CLAIM_FLAG: flag },
      });
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe('claimed #42');
      expect(readFileSync(mutations, 'utf8').trim().split('\n')).toEqual([
        '--add-label in-progress',
        '--remove-label help wanted',
      ]);
      expect(existsSync(flag)).toBe(true);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
});

describe('ownership key storage against a real git repository', () => {
  const KEY = 'branch.claim/issue-42.portosClaimMarked';
  const markerScript = join(root, 'scripts/github-claim-markers.js');

  const git = (cwd, ...args) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
    return result.stdout.trim();
  };
  const configOrNull = (cwd, key) => {
    const result = spawnSync('git', ['config', '--get', key], { cwd, encoding: 'utf8' });
    return result.status === 0 ? result.stdout.trim() : null;
  };

  // Only gh is faked; git is real so config writes really contend for .git/config.lock.
  const makeRepo = () => {
    const temp = mkdtempSync(join(tmpdir(), 'github-claim-markers-git-'));
    const bin = join(temp, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'gh'), ghFixture, { mode: 0o755 });
    const repo = join(temp, 'repo');
    git(temp, 'init', '-q', '--bare', join(temp, 'origin.git'));
    git(temp, 'init', '-q', '-b', 'main', repo);
    git(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init');
    git(repo, 'remote', 'add', 'origin', join(temp, 'origin.git'));
    git(repo, 'checkout', '-q', '-b', 'claim/issue-42');
    return { temp, bin, repo };
  };

  const runMarker = ({ cwd, bin, issue, mutations, env = {} }) => new Promise(resolve => {
    execFile(process.execPath, [markerScript, 'github.com', 'example/widget', String(issue)], {
      cwd, encoding: 'utf8',
      env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, CLAIM_SCENARIO: 'clear', CLAIM_MUTATIONS: mutations, ...env },
    }, (error, stdout) => resolve({ status: error ? error.code : 0, stdout: stdout.trim() }));
  });

  it.skipIf(process.platform === 'win32')('stores the key after a held config.lock is released, and a rerun claims', async () => {
    const { temp, bin, repo } = makeRepo();
    try {
      const mutations = join(temp, 'mutations');
      const lock = join(repo, '.git', 'config.lock');
      writeFileSync(lock, '');
      const first = await runMarker({ cwd: repo, bin, issue: 42, mutations, env: { CLAIM_UNLOCK_AFTER_EDIT: lock } });
      expect(first).toEqual({ status: 0, stdout: 'claimed #42' });
      expect(configOrNull(repo, KEY)).toBe('true');
      const second = await runMarker({ cwd: repo, bin, issue: 42, mutations });
      expect(second).toEqual({ status: 0, stdout: 'claimed #42' });
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }, 20_000);

  it.skipIf(process.platform === 'win32')('keeps the claim and names the missing key when config.lock is never released', async () => {
    const { temp, bin, repo } = makeRepo();
    try {
      const lock = join(repo, '.git', 'config.lock');
      writeFileSync(lock, '');
      const result = await runMarker({ cwd: repo, bin, issue: 42, mutations: join(temp, 'mutations') });
      expect(result).toEqual({
        status: 0,
        stdout: `claimed #42 (ownership key not stored; run: git config ${KEY} true)`,
      });
      expect(configOrNull(repo, KEY)).toBeNull();
      expect(existsSync(lock)).toBe(true);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }, 20_000);

  it.skipIf(process.platform === 'win32')('stores every key when six runs in linked worktrees race for config.lock', async () => {
    const { temp, bin, repo } = makeRepo();
    try {
      const issues = [101, 102, 103, 104, 105, 106];
      for (const issue of issues) {
        git(repo, 'worktree', 'add', '-q', '-b', `claim/issue-${issue}`, join(temp, `wt-${issue}`), 'main');
      }
      const results = await Promise.all(issues.map(issue => runMarker({
        cwd: join(temp, `wt-${issue}`), bin, issue, mutations: join(temp, `mutations-${issue}`),
      })));
      results.forEach((result, index) => expect(result).toEqual({ status: 0, stdout: `claimed #${issues[index]}` }));
      for (const issue of issues) {
        expect(configOrNull(repo, `branch.claim/issue-${issue}.portosClaimMarked`)).toBe('true');
      }
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }, 30_000);

  it.skipIf(process.platform === 'win32')('removes the key when a competing claim is found', async () => {
    const { temp, bin, repo } = makeRepo();
    try {
      const result = await runMarker({ cwd: repo, bin, issue: 42, mutations: join(temp, 'mutations'), env: { CLAIM_SCENARIO: 'competing-pr' } });
      expect(result).toEqual({ status: 1, stdout: 'yielded candidate #42 (competing-open-pr)' });
      expect(configOrNull(repo, KEY)).toBeNull();
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }, 20_000);

  it.skipIf(process.platform === 'win32')('names the key to remove when config.lock blocks the unset', async () => {
    const { temp, bin, repo } = makeRepo();
    try {
      const mutations = join(temp, 'mutations');
      const claimed = await runMarker({ cwd: repo, bin, issue: 42, mutations });
      expect(claimed).toEqual({ status: 0, stdout: 'claimed #42' });
      writeFileSync(join(repo, '.git', 'config.lock'), '');
      const blocked = await runMarker({ cwd: repo, bin, issue: 42, mutations, env: { CLAIM_SCENARIO: 'competing-pr' } });
      expect(blocked).toEqual({
        status: 1,
        stdout: `yielded candidate #42 (competing-open-pr; ownership key not removed; run: git config --unset ${KEY})`,
      });
      expect(configOrNull(repo, KEY)).toBe('true');
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }, 20_000);
});
