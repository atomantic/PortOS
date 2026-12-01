import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { PINNED_DB_IMAGE } from '../../../scripts/lib/dbImage.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';
import { spawnSync } from '../../lib/childProcess.js';
import { SNAPSHOT_PG_DUMP_FLAGS } from '../backupDatabaseDump.js';
import { resolveDockerEngine } from '../dockerEngine.js';
import { startRestoreRehearsal } from './rehearsal.js';

vi.mock('../../lib/paths.js', async original => makePathsProxy(await original(), {
  dataRoot: () => join(lazyTempDataRoot('restore-rehearsal-cases-'), 'live'),
}));

const SQL_VALUE = 'synthetic rehearsal memory';
const SOURCE = `
set -eu
initdb -U fixture_admin --auth=trust --no-locale --encoding=UTF8 >&2
pg_ctl -D "$PGDATA" -l /tmp/postgres.log -o "-c listen_addresses= -c unix_socket_directories=/tmp" -w start >&2
psql -Xw -v ON_ERROR_STOP=1 -h /tmp -U fixture_admin -d postgres >&2
pg_dump -h /tmp -U fixture_admin -d postgres "$@"
`;

const SEED = `
INSERT INTO public.memories (id, type, content, embedding) VALUES
  ('00000000-0000-4000-8000-000000000001', 'fact', '${SQL_VALUE}', array_fill(0.5::real, ARRAY[768])::vector),
  ('00000000-0000-4000-8000-000000000002', 'fact', 'synthetic linked memory', NULL);
INSERT INTO public.memory_links (source_id, target_id)
VALUES ('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002');
INSERT INTO public.restore_receipts (operation_id, dump_sha256) VALUES (gen_random_uuid(), 'synthetic receipt');
INSERT INTO public.media_assets (media_key, kind, ref) VALUES ('fixture', 'image', 'example.txt');
`;

describe.skipIf(process.env.PORTOS_REQUIRE_DB !== '1')('restore rehearsal with the pinned database image', () => {
  it('replays a real snapshot-format pg_dump and verifies file transfer without starting PortOS', async () => {
    const { cli, ready } = await resolveDockerEngine({ allowWindowsLinuxContainers: true });
    expect(ready).toBe(true);
    const baseSchema = await readFile(new URL('../../scripts/init-db.sql', import.meta.url), 'utf8');
    const { status, error, stderr, stdout: dump } = spawnSync(cli.bin, [...cli.globalArgs, 'run', '--rm', '-i', '--pull=never',
      '--network=none', '--read-only', '--user=999:999', '--cap-drop=ALL', '--security-opt=no-new-privileges',
      '--tmpfs', '/tmp:rw,noexec,nosuid,nodev,size=64m,mode=1777',
      '--tmpfs', '/var/lib/postgresql/data:rw,noexec,nosuid,nodev,size=128m,uid=999,gid=999,mode=0700',
      '--entrypoint', '/bin/sh', PINNED_DB_IMAGE, '-c', SOURCE, 'sh', ...SNAPSHOT_PG_DUMP_FLAGS,
    ], { env: cli.env, timeout: 30_000, encoding: 'utf8', input: `${baseSchema}\n${SEED}` });
    expect(error).toBeUndefined();
    expect(status, stderr?.slice(-1000)).toBe(0);
    const root = lazyTempDataRoot('restore-rehearsal-cases-');
    const liveData = join(root, 'live');
    await mkdir(liveData);
    const marker = join(liveData, 'live-marker.json');
    await writeFile(marker, 'fixture live installation');
    const snapshot = join(root, 'snapshots', 'fixture');
    await mkdir(join(snapshot, 'data'), { recursive: true });
    await writeFile(join(snapshot, 'data', 'example.txt'), 'fixture');
    await writeFile(join(snapshot, 'portos-db.sql'), dump);
    await writeFile(join(snapshot, 'manifest.json'), JSON.stringify({
      generatedAt: '2026-01-01T00:00:00Z', fileCount: 2,
      files: { '../portos-db.sql': hash(dump), 'example.txt': hash('fixture') },
      exclusions: { excludedDirs: ['/browser-profile/'], customExcludeCount: 2 },
    }));
    const { completion } = startRestoreRehearsal(root, 'fixture', { source: '@legacy', onProgress: () => {} });
    const report = await completion;
    expect(report).toMatchObject({
      status: 'passed', cleanupStatus: 'cleaned', warnings: [], errors: [],
      checks: { manifest: 'passed', assetSample: 'passed', rsyncDryRun: 'passed', dbReplay: 'passed', schemaSmoke: 'passed' },
      sampledCount: 1, totalManifestFiles: 1, rowCounts: { memories: 2, memory_links: 1 },
      excludedDirs: ['/browser-profile/'], customExcludeCount: 2,
    });
    expect(JSON.stringify(report)).not.toContain(SQL_VALUE);

    const canceled = startRestoreRehearsal(root, 'fixture', {
      source: '@legacy',
      onProgress: ({ stage }) => { if (stage === 'schemaSmoke') canceled.cancel(); },
    });
    await expect(canceled.completion).resolves.toMatchObject({ status: 'canceled', cleanupStatus: 'cleaned' });
    expect(await readFile(marker, 'utf8')).toBe('fixture live installation');
    const owner = createHash('sha256').update(root).digest('hex').slice(0, 24);
    const remaining = await cli.capture(['ps', '-aq', '--filter', `label=org.portos.restore-rehearsal=${owner}`]);
    expect(remaining.success).toBe(true);
    expect(remaining.stdout.trim()).toBe('');
  }, 60_000);
});

afterAll(cleanupTempDataRoots);

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
