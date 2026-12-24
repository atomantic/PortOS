/** Backup service suite: restoreSnapshot snapshotId validation, rsync filter flags and the backup cut. Shared mocks and helpers live in backup.test.fixture.js (#16215). */
import { machineHost, fakeProc, flush } from './backup.test.fixture.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { spawn } from '../lib/childProcess.js';
import { resolve } from 'node:path';
import { PATHS } from '../lib/fileUtils.js';
import { acquireBackupSnapshotCut } from '../lib/backupSnapshotBoundary.js';
import { restoreSnapshot } from './backup/restore.js';
import { RESTORE_PRESERVED_RSYNC_EXCLUDES } from './backup/excludes.js';

const machineLocalCredentialRestoreExcludes = [
  '--exclude=/[cC][aA][lL][eE][nN][dD][aA][rR]/[gG][oO][oO][gG][lL][eE]-[aA][uU][tT][hH]',
  '--exclude=/[sS][pP][oO][tT][iI][fF][yY]/[cC][rR][eE][dD][eE][nN][tT][iI][aA][lL][sS].[jJ][sS][oO][nN]',
  '--exclude=/[sS][pP][oO][tT][iI][fF][yY]/[tT][oO][kK][eE][nN][sS].[jJ][sS][oO][nN]',
  '--exclude=/[sS][pP][oO][tT][iI][fF][yY]/[cC][aA][cC][hH][eE]',
  '--exclude=/[oO][pP][eE][nN][cC][lL][aA][wW]',
  '--exclude=/[sS][eE][tT][tT][iI][nN][gG][sS]/[rR][uU][nN][wW][aA][yY]-[cC][rR][eE][aA][tT][iI][vV][eE].[oO][aA][uU][tT][hH].[eE][nN][cC]',
  '--exclude=/[sS][eE][tT][tT][iI][nN][gG][sS]/[sS][uU][nN][oO]-[mM][cC][pP].[oO][aA][uU][tT][hH].[eE][nN][cC]',
  '--exclude=/[jJ][iI][rR][aA].[jJ][sS][oO][nN]',
  '--exclude=/[dD][aA][tT][aA][dD][oO][gG].[jJ][sS][oO][nN]',
  '--exclude=/[aA][uU][tT][hH]-[sS][eE][sS][sS][iI][oO][nN][sS].[jJ][sS][oO][nN]',
  '--exclude=/[aA][gG][eE][nN][tT][sS]/[aA][cC][cC][oO][uU][nN][tT][sS].[jJ][sS][oO][nN]',
];

// snapshotId validation + rsync filter construction. restoreSnapshot writes over
// the user's data/ directory, so each of these is a data-loss-adjacent contract,
// not a style nit (issue #3917).
describe('restoreSnapshot snapshotId, filter flags and backup cut', () => {
  beforeEach(() => {
    spawn.mockReset();
  });

  // Drive a mocked rsync to a clean exit so restoreSnapshot resolves.
  async function runRestore(...args) {
    const proc = fakeProc();
    spawn.mockReturnValue(proc);
    const pending = restoreSnapshot(...args);
    await flush();
    proc.emit('close', 0);
    return pending;
  }

  describe('snapshotId validation', () => {
    // Ids containing a separator fail the character allow-list outright...
    for (const bad of ['../../etc', '../escape', 'a/b', 'snap 1', 'snap;rm -rf', '']) {
      it(`rejects ${JSON.stringify(bad)} before spawning rsync`, async () => {
        await expect(restoreSnapshot('/dest', bad)).rejects.toThrow(/Invalid snapshotId/);
        expect(spawn).not.toHaveBeenCalled();
      });
    }

    // ...but `..` is made only of allow-listed characters, so it slips past the
    // regex and must be caught by the resolve()/relative() traversal check. This
    // is the bypass probe: delete that second guard and only this case fails.
    it('rejects a bare `..` that passes the character allow-list, via the traversal check', async () => {
      await expect(restoreSnapshot('/dest', '..')).rejects.toThrow(/Path traversal detected/);
      expect(spawn).not.toHaveBeenCalled();
    });

    it('accepts a timestamp-shaped id', async () => {
      await expect(runRestore('/dest', '2026-01-02T03:04:05.678Z')).resolves.toMatchObject({
        snapshotId: '2026-01-02T03:04:05.678Z',
      });
      expect(spawn).toHaveBeenCalledTimes(1);
    });
  });

  describe('restore log lines (#12979)', () => {
    it('logs start and completion for an executed restore, with the snapshot id and changed-file count', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        await runRestore('/dest', '2026-01-02T03:04:05.678Z', { dryRun: false });
        expect(log).toHaveBeenCalledWith('💾 Restore starting: snapshot 2026-01-02T03:04:05.678Z');
        expect(log).toHaveBeenCalledWith('💾 Restore complete: snapshot 2026-01-02T03:04:05.678Z, 0 files changed');
      } finally {
        log.mockRestore();
      }
    });

    it('stays silent for a preview', async () => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        await runRestore('/dest', '2026-01-02T03:04:05.678Z');
        expect(log).not.toHaveBeenCalledWith(expect.stringContaining('Restore starting'));
        expect(log).not.toHaveBeenCalledWith(expect.stringContaining('Restore complete'));
      } finally {
        log.mockRestore();
      }
    });
  });

  describe('subdirFilter rsync flags', () => {
    const expectedExcludes = [
      '--exclude=.DS_Store',
      '--exclude=.localized',
      '--exclude=Thumbs.db',
      '--exclude=desktop.ini',
      '--exclude=._*',
      ...RESTORE_PRESERVED_RSYNC_EXCLUDES,
      '--exclude=/[sS][eE][tT][tT][iI][nN][gG][sS].[jJ][sS][oO][nN]',
      '--exclude=/[mM][aA][nN][aA][gG][eE][dD]-[vV][iI][sS][iI][tT][oO][rR]-[cC][rR][eE][dD][eE][nN][tT][iI][aA][lL][sS].[jJ][sS][oO][nN]',
      '--exclude=/[mM][aA][nN][aA][gG][eE][dD]-[uU][nN][tT][rR][uU][sS][tT][eE][dD]-[cC][rR][eE][dD][eE][nN][tT][iI][aA][lL][sS].[jJ][sS][oO][nN]',
      '--exclude=/[pP][rR][iI][vV][aA][tT][eE]/[aA][pP][iI]-[kK][eE][yY][sS].[jJ][sS][oO][nN]',
      '--exclude=/[pP][rR][oO][vV][iI][dD][eE][rR][sS].[jJ][sS][oO][nN]',
      // Federation identity uses the private credential writer (#19845).
      '--exclude=/[iI][nN][sS][tT][aA][nN][cC][eE][sS].[jJ][sS][oO][nN]',
    ];
    it('reads a legacy flat snapshot when that source is explicitly selected', async () => {
      await runRestore('/dest', 'legacy-snapshot', { source: '@legacy', dryRun: true });

      expect(spawn.mock.calls[0][1]).toEqual(expect.arrayContaining([
        `${resolve('/dest', 'snapshots', 'legacy-snapshot', 'data')}/`,
        PATHS.data,
      ]));
    });

    it('builds the exact include/exclude chain for a valid subdirFilter', async () => {
      await runRestore('/dest', 'snap-1', { dryRun: true, subdirFilter: 'brain' });

      const srcDir = resolve('/dest', 'snapshots', machineHost, 'snap-1', 'data');
      // Only the order within the contiguous exclude block is immaterial.
      // rsync applies the first matching rule, so the protected paths must
      // precede both scope includes and the catch-all must come after them.
      // Itemize legitimately appears twice: runRsync always prepends the long
      // `--itemize-changes`, and restoreSnapshot adds the SHORT `-ii` so rsync
      // also reports files its `--checksum` digest found unchanged (#7299) —
      // without those lines a big unchanged tree is silent long enough to trip
      // the idle watchdog. The short form is load-bearing: macOS's openrsync
      // does not stack a repeated long `--itemize-changes`. Pinned here so a
      // future de-dup is a deliberate change.
      const prefix = ['--archive', '--itemize-changes', '--progress', '-ii', '--checksum'];
      const args = spawn.mock.calls[0][1];
      const scopeStart = prefix.length + expectedExcludes.length;
      expect([
        ...args.slice(0, prefix.length),
        ...args.slice(prefix.length, scopeStart).sort(),
        ...args.slice(scopeStart),
      ]).toEqual([
        ...prefix,
        ...expectedExcludes.toSorted(),
        '--exclude=/[pP][rR][iI][vV][aA][tT][eE]',
        // Leading `/` is load-bearing: rsync matches an unanchored pattern
        // against the end of every path, so `brain/***` would also restore
        // `data/<anything>/brain/**` — outside the scope the preflight verified.
        '--include=/brain',
        '--include=/brain/***',
        '--exclude=*',
        '--dry-run',
        `${srcDir}/`,
        PATHS.data,
      ]);
    });

    it('emits no scope include/exclude flags when no subdirFilter is given', async () => {
      await runRestore('/dest', 'snap-1', { dryRun: true });

      const args = spawn.mock.calls[0][1];
      // The OS-metadata excludes always ride along (they mirror what the
      // integrity inventory skips); nothing else scopes an unfiltered restore.
      expect(args.filter(a => a.startsWith('--include='))).toEqual([]);
      expect(args.filter(a => a.startsWith('--exclude=')).sort()).toEqual(expectedExcludes.toSorted());
    });

    it('passes machine-local OAuth and OpenClaw exclusions to rsync restores', async () => {
      await runRestore('/dest', 'snap-1', { dryRun: true });

      const args = spawn.mock.calls[0][1];
      expect(args).toEqual(expect.arrayContaining(machineLocalCredentialRestoreExcludes));
    });

    it('echoes the subdirFilter back in the result', async () => {
      await expect(runRestore('/dest', 'snap-1', { dryRun: true, subdirFilter: 'brain' }))
        .resolves.toMatchObject({ subdirFilter: 'brain' });
    });

    it.each([
      'spotify/credentials.json.1234.tmp',
      './Spotify/Tokens.JSON.1234.TMP/',
      'jira.json.1234.tmp',
      'DATADOG.JSON.1234.TMP',
      'auth-sessions.json.1234.tmp',
      'peer-execution-catalog.json.1234.tmp',
      'update-detached',
      './Update-Detached/pid',
      'dependency-reconcile-pending.json',
      './DEPENDENCY-RECONCILE-PENDING.JSON/',
    ])('refuses direct scoped restore of machine-local path %s before spawning rsync', async (subdirFilter) => {
      for (const dryRun of [true, false]) {
        await expect(restoreSnapshot('/dest', 'snap-1', { dryRun, subdirFilter }))
          .rejects.toMatchObject({ status: 400, code: 'BACKUP_RESTORE_MACHINE_LOCAL' });
      }
      expect(spawn).not.toHaveBeenCalled();
    });
  });

  it('waits for no other owner of the backup cut, while a preview remains available', async () => {
    const release = await acquireBackupSnapshotCut();
    try {
      await expect(restoreSnapshot('/dest', 'snap-1', { dryRun: false }))
        .rejects.toMatchObject({ code: 'BACKUP_SNAPSHOT_BUSY' });
      expect(spawn).not.toHaveBeenCalled();
      await expect(runRestore('/dest', 'snap-1', { dryRun: true })).resolves.toMatchObject({ dryRun: true });
      // A refused restore must not release the other owner's cut.
      await expect(acquireBackupSnapshotCut()).rejects.toMatchObject({ code: 'BACKUP_SNAPSHOT_BUSY' });
    } finally { release(); }
  });

  it('releases its cut and reports a partial copy after a transfer failure', async () => {
    const proc = fakeProc();
    spawn.mockImplementationOnce(() => {
      setImmediate(() => proc.emit('close', 1));
      return proc;
    });
    await expect(restoreSnapshot('/dest', 'snap-1', { dryRun: false }))
      .rejects.toMatchObject({ partial: true, message: expect.stringContaining('Some files may already have been overwritten') });
    (await acquireBackupSnapshotCut())();
  });
});
