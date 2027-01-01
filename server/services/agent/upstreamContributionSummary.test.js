import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execGit } from '../../lib/execGit.js';
import { readContributionSummary } from './upstreamContributionSummary.js';

const roots = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

describe('upstream contribution description', () => {
  it('uses actual commit subjects, notes and net changes from a real isolated Git repository', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'contribution-summary-'));
    roots.push(dir);
    const git = (args, cwd = dir, options = {}) => execGit(args, cwd, options);
    await git(['init', '--template=']);
    await git(['config', 'user.name', 'Fixture']);
    await git(['config', 'user.email', 'fixture@example.invalid']);
    await git(['config', 'core.hooksPath', '/dev/null']);
    await git(['config', 'commit.gpgsign', 'false']);
    await writeFile(join(dir, 'game.js'), 'const stage = 1;\n');
    await writeFile(join(dir, 'obsolete.js'), 'old\n');
    await git(['add', '.']);
    await git(['commit', '-m', 'base']);
    const baseSha = (await git(['rev-parse', 'HEAD'])).stdout.trim();
    await writeFile(join(dir, 'game.js'), 'const stage = 3;\n');
    await writeFile(join(dir, 'game test.js'), 'assertStage(3);\n');
    await rm(join(dir, 'obsolete.js'));
    await git(['add', '-A']);
    await git(['commit', '-m', '[Resume] Add staged traversal', '-m',
      'Add three stages and preserve the save transition.\nTests: fixture assertions passed.\nSession: private-run-identifier\nCo-authored-by: Example <private@example.invalid>\nSee https://example.invalid/private and ping @someone.\nFixes #99']);
    const headSha = (await git(['rev-parse', 'HEAD'])).stdout.trim();
    const { title, body } = await readContributionSummary({ git, workspacePath: dir, baseSha, headSha, issue: '42' });
    expect(title).toBe('Add staged traversal');
    expect(body).toContain('Add three stages and preserve the save transition.');
    expect(body).toContain('Commit notes (author-written, not independently verified)');
    expect(body).toContain('Tests: fixture assertions passed.');
    expect(body).toContain('Added `game test.js`');
    expect(body).toContain('Modified `game.js`');
    expect(body).toContain('Removed `obsolete.js`');
    expect(body).toContain('3 files changed, 2 insertions(+), 2 deletions(-)');
    expect(body).toContain('`git diff --check`: passed.');
    expect(body).toContain('Refs #42');
    expect(body).not.toContain('[Resume]');
    expect(body).not.toContain('private-run-identifier');
    expect(body).not.toContain('private@example.invalid');
    expect(body).not.toContain('https://example.invalid');
    expect(body).not.toContain('@someone');
    expect(body).not.toContain('Fixes #99');
    expect(body).not.toContain(dir);
  });

  it('attributes coding from the recorded run and local review only from final-commit reports', async () => {
    const git = vi.fn(async args => ({
      stdout: args[0] === 'log'
        ? ['Earlier change', 'Review: earlier-model (effort: high)', 'Final change',
          'Review: self-review\nReview: vendor/reviewer-2 (effort: xhigh)\nReview: vendor/reviewer-2 (effort: xhigh)\nReview: unverified (effort: unknown)\nReview: /Users/example/private-model (effort: high)\nReview: ghp_abcdefghijklmnopqrstuvwxyz1234 (effort: high)'].join('\0') + '\0'
        : args.includes('--name-status') ? 'M\0game.js\0' : '',
      exitCode: 0,
    }));
    const { body } = await readContributionSummary({ git, workspacePath: '/fixture', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40),
      codingRun: { model: 'coding-family-2', effort: 'medium' } });
    expect(body).toContain('## AI contribution');
    expect(body).toContain('- Coding: `coding-family-2` (effort: `medium`).');
    expect(body).toContain('- Self-review (author-reported): `coding-family-2` (effort: `medium`).');
    expect(body.match(/Review \(author-reported\): `vendor\/reviewer-2` \(effort: `xhigh`\)/g)).toHaveLength(1);
    for (const hidden of ['earlier-model', 'unverified (effort', '/Users/example', 'ghp_abcdefghijklmnopqrstuvwxyz1234', 'left open for upstream maintainer review']) {
      expect(body).not.toContain(hidden);
    }
  });

  it('does not invent unavailable coding/review attribution or publish unsafe model values', async () => {
    const git = vi.fn(async args => ({ stdout: args[0] === 'log' ? 'Change\0\0' : args.includes('--name-status') ? 'M\0game.js\0' : '', exitCode: 0 }));
    const { body } = await readContributionSummary({ git, workspacePath: '/fixture', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40),
      codingRun: { model: 'https://private.invalid/model', effort: 'invented', providerId: 'not-a-model' } });
    expect(body).toContain('- Coding: model not recorded (effort: not recorded).');
    expect(body).not.toContain('private.invalid');
    expect(body).not.toContain('not-a-model');
    expect(body).not.toContain('author-reported):');
  });

  it('uses a complete word title and never claims project tests passed when the publisher did not run them', async () => {
    const subject = 'Add a series of stages for the game that allow the player to walk between rooms and restore saved state without restarting the entire expedition';
    const git = vi.fn(async args => ({
      stdout: args[0] === 'log' ? subject + '\0\0' : args.includes('--name-status') ? 'M\0game.js\0' : '',
      exitCode: args.includes('--check') ? 2 : 0,
    }));
    const { title, body } = await readContributionSummary({ git, workspacePath: '/fixture', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) });
    expect(title.length).toBeLessThanOrEqual(110);
    expect(subject.startsWith(title.slice(0, -1) + ' ')).toBe(true);
    expect(title.endsWith('…')).toBe(true);
    expect(body).toContain('reported whitespace errors');
    expect(body).toContain('not independently verified');
    expect(git.mock.calls.every(([args]) => args.includes('--no-ext-diff') || args[0] === 'log')).toBe(true);
  });

  it('falls back to subjects when a commit body exceeds the bounded read', async () => {
    const git = vi.fn(async args => {
      if (args.includes('--format=%s%x00%b')) throw Object.assign(new Error('oversized'), { code: 'GIT_OUTPUT_LIMIT' });
      return { stdout: args[0] === 'log' ? 'Add staged traversal\0\0' : args.includes('--name-status') ? 'M\0game.js\0' : '', exitCode: 0 };
    });
    const { title, body } = await readContributionSummary({ git, workspacePath: '/fixture', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) });
    expect(title).toBe('Add staged traversal');
    expect(body).toContain('Commit notes exceed the description input limit');
    expect(body).toContain('Modified `game.js`');
  });

  it('falls back to actual changed paths, reports a failed validation read honestly, and bounds output', async () => {
    const files = Array.from({ length: 23 }, (_, i) => 'M\0file-' + i + '.js\0').join('');
    const git = vi.fn(async args => {
      if (args.includes('--check')) throw new Error('unavailable');
      return { stdout: args[0] === 'log' ? 'wip\0\0' : args.includes('--name-status') ? files : '', exitCode: 0 };
    });
    const { title, body } = await readContributionSummary({ git, workspacePath: '/fixture', baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40) });
    expect(title).toBe('Update 23 repository files');
    expect(body).toContain('3 more files');
    expect(body).not.toContain('file-20.js');
    expect(body).toContain('result unavailable');
  });
});
