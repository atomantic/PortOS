import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const TEST_DATA_ROOT = mkdtempSync(join(tmpdir(), 'universe-in-flight-'));

vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: TEST_DATA_ROOT }));

const { claimUniverseEntries, releaseUniverseEntries } = await import('./universeInFlight.js');

const HOUR_MS = 60 * 60 * 1000;
const cosDir = join(TEST_DATA_ROOT, 'cos');
// The name an install already has on disk; changing it forgets running renders.
const file = join(cosDir, 'quota-burn-inflight.json');

beforeEach(async () => {
  rmSync(cosDir, { recursive: true, force: true });
  await mkdir(cosDir, { recursive: true });
});

afterAll(() => rmSync(TEST_DATA_ROOT, { recursive: true, force: true }));

const claim = (keys, now) => claimUniverseEntries(() => ({ keys }), { now });
const inFlightAt = async (now) => {
  let seen;
  await claimUniverseEntries((inFlight) => { seen = inFlight; return { keys: [] }; }, { now });
  return seen;
};

it('starts empty, then keeps a claimed entry in flight for six hours', async () => {
  expect(await inFlightAt(1000)).toEqual(new Set());
  await claim(['u1:character:c1'], 1000);
  expect(await inFlightAt(1000 + 5 * HOUR_MS)).toEqual(new Set(['u1:character:c1']));
  expect(await inFlightAt(1000 + 6 * HOUR_MS)).toEqual(new Set());
});

it('releases only the named entries', async () => {
  await claim(['a', 'b'], 1000);
  await releaseUniverseEntries(['a'], { now: 1000 });
  expect(await inFlightAt(1000)).toEqual(new Set(['b']));
});

it('reads entries an earlier version recorded and drops only the expired ones on write', async () => {
  writeFileSync(file, JSON.stringify({ old: 0, running: 5 * HOUR_MS }));
  await claim(['next'], 7 * HOUR_MS);
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ running: 5 * HOUR_MS, next: 7 * HOUR_MS });
});

it('picks nothing and keeps the file when it could not be read', async () => {
  writeFileSync(file, '{"truncated":');
  const pick = vi.fn();
  await expect(claimUniverseEntries(pick)).rejects.toMatchObject({ code: 'UNREADABLE_STORE', status: 500 });
  expect(pick).not.toHaveBeenCalled();
  expect(readFileSync(file, 'utf8')).toBe('{"truncated":');
});
