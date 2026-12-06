import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

vi.mock('../../lib/bufferedSpawn.js', () => ({ bufferedSpawn: vi.fn() }));

import { bufferedSpawn } from '../../lib/bufferedSpawn.js';
import { rehearseEidoverseLegacyWorld } from './eidoverseWorldScratchRehearsal.js';

const commit = 'ac'.repeat(20);
const world = 'old-garden';
const log = Buffer.from('world log data not for the user-facing report');
const poses = Buffer.from('{"old-name":[12,0,47]}');
const digest = (value) => createHash('sha256').update(value).digest('hex');
const pin = (value) => ({ size: value.length, sha256: digest(value) });
const processResult = (stdout = '', code = 0) => ({ code, success: code === 0, stdout, stderr: '', timedOut: false });
const reportFor = (overrides = {}) => ({
  v: 1, world, founderKey: null, source: { file: 'log.jsonl', ...pin(log), poses: null, unparsedLines: 0 },
  entries: { old: 9, new: 15, divergences: 0 },
  people: [
    { role: 'owner', account: null, name: 'private resident' },
    { role: 'owner', account: 'private-account' },
    { role: 'builder', account: null },
  ],
  models: { unhashed: ['private-missing-model'] },
  refused: null, ...overrides,
});
const frame = (report, hash = digest(JSON.stringify(report))) => `report-json ${JSON.stringify({ report, hash })}\n`;

it.runIf(process.platform === 'win32')('does not start an unsupported Windows runtime', async () => {
  expect(await rehearseEidoverseLegacyWorld({ world, log })).toEqual({ status: 'unavailable', reason: 'unsupported-platform' });
  expect(bufferedSpawn).not.toHaveBeenCalled();
});

describe.skipIf(process.platform === 'win32')('Eidoverse scratch rehearsal', () => {
  let checkout;
  let target;

  beforeEach(async () => {
    checkout = await realpath(await mkdtemp(join(tmpdir(), 'portos-rehearsal-target-test-')));
    await mkdir(join(checkout, 'tools'));
    await writeFile(join(checkout, 'tools', 'world.ts'), '// fixture tool');
    target = { checkout, commit, git: join(checkout, 'git'), bun: join(checkout, 'bun') };
    bufferedSpawn.mockReset();
    bufferedSpawn
      .mockResolvedValueOnce(processResult(`${checkout}\n${commit}\n`))
      .mockResolvedValueOnce(processResult('tools/world.ts\n'))
      .mockResolvedValueOnce(processResult('', 1))
      .mockResolvedValueOnce(processResult());
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(checkout, { recursive: true, force: true });
  });

  it('runs fixed dry-run arguments using only private scratch paths and erases the copies', async () => {
    vi.stubEnv('WORLDS_DIR', '/backend/live-worlds-not-for-import');
    vi.stubEnv('SECRET_TOKEN', 'secret-not-for-import');
    vi.stubEnv('AGENT_TOKENS_PATH', '/backend/auth-registry-not-for-import');
    let scratch;
    bufferedSpawn.mockImplementationOnce(async (command, args, options) => {
      const { cwd, env } = options;
      scratch = cwd;
      expect(command).toBe(target.bun);
      expect(args).toEqual([
        '--no-env-file', '--no-install', join(checkout, 'tools', 'world.ts'),
        'translate', '--dry-run', '--no-founder-key', '--json', '--', world,
      ]);
      expect(options).toMatchObject({ processGroup: true, shell: false, timeoutMs: 300_000 });
      expect(env).toMatchObject({
        WORLDS_DIR: join(scratch, 'worlds'), OPT_DIR: join(scratch, 'opt'),
        EIDOVERSE_DIR: join(scratch, 'library'), PATCH_DIR: join(scratch, 'patches'),
        BACKUPS_DIR: join(scratch, 'backups'), HOME: join(scratch, 'home'),
        PATH: dirname(target.git), PWD: scratch, AGENT_TOKENS_PATH: join(scratch, 'no-agent-tokens.json'),
      });
      expect(env).not.toHaveProperty('SECRET_TOKEN');
      expect(await readFile(join(env.WORLDS_DIR, world, 'log.jsonl'))).toEqual(log);
      expect(await readFile(join(env.WORLDS_DIR, world, 'poses.json'))).toEqual(poses);
      expect((await lstat(scratch)).mode & 0o777).toBe(0o700);
      expect((await lstat(join(env.WORLDS_DIR, world, 'log.jsonl'))).mode & 0o777).toBe(0o600);
      await writeFile(join(env.WORLDS_DIR, '.custody.json'), 'scratch side effect only');
      return { ...processResult(frame(reportFor({ source: { ...reportFor().source, poses: pin(poses) } }))),
        stderr: 'secret-in-importer-diagnostic' };
    });
    const result = await rehearseEidoverseLegacyWorld({ target, world, log, poses });

    expect(result).toEqual({
      status: 'rehearsed', world, targetCommit: commit, source: pin(log), poses: pin(poses),
      entries: { old: 9, projected: 15, divergences: 0, unparsed: 0 },
      unmappedOwners: 1, missingModelCount: 1, founderAttested: false, applyAllowed: false,
    });
    await expect(lstat(scratch)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('reports confirmed absent originals without exposing the requested path or scratch inventory', async () => {
    const missing = 'store/aaaaaaaaaaaaaaaa.glb';
    bufferedSpawn.mockResolvedValueOnce(processResult(frame(reportFor({ models: { hashed: 0, unhashed: [missing] } }))));
    const result = await rehearseEidoverseLegacyWorld({ target, world, log }, { assetApp: { repoPath: checkout } });
    expect(result).toMatchObject({ status: 'rehearsed', originalModels: { requested: 1, verified: 0 }, missingModelCount: 1 });
    expect(JSON.stringify(result)).not.toContain(missing);
    expect(result).not.toHaveProperty('models');
  });

  it('does not run Bun when the declared commit changed', async () => {
    bufferedSpawn.mockReset().mockResolvedValueOnce(processResult(`${checkout}\n${'ab'.repeat(20)}\n`));
    expect(await rehearseEidoverseLegacyWorld({ target, world, log })).toEqual({ status: 'unavailable', reason: 'target-changed' });
    expect(bufferedSpawn).toHaveBeenCalledTimes(1);
  });

  it.each([
    { check: 'checkout is attached', results: [processResult('refs/heads/main\n')], calls: 3 },
    { check: 'checkout has changed files', results: [processResult('', 1), processResult(' M tools/world.ts\n')], calls: 4 },
  ])('does not run Bun when $check', async ({ results, calls }) => {
    bufferedSpawn.mockReset()
      .mockResolvedValueOnce(processResult(`${checkout}\n${commit}\n`))
      .mockResolvedValueOnce(processResult('tools/world.ts\n'));
    for (const result of results) bufferedSpawn.mockResolvedValueOnce(result);
    expect(await rehearseEidoverseLegacyWorld({ target, world, log })).toMatchObject({ reason: 'target-changed' });
    expect(bufferedSpawn).toHaveBeenCalledTimes(calls);
  });

  it.each([
    { label: 'duplicate machine reports', build: () => frame(reportFor()).repeat(2), reason: 'report-missing' },
    { label: 'invalid hash', build: () => frame(reportFor(), 'dd'.repeat(32)), reason: 'report-invalid' },
    { label: 'different input', build: () => frame(reportFor({ source: { ...reportFor().source, sha256: 'ab'.repeat(32) } })), reason: 'report-invalid' },
    { label: 'different world', build: () => frame(reportFor({ world: 'elsewhere' })), reason: 'report-invalid' },
    { label: 'unexpected claim', build: () => frame(reportFor({ claim: 'private actor' })), reason: 'report-invalid' },
    { label: 'unexpected founder', build: () => frame(reportFor({ founderKey: 'private key string' })), reason: 'report-invalid' },
    { label: 'inconsistent exit', build: () => frame(reportFor({ refused: 'not safe' })), reason: 'report-invalid' },
  ])('withholds $label without forwarding private data', async ({ build, reason }) => {
    bufferedSpawn.mockResolvedValueOnce({ ...processResult(build()), stderr: 'private raw stderr' });
    expect(await rehearseEidoverseLegacyWorld({ target, world, log })).toEqual({ status: 'unavailable', reason });
  });

  it('reports a structured refusal without forwarding its prose', async () => {
    bufferedSpawn.mockResolvedValueOnce(processResult(frame(reportFor({ refused: 'private raw refusal' })), 1));
    const result = await rehearseEidoverseLegacyWorld({ target, world, log });
    expect(result).toMatchObject({ status: 'refused', world, targetCommit: commit, applyAllowed: false });
    expect(JSON.stringify(result)).not.toContain('private');
  });

  it('classifies the pinned CLI ownerless refusal without exporting its suggested claim', async () => {
    bufferedSpawn.mockResolvedValueOnce({ ...processResult('', 1),
      stderr: `"${world}" has no owner, and every translation ends with one: translate it with --claim private text\n` });
    expect(await rehearseEidoverseLegacyWorld({ target, world, log })).toEqual({ status: 'unavailable', reason: 'ownerless-save' });
  });

  it('treats unexpected writes in the scratch world as a failed rehearsal', async () => {
    bufferedSpawn.mockImplementationOnce(async (_command, _args, { env }) => {
      await writeFile(join(env.WORLDS_DIR, world, 'world.jsonl'), 'unexpected');
      return processResult(frame(reportFor()));
    });
    expect(await rehearseEidoverseLegacyWorld({ target, world, log })).toEqual({ status: 'unavailable', reason: 'scratch-world-changed' });
  });

  it('rejects traversal paths, oversized snapshots, and short commits before spawning', async () => {
    expect(await rehearseEidoverseLegacyWorld({ target, world: '../escape', log })).toMatchObject({ reason: 'input-invalid' });
    expect(await rehearseEidoverseLegacyWorld({ target, world, log: Buffer.alloc(64 * 1024 * 1024 + 1) })).toMatchObject({ reason: 'input-invalid' });
    expect(await rehearseEidoverseLegacyWorld({ target: { ...target, commit: commit.slice(0, 7) }, world, log })).toMatchObject({ reason: 'target-invalid' });
    expect(bufferedSpawn).not.toHaveBeenCalled();
  });
});
