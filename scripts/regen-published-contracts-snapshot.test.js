import { mkdtemp, readFile, rm, stat, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { PUBLISHED_CONTRACTS_SNAPSHOT_PATH, runCli } from './regen-published-contracts-snapshot.js';

it('writes the published JSON Schema and leaves an up-to-date file untouched', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'portos-published-contracts-'));
  const snapshotPath = join(dir, 'snapshot.json');
  try {
    expect(await runCli({ snapshotPath })).toBe(0);
    expect(await readFile(snapshotPath, 'utf8')).toBe(await readFile(PUBLISHED_CONTRACTS_SNAPSHOT_PATH, 'utf8'));

    const date = new Date('2026-01-01T00:00:00Z');
    await utimes(snapshotPath, date, date);
    expect(await runCli({ snapshotPath })).toBe(0);
    expect((await stat(snapshotPath)).mtimeMs).toBe(date.getTime());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
