import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { _importReplayFile } from './dbAdmin.js';

// The psql client must come from the shared resolver so PORTOS_PSQL is honored,
// not from a PATH prefix computed at module load.
describe.skipIf(process.platform === 'win32')('dbAdmin psql resolution', () => {
  let dir;
  afterEach(() => {
    delete process.env.PORTOS_PSQL;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('spawns the PORTOS_PSQL binary for a replayed import', async () => {
    dir = mkdtempSync(join(tmpdir(), 'portos-psql-'));
    const marker = join(dir, 'args.txt');
    const fake = join(dir, 'fake-psql');
    writeFileSync(fake, `#!/bin/sh\necho "$@" > "${marker}"\ncat > /dev/null\n`);
    chmodSync(fake, 0o755);
    const dump = join(dir, 'dump.sql');
    writeFileSync(dump, 'SELECT 1;\n');
    process.env.PORTOS_PSQL = fake;

    await _importReplayFile(dump, 5999, { ...process.env });

    expect(readFileSync(marker, 'utf8')).toContain('-p 5999');
  });
});
