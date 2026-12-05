import { afterAll, describe, expect, vi } from 'vitest';
import { checkHealth, close, query } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import {
  cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy, mockNoPeers, mockNoPeerSync,
} from '../../lib/mockPathsDataRoot.js';
import { testSeasonConcurrency } from './seasonsConcurrency.testFixtures.js';

vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('seasons-concurrency-db-') }));
vi.mock('../instances.js', () => mockNoPeers());
vi.mock('../sharing/peerSync.js', () => mockNoPeerSync());

// Select the real pipeline PostgreSQL adapters while retaining the test-runner DB write guards.
vi.mock('../../lib/pgFileFacade.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createPgFileFacade: (options) => actual.createPgFileFacade({ ...options, isFile: () => false }),
  };
});

const health = await checkHealth();
const runDb = requireDbOrSkip('pipeline seasons concurrency', health.connected, health.error);
const seriesIds = [];

afterAll(async () => {
  try {
    if (seriesIds.length) {
      await query('DELETE FROM pipeline_issues WHERE series_id = ANY($1)', [seriesIds]);
      const { rowCount } = await query('DELETE FROM pipeline_series WHERE id = ANY($1)', [seriesIds]);
      expect(rowCount).toBe(seriesIds.length);
    }
  } finally {
    await close();
    cleanupTempDataRoots();
  }
});

describe.skipIf(!runDb)('pipeline season concurrency with PostgreSQL storage', () => testSeasonConcurrency(seriesIds));
