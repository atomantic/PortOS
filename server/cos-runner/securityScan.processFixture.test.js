import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { disposeFixture, startSupervisorFixture, waitForLaunchMarker } from './securityScan.processFixture.js';
import { cleanupSecurityScanGroup } from './securityScanRecovery.js';

let root;
const owners = [];
// SKIP: mkdtemp cleanup — disposeFixture() removes the directory and reports any failure
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'scanner-process-test-')); });
afterEach(async () => { await disposeFixture({ owners, root, cleanup: async () => true }); });
const exists = path => stat(path).then(() => true, () => false);

it.skipIf(process.platform === 'win32')('names the exit code and stderr of a child that dies before launching, and still cleans up', async () => {
  const dying = join(root, 'dying.cjs');
  await writeFile(dying, "process.stderr.write('synthetic startup boom'); process.exit(3);");
  const fixture = startSupervisorFixture({ supervisor: dying, root, marker: randomUUID() });
  owners.push(fixture.owner);
  await expect(waitForLaunchMarker(fixture, join(root, 'launched'))).rejects.toThrow(/before launching.*code=3.*synthetic startup boom/s);
  await fixture.exit;
  await disposeFixture({ owners, root, cleanup: cleanupSecurityScanGroup });
  expect(await exists(root)).toBe(false);
});

it('reports a process-table failure, never signals, and still removes the fixture directory', async () => {
  const marker = randomUUID();
  const owner = { pid: 4242, startedAt: Date.now(), marker, outputDir: root };
  let signalled = false;
  const cleanup = o => cleanupSecurityScanGroup(o, { processes: async () => { throw new Error('ps: synthetic table failure'); }, signal: () => { signalled = true; } });
  await expect(disposeFixture({ owners: [owner], root, cleanup })).rejects.toThrow(/cleanup failed: ps: synthetic table failure/);
  expect(signalled).toBe(false);
  expect(await exists(root)).toBe(false);
  // SKIP: mkdtemp cleanup — disposeFixture() removes the directory and reports any failure
  root = await mkdtemp(join(tmpdir(), 'scanner-process-test-'));
});

it('does not mark an unconfirmed cleanup as verified', async () => {
  const owner = { pid: 4242, startedAt: Date.now(), marker: randomUUID(), outputDir: root };
  await expect(disposeFixture({ owners: [owner], root, cleanup: async () => false })).rejects.toThrow(/cleanup was not confirmed/);
  expect(await exists(root)).toBe(false);
  // SKIP: mkdtemp cleanup — disposeFixture() removes the directory and reports any failure
  root = await mkdtemp(join(tmpdir(), 'scanner-process-test-'));
});
