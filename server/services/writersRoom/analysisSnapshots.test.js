import { afterAll, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const dataRoot = createTempDataRoot('writers-room-search-');
vi.mock('../../lib/fileUtils.js', async (importActual) => makePathsProxy(await importActual(), { dataRoot }));
const { listAnalysisIds, loadWorkSearchLogline, saveAnalysis } = await import('./analysisSnapshots.js');

afterAll(() => rmSync(dataRoot, { recursive: true, force: true }));

it('reads only completed evaluation loglines and refreshes the projection after a write', async () => {
  const workId = 'wr-work-1';
  expect(await loadWorkSearchLogline(workId)).toBeNull();

  await saveAnalysis(workId, { id: 'evaluate', status: 'succeeded', result: { logline: 'Example logline' } });
  expect(await loadWorkSearchLogline(workId)).toBe('Example logline');
  expect(await loadWorkSearchLogline(workId)).toBe('Example logline');

  await saveAnalysis(workId, { id: 'evaluate', status: 'running' });
  expect(await loadWorkSearchLogline(workId)).toBeNull();
  await saveAnalysis(workId, { id: 'evaluate', status: 'succeeded', result: { logline: 'Updated logline' } });
  expect(await loadWorkSearchLogline(workId)).toBe('Updated logline');
});

it('lists missing analyses without creating a directory and rethrows other I/O errors', async () => {
  const workId = 'wr-work-2';
  const workDir = join(dataRoot, 'writers-room', 'works', workId);
  const dir = join(workDir, 'analysis');
  mkdirSync(workDir, { recursive: true });
  expect(await listAnalysisIds(workId)).toEqual([]);
  expect(existsSync(dir)).toBe(false);
  writeFileSync(dir, 'not a directory');
  await expect(listAnalysisIds(workId)).rejects.toMatchObject({ code: 'ENOTDIR' });
});
