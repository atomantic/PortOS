import { afterAll, describe, vi } from 'vitest';
import {
  cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy, mockNoPeers, mockNoPeerSync,
} from '../../lib/mockPathsDataRoot.js';
import { testSeasonConcurrency } from './seasonsConcurrency.testFixtures.js';

vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('seasons-concurrency-') }));
vi.mock('../instances.js', () => mockNoPeers());
vi.mock('../sharing/peerSync.js', () => mockNoPeerSync());

afterAll(cleanupTempDataRoots);

describe('pipeline season concurrency with file storage', () => testSeasonConcurrency());
