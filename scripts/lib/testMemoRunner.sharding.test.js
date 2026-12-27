import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  listRepositoryFiles,
  SERVER_HEAVY_SHARD_OWNERS,
  serverShardSlice,
  vitestShardHashInput,
  vitestShardRange,
  vitestShardSlice,
  writeSelectionFile,
} from './testMemoRunner.js';
import { isClientBrowserSuite } from './browserSuites.js';
import { CLIENT_HEAVY_SHARD_OWNERS } from './testMemoSharding.js';
import { computeTestMemoKeys } from './testMemo/analyzer.js';
import { createDiskFs } from './testMemo.js';
import { FULL_SUITE_SHARDS, shardIndexes } from './ciPlanOutput.js';
import { listWorkspaceTests, toRepoPath } from './workspaceTests.js';
import { numpyVenvSuites } from '../run-ci-tests.js';

const repoRootDir = nodePath.join(import.meta.dirname, '../..');

describe('test inventory and sharding', () => {
  it('hashes the forward-slashed root-relative path on every platform, like Vitest', () => {
    // pathe's resolve slashes before the slice, so a Windows root yields the same tail as a POSIX one.
    expect(vitestShardHashInput('server/lib/x.test.js', { repoRoot: '/repo', scope: 'server', path: posix })).toBe('/lib/x.test.js');
    expect(vitestShardHashInput('scripts/x.test.js', { repoRoot: '/repo', scope: 'server', path: posix })).toBe('s/x.test.js');
    expect(vitestShardHashInput('server/lib/x.test.js', { repoRoot: 'D:\\a\\repo', scope: 'server', path: win32 })).toBe('/lib/x.test.js');
    expect(vitestShardHashInput('scripts/x.test.js', { repoRoot: 'D:\\a\\repo', scope: 'server', path: win32 })).toBe('s/x.test.js');
    // So the partition is the same on both platforms for the same repository layout.
    const files = ['server/lib/a.test.js', 'server/lib/b.test.js', 'server/lib/c.test.js', 'scripts/d.test.js', 'scripts/e.test.js'];
    const slices = (path, repoRoot) => [1, 2].map((index) => vitestShardSlice(files, { repoRoot, scope: 'server', index, count: 2, path }));
    expect(slices(win32, 'D:\\a\\repo')).toEqual(slices(posix, '/repo'));
    expect(slices(posix, '/repo').flat().sort()).toEqual([...files].sort());
  });

  it('pins heavy client suites on the full matrix and partitions the client inventory', () => {
    const files = listWorkspaceTests('client', { repoRoot: repoRootDir }).map((file) => toRepoPath('client', file));
    const browser = files.filter(isClientBrowserSuite);
    const plain = files.filter((file) => !isClientBrowserSuite(file));
    const count = FULL_SUITE_SHARDS.client;
    const pinned = (file) => Number.isInteger(CLIENT_HEAVY_SHARD_OWNERS[file]);
    const shardOptions = (index) => ({ repoRoot: '/repo', scope: 'client', index, count });
    const slices = shardIndexes(count).map((index) => serverShardSlice(files, shardOptions(index)));
    expect(slices.flat().sort()).toEqual([...files].sort());
    expect(new Set(slices.flat()).size).toBe(files.length);

    const owners = Object.entries(CLIENT_HEAVY_SHARD_OWNERS);
    expect(owners.length).toBeGreaterThan(0);
    for (const [file, index] of owners) {
      expect(files, file).toContain(file);
      expect(index, file).toBeGreaterThanOrEqual(1);
      expect(index, file).toBeLessThanOrEqual(count);
      expect(slices[index - 1], file).toContain(file);
    }
    // Every shard owns at least one heavy suite, pinned or not a browser one alike.
    expect(new Set(owners.map(([, index]) => index)).size).toBe(count);

    const roundRobin = browser.filter((file) => !pinned(file)).sort();
    slices.forEach((slice, i) => {
      expect(slice.filter((file) => isClientBrowserSuite(file) && !pinned(file)))
        .toEqual(roundRobin.filter((_, pos) => pos % count === i));
      const hashed = vitestShardSlice(files, shardOptions(i + 1)).filter((file) => !isClientBrowserSuite(file) && !pinned(file));
      expect(slice.filter((file) => !isClientBrowserSuite(file) && !pinned(file))).toEqual(hashed);
    });

    // Deterministic regardless of input order.
    const reversed = [...files].reverse();
    for (let index = 1; index <= count; index++) {
      expect([...serverShardSlice(reversed, shardOptions(index))].sort())
        .toEqual([...slices[index - 1]].sort());
    }
    // Non-divisor widths ignore the full-width pins and balance browser suites round-robin without dropping files.
    const sortedBrowser = [...browser].sort();
    const nonDivisorCount = 4;
    const nonDivisorSlices = shardIndexes(nonDivisorCount).map((index) =>
      serverShardSlice(files, { ...shardOptions(index), count: nonDivisorCount }));
    expect(nonDivisorSlices.flat().sort()).toEqual([...files].sort());
    expect(new Set(nonDivisorSlices.flat()).size).toBe(files.length);
    nonDivisorSlices.forEach((slice, i) => {
      expect(slice.filter(isClientBrowserSuite)).toEqual(sortedBrowser.filter((_, pos) => pos % nonDivisorCount === i));
    });
    expect(serverShardSlice(plain, { ...shardOptions(1), owners: {} })).toEqual(vitestShardSlice(plain, shardOptions(1)));
  });

  it('folds heavy client shard owners onto 3-shard and 2-shard widths with full partitioning and determinism', () => {
    const files = listWorkspaceTests('client', { repoRoot: repoRootDir }).map((file) => toRepoPath('client', file));
    const browser = files.filter(isClientBrowserSuite);
    const plain = files.filter((file) => !isClientBrowserSuite(file));
    const pinned = (file) => Number.isInteger(CLIENT_HEAVY_SHARD_OWNERS[file]);
    const owners = Object.entries(CLIENT_HEAVY_SHARD_OWNERS);
    const unpinnedBrowser = browser.filter((file) => !pinned(file)).sort();

    for (const count of [3, 2]) {
      const shardOptions = (index) => ({ repoRoot: '/repo', scope: 'client', index, count });
      const slices = shardIndexes(count).map((index) => serverShardSlice(files, shardOptions(index)));
      expect(slices.flat().sort()).toEqual([...files].sort());
      expect(new Set(slices.flat()).size).toBe(files.length);

      for (const [file, fullShard] of owners) {
        const foldedShard = ((fullShard - 1) % count) + 1;
        expect(slices[foldedShard - 1], `${file} -> shard ${foldedShard}/${count}`).toContain(file);
      }

      slices.forEach((slice, i) => {
        expect(slice.filter((file) => isClientBrowserSuite(file) && !pinned(file)))
          .toEqual(unpinnedBrowser.filter((_, pos) => pos % count === i));
        const hashed = vitestShardSlice(files, shardOptions(i + 1)).filter((file) => !isClientBrowserSuite(file) && !pinned(file));
        expect(slice.filter((file) => !isClientBrowserSuite(file) && !pinned(file))).toEqual(hashed);
      });

      const reversed = [...files].reverse();
      for (let index = 1; index <= count; index++) {
        expect([...serverShardSlice(reversed, shardOptions(index))].sort())
          .toEqual([...slices[index - 1]].sort());
      }
    }

    // Happy-dom-only 3-shard runs ignore excluded browser suites while folding non-browser heavy pins.
    const plainSlices = shardIndexes(3).map((index) => serverShardSlice(plain, { repoRoot: '/repo', scope: 'client', index, count: 3 }));
    expect(plainSlices.flat().sort()).toEqual([...plain].sort());
    expect(new Set(plainSlices.flat()).size).toBe(plain.length);
    for (const [file, fullShard] of owners) {
      if (isClientBrowserSuite(file)) continue;
      const foldedShard = ((fullShard - 1) % 3) + 1;
      expect(plainSlices[foldedShard - 1], file).toContain(file);
    }

    // Explicit options.owners overrides default folding without extra modulo mapping.
    const [sampleHeavy] = owners[0];
    expect(serverShardSlice(plain, { repoRoot: '/repo', scope: 'client', index: 1, count: 3, owners: {} }))
      .toEqual(vitestShardSlice(plain, { repoRoot: '/repo', scope: 'client', index: 1, count: 3 }));
    const sentinelSlices = shardIndexes(3).map((index) =>
      serverShardSlice(files, { repoRoot: '/repo', scope: 'client', index, count: 3, owners: { [sampleHeavy]: -1 } }));
    expect(sentinelSlices.flat()).not.toContain(sampleHeavy);
    const outOfRangeOverride = shardIndexes(3).map((index) =>
      serverShardSlice(files, { repoRoot: '/repo', scope: 'client', index, count: 3, owners: { [sampleHeavy]: 4 } }));
    expect(outOfRangeOverride.flat()).not.toContain(sampleHeavy);
  });

  it('pins heavy server suites on the full-width matrix and leaves all other files on their hash slices', () => {
    const heavy = Object.keys(SERVER_HEAVY_SHARD_OWNERS);
    const extras = ['server/lib/a.test.js', 'server/lib/b.test.js', 'scripts/plain.test.js'];
    const files = [...heavy, ...extras];
    const count = FULL_SUITE_SHARDS.server;
    const shardOptions = (index) => ({ repoRoot: '/repo', scope: 'server', index, count });
    const slices = shardIndexes(count).map((index) => serverShardSlice(files, shardOptions(index)));
    expect(slices.flat().sort()).toEqual([...files].sort());
    for (const [file, owner] of Object.entries(SERVER_HEAVY_SHARD_OWNERS)) {
      expect(slices[owner - 1], file).toContain(file);
    }
    slices.forEach((slice, i) => {
      const hashed = vitestShardSlice(files, shardOptions(i + 1)).filter((file) => !SERVER_HEAVY_SHARD_OWNERS[file]);
      expect(slice.filter((file) => !SERVER_HEAVY_SHARD_OWNERS[file])).toEqual(hashed);
    });

    const smallerMatrix = { ...shardOptions(2), count: 2 };
    expect(serverShardSlice(files, smallerMatrix)).toEqual(vitestShardSlice(files, smallerMatrix));
    expect(serverShardSlice(extras, shardOptions(1))).toEqual(vitestShardSlice(extras, shardOptions(1)));
  });

  it('partitions every server test file with valid generated owners and co-located CTC suites', () => {
    const scope = 'server';
    const repoRoot = repoRootDir;
    const files = listWorkspaceTests(scope, { repoRoot, env: { PORTOS_CI_BROWSER_OWNER: 'unit' } })
      .map((file) => toRepoPath(scope, file));
    const count = FULL_SUITE_SHARDS.server;
    const slices = shardIndexes(count).map((index) => serverShardSlice(files, { repoRoot, scope, index, count }));
    expect(slices.flat().sort()).toEqual([...files].sort());

    const heavy = Object.keys(SERVER_HEAVY_SHARD_OWNERS);
    expect(heavy.length).toBeGreaterThan(0);
    expect(files).toEqual(expect.arrayContaining(heavy));
    for (const [file, owner] of Object.entries(SERVER_HEAVY_SHARD_OWNERS)) {
      expect(owner, file).toBeGreaterThanOrEqual(1);
      expect(owner, file).toBeLessThanOrEqual(count);
    }
    expect(new Set(numpyVenvSuites('full').map((file) => SERVER_HEAVY_SHARD_OWNERS[file])).size).toBe(1);
  });

  it('partitions all four Windows slices exactly like Vitest\'s sequencer', async () => {
    expect([1, 2, 3].map((index) => vitestShardRange(7, index, 3))).toEqual([[0, 3], [3, 5], [5, 7]]);
    expect([1, 2].map((index) => vitestShardRange(1, index, 2))).toEqual([[0, 1], [1, 1]]);
    const fixture = mkdtempSync(join(tmpdir(), 'portos-shard-parity-'));
    try {
      const host = join(fixture, 'host');
      mkdirSync(host);
      const files = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta'].map((name) => `${name}.test.js`);
      for (const file of files) writeFileSync(join(fixture, file), "import { it } from 'vitest';\nit('x', () => {});\n");
      writeFileSync(join(fixture, 'vitest.config.mjs'), 'export default { test: { include: ["*.test.js"], maxWorkers: 1 } };');
      // Vitest's JS entry through node: the .bin shim cannot be started by execFileSync on Windows.
      const vitest = join(import.meta.dirname, '..', '..', 'server', 'node_modules', 'vitest', 'vitest.mjs');
      const env = { ...process.env, NODE_ENV: 'test', TMPDIR: host, TMP: host, TEMP: host, NODE_DISABLE_COMPILE_CACHE: '1', PORTOS_CI_TEST_SELECTION: '' };
      delete env.PORTOS_TEST_TEMP_ROOT;
      await Promise.all([1, 2, 3, 4].map(async (index) => {
        const report = join(fixture, `shard${index}.json`);
        await execFileAsync(process.execPath, [vitest, 'run', `--shard=${index}/4`, '--config', join(fixture, 'vitest.config.mjs'), '--root', fixture, '--reporter=json', `--outputFile=${report}`], { cwd: fixture, env, encoding: 'utf8', timeout: 60_000 });
        const ran = JSON.parse(readFileSync(report, 'utf8')).testResults.map((suite) => suite.name.replace(/\\/g, '/').split('/').pop()).sort();
        expect(ran, `shard ${index}`).toEqual(vitestShardSlice(files, { repoRoot: fixture, scope: '.', index, count: 4 }).sort());
      }));
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  }, 120_000);

  it('writes the selection Vitest reads as workspace-relative paths', () => {
    const selection = writeSelectionFile({ scope: 'server', include: ['server/lib/a.test.js', 'scripts/x.test.js'], exclude: [] });
    try {
      expect(JSON.parse(readFileSync(selection.path, 'utf8'))).toEqual({ include: ['lib/a.test.js', '../scripts/x.test.js'], exclude: [] });
    } finally {
      rmSync(selection.dir, { recursive: true, force: true });
    }
    const full = writeSelectionFile({ scope: 'client', include: null, exclude: ['client/src/a.test.jsx'] });
    try {
      expect(JSON.parse(readFileSync(full.path, 'utf8'))).toEqual({ include: null, exclude: ['src/a.test.jsx'] });
    } finally {
      rmSync(full.dir, { recursive: true, force: true });
    }
  });

  it('keeps server/lib/realtime/server.test.js memoizable', () => {
    const disk = createDiskFs(repoRootDir, nodeFs, nodePath);
    const tracked = listRepositoryFiles(repoRootDir);
    const serverSuite = 'server/lib/realtime/server.test.js';
    const serverFloor = computeTestMemoKeys([serverSuite], {
      fs: disk, workspace: 'server', env: {}, listFiles: () => tracked,
    }).get(serverSuite).floor;
    expect(serverFloor, serverFloor.reason).toMatchObject({ memoizable: true, key: expect.any(String), reasons: [] });
  });
});
