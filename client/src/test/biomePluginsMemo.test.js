// @vitest-environment node
/**
 * Runs in the client workspace where client/node_modules is installed,
 * verifying that client/src/test/biomePlugins.test.js produces a memoizable floor key.
 */
import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createDiskFs } from '../../../scripts/lib/testMemo.js';
import { computeTestMemoKeys } from '../../../scripts/lib/testMemo/analyzer.js';
import { listRepositoryFiles } from '../../../scripts/lib/testMemoRunner.js';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');

it('keeps client/src/test/biomePlugins.test.js memoizable', () => {
  const disk = createDiskFs(REPO_ROOT, nodeFs, nodePath);
  const tracked = listRepositoryFiles(REPO_ROOT);
  const clientSuite = 'client/src/test/biomePlugins.test.js';
  const clientFloor = computeTestMemoKeys([clientSuite], {
    fs: disk,
    workspace: 'client',
    env: {},
    listFiles: () => tracked,
  }).get(clientSuite).floor;
  expect(clientFloor, clientFloor.reason).toMatchObject({
    memoizable: true,
    key: expect.any(String),
    reasons: [],
  });
});
