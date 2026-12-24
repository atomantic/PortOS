import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { POSITION_INVARIANCE_FAILURE, shiftSourceText } from './lib/positionInvariance.js';
import { buildManifestFromTimings, MANIFEST_RELATIVE_PATH } from './rebalance-server-shards.js';
import {
  DEFAULT_CO_LOCATED_GROUPS, aggregateTimingRuns, formatShardPrediction, overlayTimings, parseVitestLogTimings, rebalanceServerShards,
} from './lib/serverShardRebalance.js';
import { CLIENT_HEAVY_SHARD_OWNERS, loadServerHeavyShardOwners, SERVER_HEAVY_SHARD_OWNERS, vitestShardSlice } from './lib/testMemoSharding.js';
import { readCiJobs } from './lib/ciWorkflowJobs.js';

const REPO_ROOT = join(import.meta.dirname, '..');

describe('rebalanceServerShards', () => {
  const fixtureFiles = [
    'scripts/ml/align_lyrics_ctc.test.js',
    'scripts/ml/avatarforcing/avatarforcing.test.js',
    'server/lib/heavyA.test.js',
    'server/lib/heavyB.test.js',
    'server/lib/heavyC.test.js',
    'server/lib/heavyD.test.js',
    'server/lib/light1.test.js',
    'server/lib/light2.test.js',
    'server/lib/light3.test.js',
    'server/lib/light4.test.js',
    'server/lib/light5.test.js',
    'server/lib/light6.test.js',
  ];

  const fixtureTimings = [
    { file: 'server/lib/heavyA.test.js', ms: 30000 },
    { file: 'server/lib/heavyB.test.js', ms: 24000 },
    { file: 'server/lib/heavyC.test.js', ms: 18000 },
    { file: 'server/lib/heavyD.test.js', ms: 12000 },
    { file: 'scripts/ml/align_lyrics_ctc.test.js', ms: 4000 },
    { file: 'scripts/ml/avatarforcing/avatarforcing.test.js', ms: 3500 },
    { file: 'server/lib/light1.test.js', ms: 2500 },
    { file: 'server/lib/light2.test.js', ms: 2000 },
    { file: 'server/lib/light3.test.js', ms: 1500 },
    { file: 'server/lib/light4.test.js', ms: 1000 },
    { file: 'server/lib/light5.test.js', ms: 800 },
    { file: 'server/lib/light6.test.js', ms: 600 },
    { file: 'server/lib/deletedSuite.test.js', ms: 99000 },
  ];

  it('assigns heavy suites greedily over hashed remainders, keeps CTC suites co-located, and drops missing files', () => {
    const existing = new Set(fixtureFiles);
    const result = rebalanceServerShards({
      timings: fixtureTimings,
      allFiles: fixtureFiles,
      repoRoot: '/repo',
      shardCount: 4,
      thresholdMs: 5000,
      fileExists: (file) => existing.has(file),
    });

    expect(result.droppedMissing).toEqual(['server/lib/deletedSuite.test.js']);
    expect(result.manifest.owners).not.toHaveProperty('server/lib/deletedSuite.test.js');
    // Unpinned light files stay on their hash slices.
    for (let i = 1; i <= 6; i++) {
      expect(result.manifest.owners).not.toHaveProperty(`server/lib/light${i}.test.js`);
    }
    // Both CTC suites are co-located on one shard even though each is below 5000ms.
    const ctcA = result.manifest.owners['scripts/ml/align_lyrics_ctc.test.js'];
    const ctcB = result.manifest.owners['scripts/ml/avatarforcing/avatarforcing.test.js'];
    expect(ctcA).toBeGreaterThanOrEqual(1);
    expect(ctcA).toBeLessThanOrEqual(4);
    expect(ctcA).toBe(ctcB);

    // Verify greedy starting totals match the hashed remainder of unpinned files.
    const pinnedSet = new Set(Object.keys(result.manifest.owners));
    const timingByFile = new Map(fixtureTimings.map(({ file, ms }) => [file, ms]));
    const expectedRemainder = [1, 2, 3, 4].map((index) => (
      vitestShardSlice(fixtureFiles, { repoRoot: '/repo', scope: 'server', index, count: 4 })
        .filter((file) => !pinnedSet.has(file))
        .reduce((sum, file) => sum + (timingByFile.get(file) ?? 0), 0)
    ));
    expect(result.unpinnedShardMs).toEqual(expectedRemainder);

    // Every heavy suite is assigned to a separate shard, attaining the
    // lower bound imposed by the longest indivisible parallel file.
    for (const heavy of ['heavyA', 'heavyB', 'heavyC', 'heavyD']) {
      expect(result.manifest.owners[`server/lib/${heavy}.test.js`]).toBeGreaterThanOrEqual(1);
    }
    expect([...result.predictedShardMs].sort((a, b) => a - b)).toEqual([12000, 18000, 24000, 30000]);
    expect(formatShardPrediction(result)).toContain('Ratio (max/min):');
  });

  it('accounts for capture time separately from parallel work when assigning heavy suites', () => {
    const timings = [
      { file: 'server/captureA.test.js', ms: 16000 },
      { file: 'server/captureB.test.js', ms: 6000 },
      { file: 'server/captureC.test.js', ms: 4000 },
      ...Array.from({ length: 8 }, (_, i) => ({ file: `server/parallel${i}.test.js`, ms: 8000 })),
    ];
    const exclusiveFiles = timings.slice(0, 3).map(({ file }) => file);
    const result = rebalanceServerShards({
      timings, allFiles: timings.map(({ file }) => file), shardCount: 2,
      exclusiveFiles, workerCount: 4, thresholdMs: 0, coLocatedGroups: [],
    });
    const owners = result.manifest.owners;
    // Flat LPT would assign capture A, B and three parallel files to shard 1.
    // Capture-aware assignment leaves B and C on shard 2 and only two parallel
    // files on shard 1, avoiding a longer serial floor on that shard.
    expect(owners['server/captureA.test.js']).toBe(1);
    expect(owners['server/captureB.test.js']).toBe(2);
    expect(owners['server/captureC.test.js']).toBe(2);
    expect(result.shardLoads[0]).toEqual({ browserCount: 0, captureMs: 16000, parallelMs: 16000, maxParallelMs: 8000 });
    expect(result.predictedShardMs).toEqual([24000, 22000]);
    expect(formatShardPrediction(result)).toContain('parallel 16.0s work across 4 workers');
    expect(formatShardPrediction(result)).toContain('capture 16.0s');
  });

  it('predicts server shards with the hosted one-at-a-time list on any host', () => {
    const timings = [
      { file: 'server/test/guards/repo.guard.test.js', ms: 8000 },
      { file: 'scripts/ci-test-plan.test.js', ms: 12000 },
      { file: 'server/services/musicVideo/publishKit.test.js', ms: 6000 },
    ];
    const result = rebalanceServerShards({
      timings, allFiles: timings.map(({ file }) => file), shardCount: 1, coLocatedGroups: [],
    });
    expect(result.shardLoads[0]).toEqual({ browserCount: 0, captureMs: 6000, parallelMs: 20000, maxParallelMs: 12000 });
  });

  it('rebalances client suites with three workers, no co-located groups, and unpinned browser round-robin', () => {
    const files = [
      ...Array.from({ length: 12 }, (_, i) => `client/src/heavy${i}.test.jsx`),
      ...Array.from({ length: 6 }, (_, i) => `client/src/browser${i}.browser.test.js`),
      ...Array.from({ length: 30 }, (_, i) => `client/src/light${i}.test.js`),
    ];
    const timings = [
      ...files.slice(0, 12).map((file, i) => ({ file, ms: 40000 - i * 2500 })),
      ...files.slice(12, 18).map((file) => ({ file, ms: 3000 })),
    ];
    const result = rebalanceServerShards({ scope: 'client', timings, allFiles: files, repoRoot: '/repo', fileExists: () => true });
    expect(result.workerCount).toBe(3);
    expect(result.manifest.scope).toBe('client');
    expect(result.manifest.shardCount).toBe(6);
    expect(result.manifest.constraints.coLocatedGroups).toEqual([]);
    expect(Object.keys(result.manifest.owners)).toHaveLength(12);
    const sorted = [...result.predictedShardMs].sort((a, b) => a - b);
    expect(sorted.at(-1) / sorted[0]).toBeLessThan(1.5);
    expect(() => rebalanceServerShards({ scope: 'other', timings, allFiles: files })).toThrow(/scope must be server or client/);
  });

  it('commits a client manifest that pins every shard and predicts a balanced cold matrix', () => {
    const manifest = JSON.parse(readFileSync(join(REPO_ROOT, 'scripts/lib/clientShardOwners.generated.json'), 'utf8'));
    expect(manifest.scope).toBe('client');
    expect(manifest.shardCount).toBe(6);
    expect(new Set(Object.values(CLIENT_HEAVY_SHARD_OWNERS)).size).toBe(6);
    expect(Object.keys(CLIENT_HEAVY_SHARD_OWNERS)).toEqual(expect.arrayContaining(['client/src/pages/VoiceCall.browser.test.js']));
  });

  it('is deterministic for a given timing input regardless of input order', () => {
    const existing = new Set(fixtureFiles);
    const a = buildManifestFromTimings({
      timings: fixtureTimings,
      allFiles: fixtureFiles,
      repoRoot: '/repo',
      fileExists: (file) => existing.has(file),
    });
    const b = buildManifestFromTimings({
      timings: [...fixtureTimings].reverse(),
      allFiles: [...fixtureFiles].reverse(),
      repoRoot: '/repo',
      fileExists: (file) => existing.has(file),
    });
    expect(a.json).toBe(b.json);
  });

  it('is position-invariant when source text in the input files shifts', () => {
    // The manifest is keyed by repo-relative file path only, never line numbers.
    // Shifting source text in the generator's own inputs must yield byte-identical JSON.
    const existing = new Set(fixtureFiles);
    const baseline = buildManifestFromTimings({
      timings: fixtureTimings,
      allFiles: fixtureFiles,
      repoRoot: '/repo',
      fileExists: (file) => existing.has(file),
    }).json;
    const shiftedTimings = fixtureTimings.map((entry) => ({
      ...entry,
      sourcePreview: shiftSourceText(`// ${entry.file}\nexport {};\n`),
    }));
    const shifted = buildManifestFromTimings({
      timings: shiftedTimings,
      allFiles: fixtureFiles,
      repoRoot: '/repo',
      fileExists: (file) => existing.has(file),
    }).json;
    expect(shifted, POSITION_INVARIANCE_FAILURE).toBe(baseline);
  });

  it('drops missing entries at load time with a single console.log line', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'portos-shard-owners-'));
    try {
      const manifestPath = join(scratch, 'serverShardOwners.generated.json');
      writeFileSync(manifestPath, JSON.stringify({
        version: 1,
        shardCount: 4,
        owners: {
          'server/lib/present.test.js': 1,
          'server/lib/goneA.test.js': 2,
          'server/lib/goneB.test.js': 3,
        },
      }));
      const logs = [];
      const owners = loadServerHeavyShardOwners({
        manifestPath,
        fileExists: (rel) => rel === 'server/lib/present.test.js',
        log: (line) => logs.push(line),
      });
      expect(owners).toEqual({ 'server/lib/present.test.js': 1 });
      expect(logs).toHaveLength(1);
      expect(logs[0]).toContain('dropped 2 missing file(s)');
      expect(logs[0]).toContain('server/lib/goneA.test.js');
      expect(logs[0]).toContain('server/lib/goneB.test.js');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('parses Vitest log timings including gh caret-escaped ANSI codes', () => {
    const sample = [
      'Server tests (1/4)\tUNKNOWN STEP\t2026-12-19T05:18:04Z  ^[[32m✓^[[39m ^[[30m^[[46m parallel ^[[49m^[[39m services/repoRepairCompletion.test.js ^[[2m(^[[22m^[[2m42 tests^[[22m^[[2m)^[[22m^[[33m 10228^[[2mms^[[22m^[[39m',
      'Server tests (3/4)\tUNKNOWN STEP\t2026-12-19T05:18:05Z  \x1b[32m✓\x1b[39m \x1b[30m\x1b[46m capture \x1b[49m\x1b[39m ../scripts/ci-test-plan.test.js (12 tests) 14.5s',
    ].join('\n');
    expect(parseVitestLogTimings(sample, 'server')).toEqual([
      { file: 'scripts/ci-test-plan.test.js', ms: 14500 },
      { file: 'server/services/repoRepairCompletion.test.js', ms: 10228 },
    ]);
  });

  it('parses .test.jsx/.tsx log lines and maps them to client paths', () => {
    const sample = [
      ' ✓ src/pages/Film.test.jsx (4 tests) 30780ms',
      ' ✓ src/hooks/useX.test.tsx (1 test) 2.5s',
      ' ✓ src/SceneCard.browser.test.js (2 tests) 65420ms',
    ].join('\n');
    expect(parseVitestLogTimings(sample, 'client')).toEqual([
      { file: 'client/src/SceneCard.browser.test.js', ms: 65420 },
      { file: 'client/src/hooks/useX.test.tsx', ms: 2500 },
      { file: 'client/src/pages/Film.test.jsx', ms: 30780 },
    ]);
  });

  it('aggregates partial (memoized) runs into one timing map using p75', () => {
    const runs = [
      [{ file: 'client/a.test.jsx', ms: 100 }],
      [{ file: 'client/a.test.jsx', ms: 200 }, { file: 'client/b.test.jsx', ms: 50 }],
      [{ file: 'client/a.test.jsx', ms: 300 }],
      [{ file: 'client/a.test.jsx', ms: 400 }],
    ];
    expect(aggregateTimingRuns(runs)).toEqual([
      { file: 'client/a.test.jsx', ms: 300 },
      { file: 'client/b.test.jsx', ms: 50 },
    ]);
  });

  it('prefers the named run for the files it measured and keeps the window for the rest', () => {
    const window = [{ file: 'server/slow.test.js', ms: 12 }, { file: 'server/memoized.test.js', ms: 800 }];
    const latest = [{ file: 'server/slow.test.js', ms: 90000 }, { file: 'server/added.test.js', ms: 5 }];
    expect(overlayTimings(window, latest)).toEqual([
      { file: 'server/added.test.js', ms: 5 },
      { file: 'server/memoized.test.js', ms: 800 },
      { file: 'server/slow.test.js', ms: 90000 },
    ]);
  });

  it('commits a valid generated manifest whose CTC suites share one shard and wires ci.yml timing uploads', () => {
    const manifest = JSON.parse(readFileSync(join(REPO_ROOT, MANIFEST_RELATIVE_PATH), 'utf8'));
    expect(manifest.version).toBe(1);
    expect(manifest.shardCount).toBe(4);
    // The generator writes each group's files sorted, whatever order the definition lists them in.
    expect(manifest.constraints.coLocatedGroups).toEqual(
      DEFAULT_CO_LOCATED_GROUPS.map((group) => ({ ...group, files: [...group.files].sort() })),
    );
    const venvOwners = DEFAULT_CO_LOCATED_GROUPS[0].files.map((file) => SERVER_HEAVY_SHARD_OWNERS[file]);
    expect(venvOwners[0]).toBeDefined();
    expect(new Set(venvOwners).size).toBe(1);

    const jobs = readCiJobs();
    expect(jobs.server).toContain('PORTOS_CI_TIMINGS_FILE:');
    expect(jobs.server).toContain('name: Upload server test timings');
    expect(jobs.server).toContain('name: server-test-timings-${{ matrix.shard }}of${{ strategy.job-total }}');
    expect(jobs.client).toContain('PORTOS_CI_TIMINGS_FILE:');
    expect(jobs.client).toContain('name: Upload client test timings');
    expect(jobs.client).toContain('name: client-test-timings-${{ matrix.shard }}of${{ strategy.job-total }}');
  });
});
