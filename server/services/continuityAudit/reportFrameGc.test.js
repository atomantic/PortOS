import { randomUUID } from 'node:crypto';
import { mkdir, readdir, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { holdsBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { DAY } from '../../lib/fileUtils.js';
import { cleanupTempDataRoots } from '../../lib/mockPathsDataRoot.js';
import { queue, recoveryState, resetQueueStateForTests, setRunningJob } from '../mediaJobQueue/state.js';
import { sweepContinuityReportFrames } from './reportFrameGc.js';
import { reportFrameDirectory } from './reportFrames.js';

const { listContinuityReportFrames } = vi.hoisted(() => ({ listContinuityReportFrames: vi.fn() }));
vi.mock('./reports.js', () => ({ listContinuityReportFrames }));
vi.mock('../mediaJobQueue/persistence.js', () => ({ isPersistBlocked: () => false }));
vi.mock('../../lib/paths.js', async importOriginal => {
  const { lazyTempDataRoot, makePathsProxy } = await import('../../lib/mockPathsDataRoot.js');
  return makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('continuity-frame-gc-') });
});

const now = Date.now();
const sweep = () => sweepContinuityReportFrames({ now });
const auditJob = id => ({ id, kind: 'continuity-audit' });

async function writeSample(name, age = 2 * DAY) {
  const dir = reportFrameDirectory();
  await mkdir(dir, { recursive: true });
  const path = join(dir, name);
  await writeFile(path, 'fixture');
  await utimes(path, new Date(now), new Date(now - age));
  return name;
}

beforeEach(() => {
  recoveryState.inventoryReady = true;
  listContinuityReportFrames.mockReset().mockImplementation(async () => {
    expect(holdsBackupAssetPublication()).toBe(true);
    return new Set();
  });
});

afterEach(() => {
  resetQueueStateForTests();
  recoveryState.inventoryReady = false;
  cleanupTempDataRoots();
});

it('expires orphan samples and leaves live jobs, report frames, recent files and unknown entries alone', async () => {
  const orphan = randomUUID();
  const report = randomUUID();
  const running = randomUUID();
  const queued = randomUUID();
  const previous = `${randomUUID()}-f5.jpg`;
  const retained = await Promise.all([
    writeSample(`${report}-f1.jpg`),
    writeSample(`${running}-previous-f2.jpg`),
    writeSample(`${queued}-f3.jpg`),
    writeSample(previous),
    writeSample(`${randomUUID()}-f1.jpg`, DAY / 2),
    writeSample(`${orphan}-previous-f3.jpg`),
    writeSample('notes.jpg'),
  ]);
  const link = `${orphan}-f2.jpg`;
  await symlink(join(reportFrameDirectory(), 'notes.jpg'), join(reportFrameDirectory(), link), 'file');
  await Promise.all([
    writeSample(`${orphan}-f1.jpg`),
    writeSample(`${orphan}-previous-f1.jpg`),
    writeSample(`${report}-previous-f1.jpg`),
  ]);
  listContinuityReportFrames.mockResolvedValueOnce(new Set([`${report}-f1.jpg`]));
  setRunningJob(auditJob(running));
  queue.push({ ...auditJob(queued), params: { continuityAudit: { previousFrame: { filename: previous } } } });

  expect(await sweep()).toBe(3);
  expect(await readdir(reportFrameDirectory())).toEqual(expect.arrayContaining([...retained, link]));
  expect(await readdir(reportFrameDirectory())).toHaveLength(retained.length + 1);
  listContinuityReportFrames.mockResolvedValueOnce(new Set([`${report}-f1.jpg`]));
  expect(await sweep()).toBe(0);
});

it('protects audits settling or entering the queue during the report lookup', async () => {
  const settling = randomUUID();
  const arriving = randomUUID();
  const samples = await Promise.all([writeSample(`${settling}-f1.jpg`), writeSample(`${arriving}-f1.jpg`)]);
  setRunningJob(auditJob(settling));
  listContinuityReportFrames.mockImplementationOnce(async () => {
    setRunningJob(null);
    queue.push(auditJob(arriving));
    return new Set();
  });

  expect(await sweep()).toBe(0);
  expect((await readdir(reportFrameDirectory())).sort()).toEqual(samples.sort());
});

it('skips absent directories and unready queues, and preserves files if reports cannot be read', async () => {
  expect(await sweep()).toBe(0);
  const sample = await writeSample(`${randomUUID()}-f1.jpg`);
  recoveryState.inventoryReady = false;
  expect(await sweep()).toBe(0);
  expect(listContinuityReportFrames).not.toHaveBeenCalled();

  recoveryState.inventoryReady = true;
  listContinuityReportFrames.mockRejectedValueOnce(new Error('reports unavailable'));
  await expect(sweep()).rejects.toThrow('reports unavailable');
  expect(await readdir(reportFrameDirectory())).toEqual([sample]);
});
