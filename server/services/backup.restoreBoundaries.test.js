/** Backup service suite: restoreSnapshot snapshotId validation, rsync filter flags and the live-store restore ownership boundaries. Shared mocks and helpers live in backup.test.fixture.js (#16215). */
import { testDataRoot, reconcileMediaAssets, clearRestoredMediaTombstones, snapshotCutSeam, machineHost, fakeProc, flush, scheduleStoreBoundary } from './backup.test.fixture.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync, writeFileSync } from 'fs';
import { spawn } from '../lib/childProcess.js';
import { join, resolve } from 'path';
import { PATHS } from '../lib/fileUtils.js';
import * as fs from 'fs/promises';
import { reloadSettings, withLiveSettingsRestore } from './settings.js';
import { invalidateAllCaches as invalidateBrainCaches } from './brain/brainStorage.js';
import { restoreSnapshot } from './backup/restore.js';
import { withLiveCosRestore } from './cos/cosState.js';
import { RESTORE_PRESERVED_RSYNC_EXCLUDES } from './backup/excludes.js';
import { withLiveMediaModelsRestore } from '../lib/mediaModels.js';
import { withLiveTaskScheduleRestore, updateSchedule } from './taskScheduleStore.js';
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';
import { _healthRestoreDrainingForTests, ingestHealthData, withLiveHealthRestore } from './appleHealthIngest.js';
import { meatspaceEvents } from './meatspace/meatspaceEvents.js';
import { appendMindEvent, readPersistentMindHistory } from './agent/agentRunEventLog.js';
import { buildRunEvent } from '../lib/agent/agentRunEvents.js';
import * as messageDrafts from './messageDrafts.js';
import { mutateVideoHistory } from './videoGen/history.js';
import * as autobiography from './autobiography.js';
import { queueAutobiographyConfigWrite, queueAutobiographyStoriesWrite } from './autobiographyFileQueues.js';
import { recordPersistentMindJournalOperations } from './persistent/persistentMindJournal.js';
import { clearPersistentMindRollups } from './persistent/persistentMindContext.js';
import { reserveMaintainerInference } from './persistent/persistentMindMaintainerInference.js';
import { normalizePersistentMindMaintainer } from '../lib/persistent/persistentMindMaintainer.js';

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

// snapshotId validation + rsync filter construction + settings cache re-sync.
// restoreSnapshot writes over the user's live data/ directory, so each of these
// is a data-loss-adjacent contract, not a style nit (issue #3917).
describe('restoreSnapshot snapshotId, filter flags, and settings re-sync', () => {
  beforeEach(() => {
    spawn.mockReset();
    reloadSettings.mockClear();
    invalidateBrainCaches.mockClear();
    withLiveCosRestore.mockClear();
    withLiveMediaModelsRestore.mockClear();
    withLiveSettingsRestore.mockClear();
    withLiveTaskScheduleRestore.mockReset().mockImplementation(fn => fn());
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

  it.each([['cos', 'data/cos'], [null, 'data']])('marks a file restore scoped to %s on the restored ledger', async (subdirFilter, scope) => {
    const dest = join(testDataRoot(), 'checkpoint-source');
    const snapshotId = subdirFilter ? 'snap-cos' : 'snap-full';
    const src = join(dest, 'snapshots', machineHost, snapshotId, 'data', 'cos');
    const activePath = join(PATHS.cos, 'mind-events.jsonl');
    const { event: previous } = await appendMindEvent({ kind: 'mind.wake' });
    const { mindId, at } = previous;
    const restored = buildRunEvent({ kind: 'mind.wake', mindId, at, sequence: previous.sequence + 10_000_000 });
    await fs.mkdir(src, { recursive: true });
    writeFileSync(join(src, 'mind-events.jsonl'), JSON.stringify(restored) + '\n');

    await runRestore(dest, snapshotId, { dryRun: true, subdirFilter });
    expect(await readPersistentMindHistory()).not.toContainEqual(expect.objectContaining({
      kind: 'mind.checkpoint.restored', data: expect.objectContaining({ snapshotId }),
    }));

    const proc = fakeProc();
    spawn.mockClear().mockReturnValue(proc);
    const pending = restoreSnapshot(dest, snapshotId, { dryRun: false, subdirFilter });
    await flush();
    writeFileSync(activePath, readFileSync(join(src, 'mind-events.jsonl')));
    proc.emit('close', 0);
    await pending;
    const history = await readPersistentMindHistory();
    expect(history).toHaveLength(2);
    expect(history[0]).toEqual(restored);
    expect(history[1]).toMatchObject({
      kind: 'mind.checkpoint.restored',
      at: expect.any(String),
      data: { snapshotId, scope, previousSequence: restored.sequence },
    });
    expect(history[1].sequence).toBeGreaterThan(restored.sequence);
  });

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
        '--dry-run',
        // Leading `/` is load-bearing: rsync matches an unanchored pattern
        // against the end of every path, so `brain/***` would also restore
        // `data/<anything>/brain/**` — outside the scope the preflight verified.
        '--include=/brain',
        '--include=/brain/***',
        '--exclude=*',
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

  describe('schedule restore ownership boundary', () => {
    it.each([
      [undefined, 0], ['cos', 0], ['cos/', 0], ['cos/task-schedule.json', 0],
      ['./cos//task-schedule.json/', 0], ['cos/task-schedule.json', 1]
    ])('drains schedule writes before CoS and preserves restored values for scope %s, exit %s', async (subdirFilter, exitCode) => {
      withLiveTaskScheduleRestore.mockImplementation(scheduleStoreBoundary.restore);
      const stateQueue = createFileWriteQueue();
      const consultedState = vi.fn();
      if (!subdirFilter || subdirFilter.replace(/\/$/, '') === 'cos') {
        withLiveCosRestore.mockImplementationOnce(fn => stateQueue(fn));
      }
      const admitted = Promise.withResolvers();
      const finishWrite = Promise.withResolvers();
      const writing = updateSchedule(async schedule => {
        admitted.resolve();
        await finishWrite.promise;
        await stateQueue(consultedState);
        schedule.tasks.security.enabled = true;
        return { changed: true };
      });
      await admitted.promise;
      const proc = fakeProc();
      spawn.mockReturnValue(proc);
      const pending = restoreSnapshot('/dest', 'snap-1', { dryRun: false, subdirFilter });
      await vi.waitFor(() => expect(withLiveTaskScheduleRestore).toHaveBeenCalledTimes(1));
      expect(withLiveCosRestore).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
      finishWrite.resolve();
      await flush();
      expect(consultedState).toHaveBeenCalledTimes(1);
      const restored = {
        version: 2, tasks: { security: { enabled: false, prompt: 'Restored custom prompt' } },
        templates: [{ id: 'restored-template', prompt: 'Example template' }], executions: {}
      };
      // Synthetic rsync boundary only: replace bytes in the isolated test root.
      writeFileSync(join(PATHS.cos, 'task-schedule.json'), JSON.stringify(restored));
      const later = vi.fn(schedule => {
        schedule.executions['task:security'] = { count: 7 };
        return { changed: true };
      });
      const waitingWrite = updateSchedule(later);
      expect(later).not.toHaveBeenCalled();
      proc.emit('close', exitCode);
      if (exitCode) await expect(pending).rejects.toThrow(/Some files may already have been overwritten/);
      else await pending;
      await Promise.all([writing, waitingWrite]);
      const persisted = JSON.parse(readFileSync(join(PATHS.cos, 'task-schedule.json'), 'utf8'));
      expect(persisted.tasks.security).toMatchObject({ enabled: false, prompt: 'Restored custom prompt' });
      expect(persisted.templates).toEqual(restored.templates);
      expect(persisted.executions['task:security']).toEqual({ count: 7 });
    });

    it.each([{ dryRun: true }, { dryRun: true, subdirFilter: 'cos/task-schedule.json' }, { dryRun: false, subdirFilter: 'cos/state.json' }, { dryRun: false, subdirFilter: 'images' }])('does not acquire schedule ownership for %j', async options => {
      await runRestore('/dest', 'snap-1', options);
      expect(withLiveTaskScheduleRestore).not.toHaveBeenCalled();
    });
  });

  describe('CoS restore ownership boundary', () => {
    it.each([undefined, 'cos', 'cos/', 'cos/config.json', 'cos/state.json', 'cos/agents', 'cos/agents/', 'cos/agents/index.json', 'cos/persistent-mind-journal.json',
      // Persistent Mind ledgers and the run/mind event log (#24494).
      'cos/persistent-mind-rollups.json', 'cos/persistent-mind-process-audit.json', 'cos/maintainer-inference.json',
      'cos/persistent-mind-local-context.json', 'cos/mind-events.jsonl', 'cos/mind-events.1.jsonl',
      'cos/persistent-mind-sequences.json', 'cos/run-events.jsonl', 'cos/run-events.1.jsonl',
      'COS/Mind-Events.jsonl'])('holds the boundary for affected live scope %s', async subdirFilter => {
      await runRestore('/dest', 'snap-1', { dryRun: false, subdirFilter });
      expect(withLiveCosRestore).toHaveBeenCalledTimes(1);
    });
    it.each([{ dryRun: true }, { dryRun: false, subdirFilter: 'images' }, { dryRun: true, subdirFilter: 'cos/agents' }])('leaves unaffected scope alone: %j', async options => {
      await runRestore('/dest', 'snap-1', options);
      expect(withLiveCosRestore).not.toHaveBeenCalled();
    });
    it.each(['cos', 'Cos'])('refuses unsafe CoS restore of %s before rsync', async subdirFilter => {
      withLiveCosRestore.mockRejectedValueOnce(Object.assign(new Error('Stop CoS before restoring'), { code: 'COS_RESTORE_BUSY' }));
      await expect(restoreSnapshot('/dest', 'snap-1', { dryRun: false, subdirFilter })).rejects.toMatchObject({ code: 'COS_RESTORE_BUSY' });
      expect(spawn).not.toHaveBeenCalled();
    });
  });

  describe('Persistent Mind file-primary store restore ownership boundary (#24494)', () => {
    const policy = normalizePersistentMindMaintainer({ enabled: true }).inference;
    // Each write lands on its own file whenever it runs, so a write that is
    // admitted mid-restore would hit disk before rsync's replacement bytes.
    it.each([
      ['cos/persistent-mind-journal.json', 'persistent-mind-journal.json',
        () => recordPersistentMindJournalOperations({ extractedEvent: { sequence: 1, eventId: 'example-event' } })],
      ['cos/persistent-mind-rollups.json', 'persistent-mind-rollups.json', () => clearPersistentMindRollups()],
      ['cos/maintainer-inference.json', 'maintainer-inference.json',
        () => reserveMaintainerInference({ turnId: 'example-turn', lane: 'local-curation', policy })],
    ])('holds writes to %s until the transfer and reconciliation settle', async (subdirFilter, file, write) => {
      const target = join(PATHS.cos, file);
      await fs.mkdir(PATHS.cos, { recursive: true });
      const proc = fakeProc();
      const spawned = Promise.withResolvers();
      spawn.mockImplementationOnce(() => {
        spawned.resolve();
        return proc;
      });
      const pending = restoreSnapshot('/dest', 'snap-1', { dryRun: false, subdirFilter });
      await spawned.promise;
      const queued = write().catch(() => {});
      // The queued write must neither run before nor race the transfer.
      await new Promise(resolve => setTimeout(resolve, 25));
      await expect(fs.access(target)).rejects.toMatchObject({ code: 'ENOENT' });
      // Synthetic rsync boundary only: replace bytes in the isolated test root.
      writeFileSync(target, JSON.stringify({ restored: true }));
      proc.emit('close', 0);
      await pending;
      // The writer runs after the restore, on the restored bytes, and rejects the unreadable shape instead of replacing it.
      await queued;
      expect(JSON.parse(readFileSync(target, 'utf8'))).toMatchObject({ restored: true });
    });
  });

  describe('live file restore publication boundary', () => {
    afterEach(() => { snapshotCutSeam.wrap = null; });

    it.each([false, true])('drains file publications before domain queues and holds reconciliation (bypass=%s)', async bypass => {
      const { withBackupAssetPublication } = await import('../lib/backupSnapshotBoundary.js');
      const marker = join(testDataRoot(), 'restore-publication.txt');
      const admitted = Promise.withResolvers();
      const finishPublication = Promise.withResolvers();
      const requested = Promise.withResolvers();
      const transferring = Promise.withResolvers();
      const reconciling = Promise.withResolvers();
      const finishReconciliation = Promise.withResolvers();
      snapshotCutSeam.wrap = acquire => {
        requested.resolve();
        return bypass ? () => {} : acquire();
      };
      const publication = withBackupAssetPublication(async () => {
        await fs.writeFile(marker, 'old publication started');
        admitted.resolve();
        await finishPublication.promise;
        await fs.writeFile(marker, 'old publication committed');
      });
      await admitted.promise;
      const proc = fakeProc();
      spawn.mockImplementationOnce(() => {
        // Real destination bytes at the rsync process boundary, no live data.
        writeFileSync(marker, 'restored snapshot');
        transferring.resolve();
        setImmediate(() => proc.emit('close', 0));
        return proc;
      });
      reloadSettings.mockImplementationOnce(async () => {
        reconciling.resolve();
        await finishReconciliation.promise;
      });
      const restore = restoreSnapshot('/dest', 'snap-1', { dryRun: false });
      let later;
      try {
        await requested.promise;
        if (bypass) {
          await transferring.promise;
          expect(withLiveSettingsRestore).toHaveBeenCalledTimes(1);
        } else {
          await new Promise(resolve => setImmediate(resolve));
          expect(withLiveSettingsRestore).not.toHaveBeenCalled();
          expect(withLiveCosRestore).not.toHaveBeenCalled();
          expect(spawn).not.toHaveBeenCalled();
        }
        finishPublication.resolve();
        await publication;
        await reconciling.promise;
        // Without the outer cut, the older in-flight write overwrites restored
        // bytes. With it, rsync starts only after that publication is durable.
        expect(await fs.readFile(marker, 'utf8')).toBe(bypass ? 'old publication committed' : 'restored snapshot');
        let laterRan = false;
        const laterEntered = Promise.withResolvers();
        later = withBackupAssetPublication(async () => {
          laterRan = true;
          laterEntered.resolve();
          await fs.writeFile(marker, 'later publication');
        });
        if (bypass) await laterEntered.promise;
        else await new Promise(resolve => setTimeout(resolve, 25));
        expect(laterRan).toBe(bypass);
      } finally {
        finishPublication.resolve();
        finishReconciliation.resolve();
        await Promise.all([publication, restore, later]);
      }
      expect(await fs.readFile(marker, 'utf8')).toBe('later publication');
    });

    it('refuses an owned cut before domain queues or transfer, while preview remains available', async () => {
      const { acquireBackupSnapshotCut } = await import('../lib/backupSnapshotBoundary.js');
      const release = await acquireBackupSnapshotCut();
      try {
        await expect(restoreSnapshot('/dest', 'snap-1', { dryRun: false }))
          .rejects.toMatchObject({ code: 'BACKUP_SNAPSHOT_BUSY' });
        expect(withLiveSettingsRestore).not.toHaveBeenCalled();
        expect(withLiveCosRestore).not.toHaveBeenCalled();
        expect(spawn).not.toHaveBeenCalled();
        await expect(runRestore('/dest', 'snap-1', { dryRun: true })).resolves.toMatchObject({ dryRun: true });
        // A refused restore must not release the other owner's cut.
        await expect(acquireBackupSnapshotCut()).rejects.toMatchObject({ code: 'BACKUP_SNAPSHOT_BUSY' });
      } finally { release(); }
    });

    it.each(['domain refusal', 'transfer failure', 'reconciliation failure'])('releases its cut after %s', async failure => {
      const { acquireBackupSnapshotCut } = await import('../lib/backupSnapshotBoundary.js');
      if (failure === 'domain refusal') {
        withLiveCosRestore.mockRejectedValueOnce(new Error('restore refused'));
      } else {
        const proc = fakeProc();
        spawn.mockImplementationOnce(() => {
          setImmediate(() => proc.emit('close', failure === 'transfer failure' ? 1 : 0));
          return proc;
        });
        if (failure === 'reconciliation failure') reloadSettings.mockRejectedValueOnce(new Error('reload failed'));
      }
      await expect(restoreSnapshot('/dest', 'snap-1', { dryRun: false })).rejects.toThrow();
      const release = await acquireBackupSnapshotCut();
      release();
    });
  });

  describe('media registry restore ownership boundary', () => {
    it.each([undefined, 'media-models.json'])('holds the boundary for affected live scope %s', async subdirFilter => {
      await runRestore('/dest', 'snap-1', { dryRun: false, subdirFilter });
      expect(withLiveMediaModelsRestore).toHaveBeenCalledTimes(1);
    });

    it.each([{ dryRun: true }, { dryRun: true, subdirFilter: 'media-models.json' }, { dryRun: false, subdirFilter: 'images' }, { dryRun: false, subdirFilter: 'cos' }, { dryRun: false, subdirFilter: 'settings.json' }])('leaves unaffected scope alone: %j', async options => {
      await runRestore('/dest', 'snap-1', options);
      expect(withLiveMediaModelsRestore).not.toHaveBeenCalled();
    });

    it('acquires the registry after settings and CoS and releases it when the transfer fails', async () => {
      const order = [];
      withLiveSettingsRestore.mockImplementationOnce(async fn => { order.push('settings'); return fn(); });
      withLiveCosRestore.mockImplementationOnce(async fn => { order.push('cos'); return fn(); });
      withLiveMediaModelsRestore.mockImplementationOnce(async fn => {
        order.push('media');
        try { return await fn(); } finally { order.push('media:released'); }
      });
      const proc = fakeProc();
      spawn.mockReturnValue(proc);
      const pending = restoreSnapshot('/dest', 'snap-1', { dryRun: false });
      await flush();
      proc.emit('close', 1);
      await expect(pending).rejects.toThrow();
      expect(order).toEqual(['settings', 'cos', 'media', 'media:released']);
    });

    it('does not fence the registry when CoS refuses a full restore', async () => {
      withLiveCosRestore.mockRejectedValueOnce(Object.assign(new Error('Stop CoS before restoring'), { code: 'COS_RESTORE_BUSY' }));
      await expect(restoreSnapshot('/dest', 'snap-1', { dryRun: false })).rejects.toMatchObject({ code: 'COS_RESTORE_BUSY' });
      expect(withLiveMediaModelsRestore).not.toHaveBeenCalled();
    });
  });

  describe('Apple Health restore ownership boundary (#10899)', () => {
    const day = '2024-01-01';
    const dayPath = () => join(PATHS.health, `${day}.json`);
    const point = (hour, qty) => ({ date: `${day} ${hour}:00:00 +0000`, qty });
    const ingest = (...points) => ingestHealthData({ data: { metrics: [{ name: 'heart_rate', data: points }] } });
    const quantities = () => JSON.parse(readFileSync(dayPath(), 'utf8')).metrics.heart_rate.map(p => p.qty).sort();
    beforeEach(() => { withLiveHealthRestore.mockClear(); });

    it.each([undefined, 'health', 'Health', 'health/', `health/${day}.json`])('holds health admission for affected live scope %s', async subdirFilter => {
      await runRestore('/dest', 'snap-1', { dryRun: false, subdirFilter });
      expect(withLiveHealthRestore).toHaveBeenCalledTimes(1);
    });

    it.each([{ dryRun: true }, { dryRun: true, subdirFilter: 'health' }, { dryRun: false, subdirFilter: 'meatspace' }, { dryRun: false, subdirFilter: 'cos' }])('leaves unaffected scope alone: %j', async options => {
      await runRestore('/dest', 'snap-1', options);
      expect(withLiveHealthRestore).not.toHaveBeenCalled();
    });

    it('acquires health admission last and skips it when CoS refuses', async () => {
      const order = [];
      withLiveMediaModelsRestore.mockImplementationOnce(async fn => { order.push('media'); return fn(); });
      withLiveHealthRestore.mockImplementationOnce(async fn => { order.push('health'); return fn(); });
      await runRestore('/dest', 'snap-1', { dryRun: false });
      expect(order).toEqual(['media', 'health']);
      withLiveCosRestore.mockRejectedValueOnce(Object.assign(new Error('Stop CoS before restoring'), { code: 'COS_RESTORE_BUSY' }));
      await expect(restoreSnapshot('/dest', 'snap-1', { dryRun: false })).rejects.toMatchObject({ code: 'COS_RESTORE_BUSY' });
      expect(withLiveHealthRestore).toHaveBeenCalledTimes(1);
    });

    it.each([0, 1])('drains an ingest holding a pre-image before rsync and keeps restored points (exit %s)', async exitCode => {
      const actual = await vi.importActual('fs/promises');
      const original = point('08', 60);
      const recovered = point('10', 80);
      await actual.mkdir(PATHS.health, { recursive: true });
      writeFileSync(dayPath(), JSON.stringify({ date: day, metrics: { heart_rate: [original] } }));
      const reading = Promise.withResolvers();
      const release = Promise.withResolvers();
      let held = false;
      fs.readFile.mockImplementation(async (path, ...args) => {
        const bytes = await actual.readFile(path, ...args);
        if (path === dayPath() && !held) {
          held = true;
          reading.resolve();
          await release.promise;
        }
        return bytes;
      });
      const invalidated = vi.fn();
      meatspaceEvents.on('changed', invalidated);
      const proc = fakeProc();
      spawn.mockImplementationOnce(() => {
        // Real destination bytes at the rsync process boundary: the snapshot
        // still holds a point the live day lost.
        writeFileSync(dayPath(), JSON.stringify({ date: day, metrics: { heart_rate: [original, recovered] } }));
        setImmediate(() => proc.emit('close', exitCode));
        return proc;
      });
      let restore;
      try {
        const stale = ingest(point('09', 72));
        await reading.promise;
        restore = restoreSnapshot('/dest', 'snap-1', { dryRun: false, subdirFilter: 'health' });
        await vi.waitFor(() => expect(withLiveHealthRestore).toHaveBeenCalledTimes(1));
        // Parked draining the held ingest, so rsync cannot have started.
        await vi.waitFor(() => expect(_healthRestoreDrainingForTests()).toBe(true), { interval: 5 });
        expect(spawn).not.toHaveBeenCalled();
        const later = ingest(point('11', 90));
        release.resolve();
        await stale;
        if (exitCode) await expect(restore).rejects.toThrow(/Some files may already have been overwritten/);
        else await restore;
        await later;
        // The admitted ingest settled before transfer; the queued one read the
        // restored day, so the recovered point survives both.
        expect(quantities()).toEqual([60, 80, 90]);
        expect(invalidated).toHaveBeenCalledWith({ resources: ['healthBody'] });
      } finally {
        release.resolve();
        await restore?.catch(() => {});
        meatspaceEvents.off('changed', invalidated);
        fs.readFile.mockImplementation(actual.readFile);
      }
    });
  });

  describe('settings restore ownership boundary', () => {
    it.each([undefined, 'settings.json', 'private', 'private/api-keys.json'])('holds the boundary for affected live scope %s', async subdirFilter => {
      const proc = fakeProc();
      const spawned = Promise.withResolvers();
      spawn.mockImplementation(() => { spawned.resolve(); return proc; });
      const reloading = Promise.withResolvers();
      const finishReload = Promise.withResolvers();
      reloadSettings.mockImplementationOnce(async () => {
        reloading.resolve();
        await finishReload.promise;
      });
      const pending = restoreSnapshot('/dest', 'snap-1', { dryRun: false, subdirFilter });
      let childClosed = false;
      let waitingWrite;
      try {
        // Real filesystem preflight can exceed waitFor's default one second on
        // loaded Windows runners. Synchronize with this restore's fake child,
        // while preserving an early restore failure instead of masking it.
        await Promise.race([spawned.promise, pending.then(() => {
          throw new Error('Restore completed before spawning its child');
        })]);
        expect(withLiveSettingsRestore).toHaveBeenCalledTimes(1);
        const later = vi.fn();
        waitingWrite = withLiveSettingsRestore(later);
        childClosed = true;
        proc.emit('close', 0);
        await reloading.promise;
        expect(later).not.toHaveBeenCalled();
        finishReload.resolve();
        await Promise.all([pending, waitingWrite]);
        expect(later).toHaveBeenCalledTimes(1);
      } finally {
        // An assertion failure must not leave the settings queue fenced.
        finishReload.resolve();
        if (!childClosed) proc.emit('close', 1);
        await pending.catch(() => {});
        await waitingWrite?.catch(() => {});
      }
    }, 10_000);

    it.each([{ dryRun: true }, { dryRun: true, subdirFilter: 'settings.json' }, { dryRun: false, subdirFilter: 'images' }, { dryRun: false, subdirFilter: 'cos' }])('leaves unaffected scope alone: %j', async options => {
      await runRestore('/dest', 'snap-1', options);
      expect(withLiveSettingsRestore).not.toHaveBeenCalled();
    });

    it('drains settings before acquiring CoS and holds them through CoS reconciliation', async () => {
      const admitted = Promise.withResolvers();
      const finishWrite = Promise.withResolvers();
      const writing = withLiveSettingsRestore(async () => {
        admitted.resolve();
        await finishWrite.promise;
      });
      await admitted.promise;
      const reconciled = Promise.withResolvers();
      const finishCosReload = Promise.withResolvers();
      withLiveCosRestore.mockImplementationOnce(async transfer => {
        const result = await transfer();
        reconciled.resolve();
        await finishCosReload.promise;
        return result;
      });
      const proc = fakeProc();
      spawn.mockReturnValue(proc);
      const pending = restoreSnapshot('/dest', 'snap-1', { dryRun: false });
      await vi.waitFor(() => expect(withLiveSettingsRestore).toHaveBeenCalledTimes(2));
      expect(withLiveCosRestore).not.toHaveBeenCalled();
      finishWrite.resolve();
      await flush();
      const later = vi.fn();
      const waitingWrite = withLiveSettingsRestore(later);
      proc.emit('close', 0);
      await reconciled.promise;
      expect(later).not.toHaveBeenCalled();
      finishCosReload.resolve();
      await Promise.all([writing, pending, waitingWrite]);
      expect(later).toHaveBeenCalledTimes(1);
    });

    it('preserves full-restore CoS busy refusal and releases settings admission', async () => {
      withLiveCosRestore.mockRejectedValueOnce(Object.assign(new Error('Stop CoS before restoring'), { code: 'COS_RESTORE_BUSY' }));
      await expect(restoreSnapshot('/dest', 'snap-1', { dryRun: false })).rejects.toMatchObject({ code: 'COS_RESTORE_BUSY' });
      expect(spawn).not.toHaveBeenCalled();
      await expect(withLiveSettingsRestore(() => 'released')).resolves.toBe('released');
    });

    it.each([0, 1])('releases settings after reconciliation failure with rsync exit %s', async exitCode => {
      reloadSettings.mockRejectedValueOnce(new Error('settings reload failed'));
      const proc = fakeProc();
      spawn.mockReturnValue(proc);
      const pending = restoreSnapshot('/dest', 'snap-1', { dryRun: false, subdirFilter: 'settings.json' });
      await flush();
      const later = vi.fn();
      const waitingWrite = withLiveSettingsRestore(later);
      proc.emit('close', exitCode);
      await expect(pending).rejects.toThrow(/settings reload failed/);
      await waitingWrite;
      expect(later).toHaveBeenCalledTimes(1);
    });
  });

  describe('settings cache re-sync', () => {
    it('reloads settings after a live restore', async () => {
      await runRestore('/dest', 'snap-1', { dryRun: false });

      expect(reloadSettings).toHaveBeenCalledTimes(1);
      expect(invalidateBrainCaches).toHaveBeenCalledTimes(1);
      expect(reconcileMediaAssets).toHaveBeenCalledWith({ rebuild: true });
      // A live restore must not pass --dry-run to rsync.
      expect(spawn.mock.calls[0][1]).not.toContain('--dry-run');
    });

    it.each(['brain/inbox', 'Brain/Inbox'])('invalidates Brain projections after a restore of %s', async subdirFilter => {
      await runRestore('/dest', 'snap-1', { dryRun: false, subdirFilter });

      expect(invalidateBrainCaches).toHaveBeenCalledTimes(1);
      // Only a restore covering media re-checks restored media delete records (#14087).
      expect(clearRestoredMediaTombstones).not.toHaveBeenCalled();
    });

    it('keeps Brain projections after a selective live restore outside Brain', async () => {
      const { backupSnapshotCutPending } = await import('../lib/backupSnapshotBoundary.js');
      const cutHeld = [];
      const record = async (options) => {
        cutHeld.push([options?.images ?? true, backupSnapshotCutPending()]);
        return { videos: [], images: [] };
      };
      clearRestoredMediaTombstones.mockImplementationOnce(record).mockImplementationOnce(record);
      await runRestore('/dest', 'snap-1', { dryRun: false, subdirFilter: 'images' });

      expect(invalidateBrainCaches).not.toHaveBeenCalled();
      expect(reconcileMediaAssets).toHaveBeenCalledWith({ rebuild: true });
      // A restored item must shed the delete record of its earlier delete (#14087).
      // Images wait until the cut is released: their sidecar stamp takes the
      // asset-publication lease, which would wait on the cut (#14099).
      expect(cutHeld).toEqual([[false, true], [true, false]]);
    });

    it('does not reload settings for a dry run', async () => {
      await runRestore('/dest', 'snap-1', { dryRun: true });

      expect(reloadSettings).not.toHaveBeenCalled();
      expect(invalidateBrainCaches).not.toHaveBeenCalled();
      expect(spawn.mock.calls[0][1]).toContain('--dry-run');
      expect(reconcileMediaAssets).not.toHaveBeenCalled();
    });

    it('defaults to a dry run (no settings reload) when no options are given', async () => {
      await expect(runRestore('/dest', 'snap-1')).resolves.toMatchObject({ dryRun: true });

      expect(reloadSettings).not.toHaveBeenCalled();
    });

    it('leaves caches untouched when a dry-run rsync fails', async () => {
      const proc = fakeProc();
      spawn.mockReturnValue(proc);
      const pending = restoreSnapshot('/dest', 'snap-1', { dryRun: true });
      await flush();
      proc.stderr.emit('data', Buffer.from('preview failed'));
      proc.emit('close', 1);

      await expect(pending).rejects.toThrow(/^rsync exited with code 1/);
      expect(reloadSettings).not.toHaveBeenCalled();
      expect(invalidateBrainCaches).not.toHaveBeenCalled();
    });

    it('reconciles settings and Brain state when rsync fails a live restore', async () => {
      const proc = fakeProc();
      const spawned = Promise.withResolvers();
      spawn.mockImplementation(() => {
        spawned.resolve();
        return proc;
      });
      const pending = restoreSnapshot('/dest', 'snap-1', { dryRun: false });
      // Admission performs real journal I/O. Wait for the actual process boundary,
      // not vi.waitFor's one-second deadline (too short on a loaded Windows runner).
      // A pre-spawn failure must still surface instead of leaving the barrier pending.
      await Promise.race([spawned.promise, pending]);
      proc.stderr.emit('data', Buffer.from('boom'));
      proc.emit('close', 1);

      await expect(pending).rejects.toThrow(/rsync exited with code 1.*files may already have been overwritten/i);
      expect(reloadSettings).toHaveBeenCalledTimes(1);
      expect(invalidateBrainCaches).toHaveBeenCalledTimes(1);
    });

    it('reports reconciliation failures without hiding the primary rsync failure', async () => {
      invalidateBrainCaches.mockImplementationOnce(() => {
        throw new Error('Brain cache reset failed');
      });
      reloadSettings.mockRejectedValueOnce(new Error('settings reload failed'));
      const proc = fakeProc();
      spawn.mockReturnValue(proc);
      const pending = restoreSnapshot('/dest', 'snap-1', { dryRun: false });
      await flush();
      proc.stderr.emit('data', Buffer.from('transfer failed'));
      proc.emit('close', 1);

      await expect(pending).rejects.toMatchObject({
        message: expect.stringMatching(/rsync exited with code 1.*Live restore cache reconciliation failed.*Brain cache reset failed.*settings reload failed.*Restart PortOS/i),
        cause: expect.objectContaining({ message: expect.stringMatching(/rsync exited with code 1/) }),
      });
      expect(reloadSettings).toHaveBeenCalledTimes(1);
      expect(invalidateBrainCaches).toHaveBeenCalledTimes(1);
    });

    it.each(['raw', 'translated'])('names the nested cause of a %s database outage during media index rebuild', async (form) => {
      const cause = new AggregateError([Object.assign(new Error(''), { code: 'ECONNREFUSED' })], '');
      reconcileMediaAssets.mockRejectedValueOnce(form === 'raw' ? cause : Object.assign(
        new Error('PostgreSQL is not reachable', { cause }), { code: 'DATABASE_UNAVAILABLE', status: 503 },
      ));
      const proc = fakeProc();
      spawn.mockReturnValue(proc);
      const pending = restoreSnapshot('/dest', 'snap-1', { dryRun: false });
      await flush();
      proc.emit('close', 0);

      await expect(pending).rejects.toThrow(/media index rebuild: ECONNREFUSED\)/);
    });
  });

  describe('message drafts restore ownership boundary (#23356)', () => {
    async function seedAndClaimDraft() {
      const created = await messageDrafts.createDraft({ accountId: 'acct-1', to: ['a@example.com'], subject: 'hi', body: 'hello' });
      await messageDrafts.approveDraft(created.id);
      return messageDrafts.claimDraftForSend(created.id);
    }

    it.each([undefined, 'messages', 'messages/', 'messages/drafts.json'])('fails fast with 409 for scope %s while an outbound draft send is active', async (subdirFilter) => {
      const claimed = await seedAndClaimDraft();
      withLiveHealthRestore.mockClear();
      try {
        await expect(restoreSnapshot('/dest', 'snap-1', { dryRun: false, subdirFilter })).rejects.toMatchObject({
          status: 409,
          code: 'MESSAGE_DRAFTS_RESTORE_BUSY',
        });
        expect(spawn).not.toHaveBeenCalled();
        expect(withLiveHealthRestore).not.toHaveBeenCalled();
        await expect(withLiveSettingsRestore(() => 'released')).resolves.toBe('released');
      } finally {
        await messageDrafts.finishDraftSend(claimed.id, claimed.sendAttemptId, true);
        messageDrafts.releaseDraftSend(claimed.id, claimed.sendAttemptId);
      }

      await runRestore('/dest', 'snap-1', { dryRun: false, subdirFilter: 'messages/drafts.json' });
      expect(spawn).toHaveBeenCalledTimes(1);
    });

    it.each([
      { dryRun: true },
      { dryRun: true, subdirFilter: 'messages/drafts.json' },
      { dryRun: false, subdirFilter: 'messages/accounts.json' },
      { dryRun: false, subdirFilter: 'images' },
    ])('allows preview or unaffected scope %j while an outbound draft send is active', async (options) => {
      const claimed = await seedAndClaimDraft();
      try {
        await runRestore('/dest', 'snap-1', options);
        expect(spawn).toHaveBeenCalledTimes(1);
      } finally {
        await messageDrafts.finishDraftSend(claimed.id, claimed.sendAttemptId, false);
        messageDrafts.releaseDraftSend(claimed.id, claimed.sendAttemptId);
      }
    });
  });

  describe('post-owner video tombstone reconciliation (#23356)', () => {
    it('runs video tombstone clearance inside the snapshot cut after video-history queue releases', async () => {
      const { backupSnapshotCutPending } = await import('../lib/backupSnapshotBoundary.js');
      const historyPath = join(testDataRoot(), 'video-history.json');
      await fs.writeFile(historyPath, JSON.stringify([{ id: 'restored-clip', filename: 'clip.mp4' }]));
      const events = [];
      clearRestoredMediaTombstones
        .mockImplementationOnce(async (options) => {
          events.push({ images: options?.images ?? true, cutHeld: backupSnapshotCutPending() });
          await mutateVideoHistory(rows => [...rows, { id: 'post-owner-stamp' }], { stampOrigin: false });
          return { videos: ['restored-clip'], images: [] };
        })
        .mockImplementationOnce(async (options) => {
          events.push({ images: options?.images ?? true, cutHeld: backupSnapshotCutPending() });
          return { videos: [], images: [] };
        });

      await runRestore('/dest', 'snap-1', { dryRun: false, subdirFilter: 'video-history.json' });

      expect(events).toEqual([
        { images: false, cutHeld: true },
        { images: true, cutHeld: false },
      ]);
      expect(JSON.parse(await fs.readFile(historyPath, 'utf8')).map(r => r.id)).toEqual([
        'restored-clip',
        'post-owner-stamp',
      ]);
    });
  });

  describe('autobiography and notification canonical lock order (#23356)', () => {
    it('does not deadlock when sendStoryPrompt resets exhausted prompts while full live restore runs', async () => {
      const autobioDir = join(PATHS.digitalTwin, 'autobiography');
      await fs.mkdir(autobioDir, { recursive: true });
      const allPromptIds = autobiography.getThemes()
        .filter(t => t.promptCount > 0)
        .flatMap(t => Array.from({ length: t.promptCount }, (_, i) => `${t.id}-${i}`));
      await fs.writeFile(join(autobioDir, 'stories.json'), JSON.stringify({
        version: 1, stories: [], usedPrompts: allPromptIds, deletedStories: [],
      }));
      await fs.writeFile(join(autobioDir, 'config.json'), JSON.stringify({
        intervalHours: 24, enabled: true, lastPromptAt: null, lastPromptId: null,
        reminder: { enabled: false, time: '09:00' },
      }));

      // Hold config -> stories -> notifications via sendStoryPrompt overlapping a full restore.
      const enteredConfig = Promise.withResolvers();
      const releaseConfig = Promise.withResolvers();
      const preHold = queueAutobiographyConfigWrite(async () => {
        enteredConfig.resolve();
        await releaseConfig.promise;
      });
      await enteredConfig.promise;

      const proc = fakeProc();
      spawn.mockReturnValueOnce(proc);
      const restore = restoreSnapshot('/dest', 'snap-1', { dryRun: false });
      const promptSend = autobiography.sendStoryPrompt();

      releaseConfig.resolve();
      await preHold;
      await flush();
      proc.emit('close', 0);

      await expect(restore).resolves.toMatchObject({ dryRun: false });
      await expect(promptSend).resolves.toMatchObject({ prompted: true });
    });

    it('keeps autobiography config unblocked when restoring only stories.json', async () => {
      const autobioDir = join(PATHS.digitalTwin, 'autobiography');
      await fs.mkdir(autobioDir, { recursive: true });
      await fs.writeFile(join(autobioDir, 'config.json'), JSON.stringify({ intervalHours: 24, enabled: true }));

      const proc = fakeProc();
      spawn.mockReturnValueOnce(proc);
      const pending = restoreSnapshot('/dest', 'snap-1', { dryRun: false, subdirFilter: 'digital-twin/autobiography/stories.json' });
      await flush();
      try {
        await expect(autobiography.updateConfig({ intervalHours: 12 })).resolves.toMatchObject({ intervalHours: 12 });
        let configRan = false;
        await queueAutobiographyConfigWrite(() => { configRan = true; });
        expect(configRan).toBe(true);
        let storiesRan = false;
        const queuedStory = queueAutobiographyStoriesWrite(() => { storiesRan = true; });
        await new Promise(resolve => setImmediate(resolve));
        expect(storiesRan).toBe(false);
        proc.emit('close', 0);
        await Promise.all([pending, queuedStory]);
        expect(storiesRan).toBe(true);
      } finally {
        proc.emit('close', 0);
        await pending.catch(() => {});
      }
    });
  });
});
