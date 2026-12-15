import { describe, expect, it } from 'vitest';
import { listRepositoryFiles } from './testMemoRunner.js';
import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import { fileURLToPath } from 'node:url';
import { WORKSPACE_BASE_INPUTS, WORKSPACE_SETUP_ENTRIES, createDiskFs, createTestMemoAnalyzer } from './testMemo.js';

describe('blender starter reads stay inside py/starter (#17618)', () => {
  const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
  const analyzerFor = () => createTestMemoAnalyzer({
    fs: createDiskFs(repoRoot, nodeFs, nodePath),
    workspaceRel: 'server',
    env: process.env,
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    toolVersion: () => null,
    caseFilter: [],
    acceptVerdictsFrom: [],
    listFiles: () => listRepositoryFiles(repoRoot),
  });

  it('memoizes suites whose only starter refusal was the unbounded recursive read', () => {
    const analyzer = analyzerFor();
    const baseClosure = analyzer.workspaceBase(WORKSPACE_BASE_INPUTS.server, WORKSPACE_SETUP_ENTRIES.server);
    for (const test of ['server/routes/musicVideoBlender.test.js', 'server/routes/codeAnimationFilms.test.js']) {
      const info = analyzer.analyzeTest(test, { baseClosure, recorded: null });
      expect(info.floor, info.floor.reason).toMatchObject({ memoizable: true });
      expect([...info.inputs].some((rel) => rel.startsWith('server/services/film/py/starter/'))).toBe(true);
      const recorded = analyzer.analyzeTest(test, {
        baseClosure,
        recorded: [test, 'server/services/film/sources.js'],
      }).recorded;
      expect(recorded, recorded.reason).toMatchObject({ memoizable: true });
    }
  }, 120_000);

  it('no longer refuses backup.manifestScope for a starter path that can leave py/starter', () => {
    const started = performance.now();
    const analyzer = analyzerFor();
    const baseClosure = analyzer.workspaceBase(WORKSPACE_BASE_INPUTS.server, WORKSPACE_SETUP_ENTRIES.server);
    if (process.env.PORTOS_FIXTURE_TIMINGS === '1') console.log(`⏱️ Backup memo workspace setup: ${Math.round(performance.now() - started)}ms`);
    const analysisStarted = performance.now();
    const floor = analyzer.analyzeTest('server/services/backup.manifestScope.test.js', { baseClosure, recorded: null }).floor;
    if (process.env.PORTOS_FIXTURE_TIMINGS === '1') console.log(`⏱️ Backup memo floor analysis: ${Math.round(performance.now() - analysisStarted)}ms`);
    expect(floor.reasons.join('\n')).not.toMatch(/py\/starter/);
  }, 60_000);
});
