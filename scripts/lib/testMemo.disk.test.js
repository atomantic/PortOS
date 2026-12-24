import { expect, it } from 'vitest';
import { listRepositoryFiles } from './testMemoRunner.js';
import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import { WORKSPACE_BASE_INPUTS, WORKSPACE_SETUP_ENTRIES, createDiskFs, createTestMemoAnalyzer } from './testMemo.js';
import { computeTestMemoKeys } from './testMemo/analyzer.js';

const repoRoot = nodePath.join(import.meta.dirname, '../..');
const disk = createDiskFs(repoRoot, nodeFs, nodePath);

// The suite below exists only here, laid over the real files, and imports the installer alone. One of the
// app's own suites reaches thousands of modules, so a verdict on it would change with any of those.
it('counts the runtime files that the bridge SDK installer reads', () => {
  const suite = 'server/services/messageBridges/memoProbe.test.js';
  const source = Buffer.from("import { it } from 'vitest';\nimport './bridgeSdk.js';\nit('imports it', () => {});\n");
  const { floor } = computeTestMemoKeys([suite], {
    fs: { ...disk, read: (rel) => (rel === suite ? source : disk.read(rel)), kind: (rel) => (rel === suite ? 'file' : disk.kind(rel)) },
    workspace: 'server',
    env: process.env,
    listFiles: () => listRepositoryFiles(repoRoot),
    readCoverage: true,
  }).get(suite);
  expect(floor.reasons).toEqual([]);
  for (const runtime of ['telegram', 'whatsapp']) {
    expect(floor.files).toContain(`server/runtimes/${runtime}/package-lock.json`);
    expect(floor.files).toContain(`server/runtimes/${runtime}/sdk.mjs.template`);
  }
});

// Every release rewrites the notes: as an input that all client tests share, they made each release run all of them again.
it('leaves the release notes out of the inputs that every client test shares', () => {
  const { files } = createTestMemoAnalyzer({ fs: disk, workspaceRel: 'client' })
    .workspaceBase(WORKSPACE_BASE_INPUTS.client, WORKSPACE_SETUP_ENTRIES.client);
  expect(files).toContain('client/vite.fsAllow.js');
  expect([...files].filter((rel) => rel.startsWith('.changelog/'))).toEqual([]);
});
