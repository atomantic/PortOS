import { expect, it } from 'vitest';
import { listRepositoryFiles } from './testMemoRunner.js';
import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import { WORKSPACE_BASE_INPUTS, WORKSPACE_SETUP_ENTRIES, createDiskFs, createTestMemoAnalyzer } from './testMemo.js';

// The suite below exists only here, laid over the real files, and imports the installer alone. One of the
// app's own suites reaches thousands of modules, so a verdict on it would change with any of those.
it('counts the runtime files that the bridge SDK installer reads', () => {
  const repoRoot = nodePath.join(import.meta.dirname, '../..');
  const disk = createDiskFs(repoRoot, nodeFs, nodePath);
  const suite = 'server/services/messageBridges/memoProbe.test.js';
  const source = Buffer.from("import { it } from 'vitest';\nimport './bridgeSdk.js';\nit('imports it', () => {});\n");
  const analyzer = createTestMemoAnalyzer({
    fs: { ...disk, read: (rel) => (rel === suite ? source : disk.read(rel)), kind: (rel) => (rel === suite ? 'file' : disk.kind(rel)) },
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
  const baseClosure = analyzer.workspaceBase(WORKSPACE_BASE_INPUTS.server, WORKSPACE_SETUP_ENTRIES.server);
  const { inputs } = analyzer.analyzeTest(suite, { baseClosure, recorded: null });
  for (const runtime of ['telegram', 'whatsapp']) {
    expect(inputs).toContain(`server/runtimes/${runtime}/package-lock.json`);
    expect(inputs).toContain(`server/runtimes/${runtime}/sdk.mjs.template`);
  }
});
