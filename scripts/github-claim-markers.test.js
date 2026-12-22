import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { composeClaimIssuePrompt } from '../server/services/taskPromptDefaults/catalog/claim.js';
import { resolveSwarmBlock } from '../server/services/cos/cosForgeClaimTemplates.js';

const root = fileURLToPath(new URL('../', import.meta.url));

const ghFixture = `#!/usr/bin/env node
const { appendFileSync, existsSync } = require('node:fs');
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
    assignees: after && scenario === 'competing-assignee' ? [{ login: 'worker' }, { login: 'winner' }]
      : after || scenario === 'shared-login' ? [{ login: 'worker' }] : [],
    labels: [
      { name: 'help wanted' },
      ...(after ? [{ name: 'in-progress' }] : []),
      ...(scenario === 'invitation-removal-failed' ? [{ name: 'good first issue' }] : []),
    ],
  }));
} else if (args[0] === 'issue' && args[1] === 'edit') {
  appendFileSync(mutations, args.slice(5).join(' ') + '\\n');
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
      const expectedMutations = scenario === 'shared-login' ? [] : ['--add-assignee @me --add-label in-progress'];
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
});
