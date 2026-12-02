import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readGithubClaimIssueNumbers } from './github-claim-pr-work.js';

describe('GitHub claim PR evidence', () => {
  let root;
  let cwd;
  let release;
  let integrated;
  let main;
  let unintegrated;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'claim-pr-evidence-'));
    const remote = join(root, 'remote');
    cwd = join(root, 'checkout');
    const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const commit = (repo, message) => {
      git('-C', repo, '-c', 'user.name=Example', '-c', 'user.email=ci@example.com',
        '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', message);
      return git('-C', repo, 'rev-parse', 'HEAD');
    };
    git('init', '-b', 'main', remote);
    release = commit(remote, 'release base');
    git('-C', remote, 'branch', 'release');
    git('clone', remote, cwd);
    integrated = commit(remote, 'partial work (#42)\n\nRelated: [issue-43]');
    main = commit(remote, 'current default branch tip');
    git('-C', remote, 'switch', '-c', 'candidate/release');
    unintegrated = commit(remote, 'remaining work (#44)');
    git('-C', cwd, 'fetch', 'origin', 'refs/heads/candidate/release');
  });

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  function pages({ headRefName = 'candidate/release', body = '', hasNextPage = false, defaultOid = main } = {}) {
    return [{ data: { repository: {
      defaultBranchRef: { name: 'main', target: { oid: defaultOid } },
      pullRequests: { pageInfo: { hasNextPage }, nodes: [{
        number: 23, baseRefName: 'release', baseRefOid: release, headRefName, headRefOid: unintegrated, body,
        commits: { pageInfo: { hasNextPage: false }, nodes: [
          { commit: { oid: integrated, message: 'partial work (#42)\n\nRelated: [issue-43]' } },
          { commit: { oid: unintegrated, message: 'remaining work (#44)' } },
        ] },
      }] },
    } } }];
  }

  const scan = runGh => readGithubClaimIssueNumbers('github.com', 'acme/widget', { cwd, runGh });

  it('lets integrated references through on selection and rechecks fresh claim refs and closing trailers before mutation', async () => {
    const releasePromotion = async () => JSON.stringify(pages());
    const selection = await scan(releasePromotion);
    expect(selection).toEqual(new Set([44]));
    expect(await scan(releasePromotion)).toEqual(selection);

    const recheck = await scan(async () => JSON.stringify(pages({ headRefName: 'claim/issue-42', body: 'Closes #43' })));
    expect(recheck).toEqual(new Set([42, 43, 44]));
  });

  it('retains all commit references when the fetched default tip differs from GitHub evidence', async () => {
    const result = await scan(async () => JSON.stringify(pages({ defaultOid: integrated })));
    expect(result).toEqual(new Set([42, 43, 44]));
  });

  it('retains a commit reference when Git cannot resolve its object', async () => {
    const result = await scan(async () => {
      const data = pages();
      const [promotion] = data[0].data.repository.pullRequests.nodes;
      promotion.commits.nodes[0].commit.oid = 'f'.repeat(40);
      return JSON.stringify(data);
    });
    expect(result).toEqual(new Set([42, 43, 44]));
  });

  it('withholds selection when an open PR page or expanded commit page is incomplete', async () => {
    expect(await scan(async () => JSON.stringify(pages({ hasNextPage: true })))).toBeNull();
    expect(await scan(async args => {
      if (args[1] !== 'graphql') return JSON.stringify([{ total_commits: 3, commits: [] }]);
      const data = pages();
      const [promotion] = data[0].data.repository.pullRequests.nodes;
      promotion.commits.pageInfo.hasNextPage = true;
      return JSON.stringify(data);
    })).toBeNull();
  });

  it('withholds selection when GitHub cannot be read', async () => {
    expect(await scan(async () => { throw new Error('offline'); })).toBeNull();
  });
});
