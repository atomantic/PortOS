import { afterAll, expect, it, vi } from 'vitest';
import { rmSync } from 'node:fs';
import { createTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const dataRoot = createTempDataRoot('writers-room-search-');
vi.mock('../../lib/fileUtils.js', async (importActual) => makePathsProxy(await importActual(), { dataRoot }));
const { loadWorkSearchLogline, saveAnalysis } = await import('./analysisSnapshots.js');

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
