import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const writes = vi.hoisted(() => vi.fn());
vi.mock('../../lib/fileUtils.js', async original => {
  const actual = await original();
  return makePathsProxy(actual, { dataRoot: () => lazyTempDataRoot('portos-history-import-'), overrides: {
    atomicWrite: async (...args) => { writes(); return actual.atomicWrite(...args); },
  } });
});

const { atomicWrite, PATHS } = await import('../../lib/fileUtils.js');
const { loadHistory } = await import('./history.js');
const { addImportedVideoRows } = await import('./historyImport.js');

const row = { id: 'clip-1', filename: 'clip.mp4', prompt: 'first' };
const conflict = () => new Error('clip conflicts');

describe('addImportedVideoRows', () => {
  beforeEach(async () => {
    await atomicWrite(join(PATHS.data, 'video-history.json'), [row]);
    writes.mockClear();
  });
  afterAll(cleanupTempDataRoots);

  it('adds a row that is not there', async () => {
    const next = { id: 'clip-2', filename: 'other.mp4', prompt: '' };
    await addImportedVideoRows([next], { conflict });
    expect(await loadHistory()).toEqual([row, next]);
  });

  it('leaves the library file unwritten for an equal row', async () => {
    await addImportedVideoRows([{ ...row }], { conflict });
    expect(writes).not.toHaveBeenCalled();
  });

  it('refuses a different row with the same id and adds nothing', async () => {
    await expect(addImportedVideoRows([{ id: 'clip-2', filename: 'other.mp4' }, { ...row, prompt: 'changed' }], { conflict }))
      .rejects.toThrow('clip conflicts');
    expect(await loadHistory()).toEqual([row]);
  });

  it('with oneRowPerFile keeps the row a file already has, and lets a reusing row differ from it', async () => {
    const sameFile = { id: 'clip-2', filename: 'clip.mp4' };
    expect(await addImportedVideoRows([sameFile], { conflict, oneRowPerFile: true })).toEqual([row]);
    await expect(addImportedVideoRows([{ ...row, prompt: 'changed' }], { conflict, oneRowPerFile: true })).rejects.toThrow('clip conflicts');
    expect(await addImportedVideoRows([{ ...row, prompt: 'changed' }], { conflict, oneRowPerFile: true, reusesFile: () => true })).toEqual([row]);
    expect(writes).not.toHaveBeenCalled();
  });
});
