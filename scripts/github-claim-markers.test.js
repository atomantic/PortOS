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
} else {
  process.exit(3);
}
`;

const gitFixture = `#!/bin/sh
case "$1" in
  symbolic-ref|for-each-ref) printf '%s\\n' 'claim/issue-42';;
  ls-remote) [ "$CLAIM_SCENARIO" != competing-ref ] || printf '%s\\n' 'hash refs/heads/claim/issue-42';;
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

  it.skipIf(process.platform === 'win32').each([
    ['competing-assignee', 'claim-marker-readback-mismatch'],
    ['competing-pr', 'competing-open-pr'],
    ['competing-ref', 'competing-claim-ref'],
    ['failed-read', 'claim-evidence-unavailable'],
    ['shared-login', 'preexisting-claim-or-ineligible'],
    ['clear', null],
    ['invitation-removal-failed', null],
  ])('gates source edits and push after fresh claim evidence (%s)', (scenario, reason) => {
    const temp = mkdtempSync(join(tmpdir(), 'github-claim-markers-'));
    try {
      const mutations = join(temp, 'tracker-mutations');
      const sourceEdit = join(temp, 'source-edit');
      const push = join(temp, 'push');
      writeFileSync(join(temp, 'gh'), ghFixture, { mode: 0o755 });
      writeFileSync(join(temp, 'git'), gitFixture, { mode: 0o755 });

      const prompt = composeClaimIssuePrompt();
      const phase2 = prompt.split('## Phase 2 — Claim (worktree + markers)')[1].split('## Phase 3')[0];
      const markerCommand = phase2.split('\n').find(line => line.includes('scripts/github-claim-markers.js'));
      expect(markerCommand).toBeDefined();
      const result = spawnSync('bash', ['-c', `${markerCommand.replace('{portosRoot}', root)}
touch "$CLAIM_SOURCE_EDIT"
git push`], {
        encoding: 'utf8',
        cwd: temp,
        env: { ...process.env, PATH: `${temp}${delimiter}${process.env.PATH}`,
          GH_HOST: 'github.com', REPO: 'example/widget', NUM: '42', CLAIM_SCENARIO: scenario,
          CLAIM_MUTATIONS: mutations, CLAIM_SOURCE_EDIT: sourceEdit, CLAIM_PUSH: push },
      });

      expect(result.stderr).toBe('');
      expect(result.status).toBe(reason ? 1 : 0);
      expect(existsSync(sourceEdit)).toBe(!reason);
      expect(existsSync(push)).toBe(!reason);
      if (reason) expect(result.stdout.trim()).toBe(`yielded candidate #42 (${reason})`);
      const expectedMutations = scenario === 'shared-login' ? [] : ['--add-assignee @me --add-label in-progress'];
      if (scenario === 'invitation-removal-failed') expectedMutations.push('--remove-label good first issue');
      if (!reason) expectedMutations.push('--remove-label help wanted');
      const edits = existsSync(mutations) ? readFileSync(mutations, 'utf8').trim().split('\n') : [];
      expect(edits).toEqual(expectedMutations);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
});
