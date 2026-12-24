import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { mkdir } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const TEST_DATA_ROOT = mkdtempSync(join(tmpdir(), 'universe-in-flight-'));

vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: TEST_DATA_ROOT }));

const { getUniverseEntriesInFlight, recordUniverseEntriesInFlight } = await import('./universeInFlight.js');

const HOUR_MS = 60 * 60 * 1000;
const cosDir = join(TEST_DATA_ROOT, 'cos');
// The name an install already has on disk; changing it forgets running renders.
const file = join(cosDir, 'quota-burn-inflight.json');

beforeEach(async () => {
  rmSync(cosDir, { recursive: true, force: true });
  await mkdir(cosDir, { recursive: true });
});

afterAll(() => rmSync(TEST_DATA_ROOT, { recursive: true, force: true }));

it('starts empty, then keeps a recorded entry in flight for six hours', async () => {
  expect(await getUniverseEntriesInFlight()).toEqual(new Set());
  await recordUniverseEntriesInFlight(['u1:character:c1'], { now: 1000 });
  expect(await getUniverseEntriesInFlight({ now: 1000 + 5 * HOUR_MS })).toEqual(new Set(['u1:character:c1']));
  expect(await getUniverseEntriesInFlight({ now: 1000 + 6 * HOUR_MS })).toEqual(new Set());
});

it('reads entries an earlier version recorded and drops only the expired ones on write', async () => {
  writeFileSync(file, JSON.stringify({ old: 0, running: 5 * HOUR_MS }));
  await recordUniverseEntriesInFlight(['next'], { now: 7 * HOUR_MS });
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ running: 5 * HOUR_MS, next: 7 * HOUR_MS });
});

it('refuses to overwrite a file it could not read', async () => {
  writeFileSync(file, '{"truncated":');
  await expect(recordUniverseEntriesInFlight(['u1:character:c1'])).rejects.toMatchObject({ code: 'UNREADABLE_STORE', status: 500 });
  await expect(getUniverseEntriesInFlight()).rejects.toMatchObject({ code: 'UNREADABLE_STORE' });
  expect(readFileSync(file, 'utf8')).toBe('{"truncated":');
});
