import { installTestHooks, renderTab } from './BackupTab.testFixtures.jsx';
import { describe, it, expect, vi } from 'vitest';
import { cleanup, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { getBackupStatus, getBackupSnapshots, restoreBackup, restoreDatabase, recoverDatabaseRestore, deleteBackupSnapshot, backupRehearsalUrl, cancelBackupRehearsal } from '../../services/apiSystem.js';
import toast from '../ui/Toast';
import socket from '../../services/socket';

installTestHooks();

describe('BackupTab', () => {
  it('previews and confirms a file restore for the selected snapshot source and folder', async () => {
    getBackupSnapshots.mockResolvedValue([
      { id: 'snap-example', source: 'local', selectionKey: 'local/snap-example', sourceLabel: 'Current machine' },
      { id: 'snap-example', source: '@legacy', selectionKey: '@legacy/snap-example', sourceLabel: 'Legacy' },
    ]);
    let finishRestore;
    restoreBackup
      .mockResolvedValueOnce({ changedFiles: ['brain/example.json'] })
      .mockReturnValueOnce(new Promise(resolve => { finishRestore = resolve; }));
    await renderTab();

    const restoreDb = [
      screen.getByRole('button', { name: 'Restore DB from snapshot snap-example (Current machine)' }),
      screen.getByRole('button', { name: 'Restore DB from snapshot snap-example (Legacy)' }),
    ];
    const save = screen.getByRole('button', { name: 'Save' });
    const legacyRow = screen.getByText('Source: Legacy').closest('li');
    fireEvent.click(within(legacyRow).getByRole('button', { name: 'Restore files from snapshot snap-example (Legacy)' }));
    const dialog = within(screen.getByRole('dialog', { name: /Restore files from snapshot.*snap-example/ }));
    expect(dialog.getByText('Source: Legacy')).toBeVisible();
    expect(restoreBackup).not.toHaveBeenCalled();
    expect(dialog.queryByRole('button', { name: /Restore \d/ })).not.toBeInTheDocument();

    fireEvent.change(dialog.getByRole('textbox', { name: 'File restore folder (optional)' }), { target: { value: 'brain' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Preview changes' }));
    expect(await dialog.findByText('brain/example.json')).toBeVisible();
    const request = { snapshotId: 'snap-example', source: '@legacy', subdirFilter: 'brain' };
    expect(restoreBackup).toHaveBeenCalledExactlyOnceWith({ ...request, dryRun: true }, { silent: true });
    expect(restoreDatabase).not.toHaveBeenCalled();

    fireEvent.click(dialog.getByRole('button', { name: 'Restore 1 file(s)' }));
    expect(restoreBackup).toHaveBeenNthCalledWith(2, { ...request, dryRun: false }, { silent: true });
    expect(dialog.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(restoreDb.every(button => button.disabled)).toBe(true);
    expect(save).toBeDisabled();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    await act(async () => { finishRestore({ staged: true, id: 'restore-example', restarting: true }); });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByText('Restoring files. PortOS is restarting')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Cancel restore' })).not.toBeInTheDocument();

    // PortOS is back. A reconnect reads the status the same way as this event.
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    getBackupStatus.mockResolvedValue({ status: 'ok', defaultExcludes: [], fileRestore: {
      waiting: null, result: { id: 'restore-example', outcome: 'completed', snapshotId: 'snap-example', subdirFilter: 'brain', changedFiles: 1 },
    } });
    await act(async () => { socket.listeners('backup:changed').forEach(listener => listener()); });
    vi.unstubAllGlobals();
    expect(reload).toHaveBeenCalledOnce();
    expect(screen.getByText('Files restored')).toBeVisible();
  });

  it('discards a file preview when cancelled and refreshes the history for a deferred backup change', async () => {
    getBackupSnapshots.mockResolvedValue([{ id: 'snap-old', selectionKey: 'local/snap-old' }]);
    restoreBackup.mockResolvedValueOnce({ changedFiles: ['settings.json'] });
    await renderTab();
    fireEvent.click(screen.getByRole('button', { name: 'Restore files from snapshot snap-old (Current machine)' }));
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.click(dialog.getByRole('button', { name: 'Preview changes' }));
    await dialog.findByRole('button', { name: 'Restore 1 file(s)' });

    getBackupSnapshots.mockResolvedValue([{ id: 'snap-new', selectionKey: 'local/snap-new' }]);
    await act(async () => { socket.listeners('backup:changed').forEach(listener => listener()); });
    expect(getBackupSnapshots).toHaveBeenCalledTimes(1);
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    await screen.findByRole('button', { name: 'Download snapshot snap-new' });
    fireEvent.click(screen.getByRole('button', { name: 'Restore files from snapshot snap-new (Current machine)' }));
    expect(screen.queryByRole('button', { name: 'Restore 1 file(s)' })).not.toBeInTheDocument();
    expect(restoreBackup).toHaveBeenCalledTimes(1);
  });

  it('starts a snapshot rehearsal, displays progress, requests cancellation and renders its saved scope', async () => {
    const snapshot = { id: 'snap-example', source: '@legacy', selectionKey: '@legacy/snap-example', sourceLabel: 'Legacy' };
    const report = {
      status: 'canceled', completedAt: '2026-01-01T00:00:00.000Z', sampledCount: 2, totalManifestFiles: 7,
      checks: { manifest: 'passed', dbReplay: 'skipped', schemaSmoke: 'skipped', assetSample: 'passed', rsyncDryRun: 'passed' },
      excludedDirs: ['/browser-profile/'], customExcludeCount: 0, excludedTableData: ['media_assets'],
      cleanupStatus: 'cleaned', rowCounts: null, errors: [], warnings: [],
    };
    getBackupSnapshots.mockResolvedValue([snapshot]);
    cancelBackupRehearsal.mockResolvedValue({ cancelRequested: true });
    let send;
    const body = new ReadableStream({ start(controller) {
      send = frame => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`));
    } });
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body));
    try {
      await renderTab({ openExclusions: false });
      fireEvent.click(screen.getByRole('button', { name: 'Rehearse restore for snapshot snap-example (Legacy)' }));
      await waitFor(() => expect(backupRehearsalUrl).toHaveBeenCalledWith('snap-example', '@legacy'));
      const runId = '00000000-0000-4000-8000-000000000001';
      send({ type: 'progress', runId, stage: 'dbReplay' });
      const cancel = screen.getByRole('button', { name: 'Cancel rehearsal' });
      await waitFor(() => expect(cancel).toBeEnabled());
      expect(screen.getByRole('status', { name: /Replaying into isolated PostgreSQL/ })).toBeVisible();
      fireEvent.click(cancel);
      expect(cancelBackupRehearsal).toHaveBeenCalledWith('snap-example', runId, { silent: true });
      send({ type: 'complete', report });
      const summary = await screen.findByText(/Restore rehearsal · Canceled/);
      fireEvent.click(summary);
      expect(screen.getByText('2 of 7 manifest files checked.')).toBeVisible();
      expect(screen.getByText('Isolated PostgreSQL replay')).toBeVisible();
      expect(screen.getByText('Cleaned')).toBeVisible();
      expect(screen.getByText('media_assets')).toBeVisible();
    } finally {
      cleanup();
      fetchSpy.mockRestore();
    }
  });

  describe('restore-confirm modal gate', () => {
    const withSnapshot = () => {
      getBackupSnapshots.mockResolvedValue([{ id: 'snap-2026-06-09' }]);
    };

    it('labels failed snapshots and does not offer database restore', async () => {
      getBackupSnapshots.mockResolvedValue([{ id: 'snap-failed', failed: true }]);
      await renderTab();

      expect(await screen.findByText('Backup failed — download available for salvage')).toBeInTheDocument();
      const restore = screen.getByRole('button', { name: /Restore DB/i });
      expect(restore).toBeDisabled();
      fireEvent.click(restore);
      expect(restoreDatabase).not.toHaveBeenCalled();
    });

    it('runs a dry-run and opens the confirm modal — without restoring', async () => {
      withSnapshot();
      restoreDatabase.mockResolvedValue({ status: 'ok', sizeBytes: 2048, tableCount: 12 });
      await renderTab();

      await act(async () => {
        fireEvent.click(await screen.findByRole('button', { name: /Restore DB/i }));
      });

      // Dry-run preview fired; modal is open; NO destructive restore yet.
      expect(restoreDatabase).toHaveBeenCalledTimes(1);
      expect(restoreDatabase).toHaveBeenCalledWith({ snapshotId: 'snap-2026-06-09', dryRun: true }, { silent: true });
      expect(screen.getByText(/Restore database\?/i)).toBeTruthy();
      expect(restoreDatabase).not.toHaveBeenCalledWith(
        expect.objectContaining({ dryRun: false }),
        expect.anything(),
      );
    });

    it('does NOT call restore when the user cancels the modal', async () => {
      withSnapshot();
      restoreDatabase.mockResolvedValue({ status: 'ok', sizeBytes: 2048, tableCount: 12 });
      await renderTab();

      await act(async () => {
        fireEvent.click(await screen.findByRole('button', { name: /Restore DB/i }));
      });
      // One dry-run call so far.
      expect(restoreDatabase).toHaveBeenCalledTimes(1);

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /Cancel/i }));
      });

      // Still just the dry-run — cancel never triggers the destructive restore.
      expect(restoreDatabase).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(screen.queryByText(/Restore database\?/i)).toBeNull());
    });

    it('runs the destructive restore only after explicit confirmation', async () => {
      withSnapshot();
      restoreDatabase
        .mockResolvedValueOnce({ status: 'ok', sizeBytes: 2048, tableCount: 12 }) // dry-run
        .mockResolvedValueOnce({ status: 'ok' }); // real restore
      await renderTab();

      await act(async () => {
        fireEvent.click(await screen.findByRole('button', { name: /Restore DB/i }));
      });
      // The confirm button inside the modal is the dialog's "Restore".
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Restore$/i }));
      });

      expect(restoreDatabase).toHaveBeenLastCalledWith({ snapshotId: 'snap-2026-06-09', dryRun: false }, { silent: true });
      expect(toast.success).toHaveBeenCalledWith('Database restored from snap-2026-06-09', { icon: '💾' });
    });

    it.each(['success', 'failure'])('locks snapshot actions during preview and restore through %s', async (outcome) => {
      getBackupSnapshots.mockResolvedValue([{ id: 'snap-first' }, { id: 'snap-second' }]);
      const preview = Promise.withResolvers();
      const restore = Promise.withResolvers();
      restoreDatabase.mockReturnValueOnce(preview.promise).mockReturnValueOnce(restore.promise);
      await renderTab();

      const restores = [
        screen.getByRole('button', { name: 'Restore DB from snapshot snap-first (Current machine)' }),
        screen.getByRole('button', { name: 'Restore DB from snapshot snap-second (Current machine)' }),
      ];
      const deletes = screen.getAllByRole('button', { name: /Delete snapshot/ });
      const actions = [...restores, ...deletes];
      fireEvent.click(restores[0]);

      expect(screen.getByRole('status', { name: 'Preparing database restore preview for snap-first…' })).toBeVisible();
      for (const action of actions) {
        expect(action).toBeDisabled();
        fireEvent.click(action);
      }
      expect(restoreDatabase).toHaveBeenCalledTimes(1);
      expect(deleteBackupSnapshot).not.toHaveBeenCalled();

      await act(async () => { preview.resolve({ status: 'ok', sizeBytes: 2048, tableCount: 12 }); });
      expect(screen.queryByRole('status', { name: /Preparing database restore preview/ })).not.toBeInTheDocument();
      const dialog = screen.getByRole('dialog', { name: 'Restore database' });
      const confirm = within(dialog).getByRole('button', { name: 'Restore' });
      const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
      fireEvent.click(confirm);

      expect(within(dialog).getByRole('status', { name: 'Restoring database…' })).toBeVisible();
      expect(confirm).toBeDisabled();
      expect(cancel).toBeDisabled();
      for (const action of actions) expect(action).toBeDisabled();
      fireEvent.click(confirm);
      fireEvent.click(cancel);
      fireEvent.keyDown(dialog, { key: 'Escape' });
      fireEvent.click(dialog.parentElement);
      expect(dialog).toBeVisible();
      expect(restoreDatabase).toHaveBeenCalledTimes(2);
      expect(restoreDatabase).toHaveBeenLastCalledWith({ snapshotId: 'snap-first', dryRun: false }, { silent: true });
      expect(deleteBackupSnapshot).not.toHaveBeenCalled();

      await act(async () => {
        if (outcome === 'failure') restore.reject(new Error('Connection closed'));
        else restore.resolve({ status: 'ok' });
      });
      expect(dialog).not.toBeInTheDocument();
      for (const action of actions) expect(action).toBeEnabled();
    });

    // #9725: a committed restore whose repair failed stays fenced server-side;
    // the tab must offer to RESUME it (never to repeat the restore).
    it('surfaces a committed restore awaiting recovery and resumes exactly that operation', async () => {
      withSnapshot();
      const recovery = { id: '00000000-0000-4000-8000-000000000001', stage: 'repairing', snapshotId: 'snap-2026-06-09' };
      restoreDatabase
        .mockResolvedValueOnce({ status: 'ok', sizeBytes: 2048, tableCount: 12 })
        .mockResolvedValueOnce({ status: 'failed', reason: 'restore_sync_resync', error: 'Peer sync could not be reset yet.', recovery });
      recoverDatabaseRestore
        .mockResolvedValueOnce({ status: 'failed', reason: 'restore_sync_resync', error: 'Still failing.', recovery })
        .mockResolvedValueOnce({ status: 'ok', outcome: 'repaired' });
      await renderTab();

      await act(async () => {
        fireEvent.click(await screen.findByRole('button', { name: /Restore DB/i }));
      });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Restore$/i }));
      });
      expect(toast.error).toHaveBeenCalledWith('Peer sync could not be reset yet.', { duration: Infinity });
      expect(screen.getByText('Database restore needs recovery')).toBeInTheDocument();

      const resume = screen.getByRole('button', { name: /Resume recovery/i });
      await act(async () => { fireEvent.click(resume); });
      expect(recoverDatabaseRestore).toHaveBeenLastCalledWith(recovery.id, { silent: true });
      expect(toast.error).toHaveBeenLastCalledWith('Still failing.');
      expect(screen.getByText('Database restore needs recovery')).toBeInTheDocument();

      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Resume recovery/i })); });
      await waitFor(() => expect(screen.queryByText('Database restore needs recovery')).toBeNull());
      expect(restoreDatabase).toHaveBeenCalledTimes(2);
    });

    it('shows a pending recovery reported by the status endpoint on load', async () => {
      getBackupStatus.mockResolvedValue({ status: 'ok', defaultExcludes: [], pgBackup: null,
        restoreRecovery: { pending: true, id: '00000000-0000-4000-8000-000000000001', stage: 'replaying', snapshotId: 'snap-1' } });
      await renderTab({ openExclusions: false, openSnapshots: false });
      expect(screen.getByText('Database restore needs recovery')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Resume recovery/i })).toBeEnabled();
    });

    it('binds database preview and confirmation to the selected source', async () => {
      getBackupSnapshots.mockResolvedValue([
        ...Array.from({ length: 10 }, (_, index) => ({
          id: `newer-${index}`,
          source: 'current-machine',
          sourceLabel: 'current-machine (current machine)',
          selectionKey: `current-machine/newer-${index}`,
        })),
        {
          id: 'shared-id',
          source: 'previous-machine',
          sourceLabel: 'previous-machine',
          selectionKey: 'previous-machine/shared-id',
        },
      ]);
      restoreDatabase
        .mockResolvedValueOnce({ status: 'ok', sizeBytes: 2048, tableCount: 12 })
        .mockResolvedValueOnce({ status: 'ok' });
      await renderTab();

      expect(screen.queryByText('Source: previous-machine')).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Show all 11 snapshots' }));
      expect(await screen.findByText('Source: previous-machine')).toBeInTheDocument();
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Restore DB from snapshot shared-id (previous-machine)' }));
      });
      expect(restoreDatabase).toHaveBeenNthCalledWith(1, {
        snapshotId: 'shared-id',
        source: 'previous-machine',
        dryRun: true,
      }, { silent: true });
      expect(screen.getByText((_, element) =>
        element?.tagName === 'P' && element.textContent.includes('on previous-machine')))
        .toBeInTheDocument();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Restore$/i }));
      });
      expect(restoreDatabase).toHaveBeenNthCalledWith(2, {
        snapshotId: 'shared-id',
        source: 'previous-machine',
        dryRun: false,
      }, { silent: true });
    });

    it.each(['preview', 'confirmation'])('explains a preflight refusal at %s without admitting another restore', async (phase) => {
      withSnapshot();
      const refusal = {
        status: 'failed',
        reason: 'restore_preflight',
        error: 'Database contains unexpected objects, ownership, or dependencies. Restore was refused without changing data.',
      };
      if (phase === 'confirmation') {
        restoreDatabase.mockResolvedValueOnce({ status: 'ok', sizeBytes: 2048, tableCount: 12 });
      }
      restoreDatabase.mockResolvedValueOnce(refusal);
      await renderTab();

      await act(async () => {
        fireEvent.click(await screen.findByRole('button', { name: /Restore DB/i }));
      });
      if (phase === 'confirmation') {
        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: /^Restore$/i }));
        });
      }

      expect(toast.error).toHaveBeenCalledWith(
        'Database restore was refused because the database contains unexpected objects, ownership, or dependencies. Nothing was changed. Check the server logs and resolve the reported database conflict before trying again. Details: ' + refusal.error
      );
      expect(toast.success).not.toHaveBeenCalled();
      expect(restoreDatabase).toHaveBeenCalledTimes(phase === 'preview' ? 1 : 2);
      expect(screen.queryByText(/Restore database\?/i)).toBeNull();
    });

    it.each(['preview', 'confirmation'])('explains preflight unavailability at %s with connectivity guidance without admitting another restore', async (phase) => {
      withSnapshot();
      const unavailable = {
        status: 'failed',
        reason: 'restore_preflight_unavailable',
        error: 'Could not complete the restore preflight check (terminating connection due to administrator command). Restore database connectivity and retry preview before restoring. No data was changed.',
      };
      if (phase === 'confirmation') {
        restoreDatabase.mockResolvedValueOnce({ status: 'ok', sizeBytes: 2048, tableCount: 12 });
      }
      restoreDatabase.mockResolvedValueOnce(unavailable);
      await renderTab();

      await act(async () => {
        fireEvent.click(await screen.findByRole('button', { name: /Restore DB/i }));
      });
      if (phase === 'confirmation') {
        await act(async () => {
          fireEvent.click(screen.getByRole('button', { name: /^Restore$/i }));
        });
      }

      expect(toast.error).toHaveBeenCalledWith(
        'Database restore preflight check could not be completed because the database query failed. Nothing was changed. Restore database connectivity and retry preview before restoring. Details: ' + unavailable.error
      );
      expect(toast.success).not.toHaveBeenCalled();
      expect(restoreDatabase).toHaveBeenCalledTimes(phase === 'preview' ? 1 : 2);
      expect(screen.queryByText(/Restore database\?/i)).toBeNull();
    });

    it('shows the retry guidance after a confirmed restore times out draining database work', async () => {
      withSnapshot();
      const error = 'Timed out waiting for active database work. Wait for active queries and transactions to finish, then retry.';
      restoreDatabase
        .mockResolvedValueOnce({ status: 'ok', sizeBytes: 2048, tableCount: 12 })
        .mockResolvedValueOnce({ status: 'failed', reason: 'database_restore_busy', error });
      await renderTab();
      await act(async () => { fireEvent.click(await screen.findByRole('button', { name: /Restore DB/i })); });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Restore$/i })); });

      expect(toast.error).toHaveBeenCalledWith(`The database restore was refused before changing any data. Details: ${error}`);
      expect(toast.success).not.toHaveBeenCalled();
      expect(restoreDatabase).toHaveBeenCalledTimes(2);
    });

    it.each(['preview', 'confirmation'])('keeps a lost %s response uncertain and preserves the request explanation', async (phase) => {
      withSnapshot();
      if (phase === 'confirmation') {
        restoreDatabase.mockResolvedValueOnce({ status: 'ok', sizeBytes: 2048, tableCount: 12 });
      }
      restoreDatabase.mockRejectedValueOnce(new Error('Connection closed before the response arrived.'));
      await renderTab();
      await act(async () => { fireEvent.click(await screen.findByRole('button', { name: /Restore DB/i })); });
      if (phase === 'confirmation') {
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Restore$/i })); });
      }

      expect(toast.error).toHaveBeenCalledWith(
        'Could not confirm the database restore result. Check Backup status and any recovery warning before starting another restore. Details: Connection closed before the response arrived.'
      );
      expect(toast.success).not.toHaveBeenCalled();
      expect(restoreDatabase).toHaveBeenCalledTimes(phase === 'preview' ? 1 : 2);
      expect(screen.queryByText(/Restore database\?/i)).toBeNull();
    });

    it.each([
      ['preview', { status: 'failed', error: 'Additional restore details.' }],
      ['confirmation', null],
    ])('keeps an unknown %s result uncertain', async (phase, result) => {
      withSnapshot();
      if (phase === 'confirmation') {
        restoreDatabase.mockResolvedValueOnce({ status: 'ok', sizeBytes: 2048, tableCount: 12 });
      }
      restoreDatabase.mockResolvedValueOnce(result);
      await renderTab();
      await act(async () => { fireEvent.click(await screen.findByRole('button', { name: /Restore DB/i })); });
      if (phase === 'confirmation') {
        await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Restore$/i })); });
      }

      expect(toast.error).toHaveBeenCalledWith(
        'Database restore could not be confirmed. Check Backup status and the server logs for details.'
          + (result?.error ? ` Details: ${result.error}` : '')
      );
      expect(toast.success).not.toHaveBeenCalled();
      expect(screen.queryByText(/Restore database\?/i)).toBeNull();
    });

    it('offers recovery when preview reports a pending uncertain restore', async () => {
      withSnapshot();
      const recovery = { id: '00000000-0000-4000-8000-000000000002', stage: 'replaying', snapshotId: 'snap-1' };
      restoreDatabase.mockResolvedValueOnce({
        status: 'failed', reason: 'restore_recovery_pending',
        error: 'The previous restore outcome needs recovery.', recovery,
      });
      recoverDatabaseRestore.mockResolvedValueOnce({ status: 'ok', outcome: 'rolled_back' });
      await renderTab();
      await act(async () => { fireEvent.click(await screen.findByRole('button', { name: /Restore DB/i })); });

      expect(toast.error).toHaveBeenCalledWith('The previous restore outcome needs recovery.', { duration: Infinity });
      expect(screen.queryByText(/Restore database\?/i)).toBeNull();
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Resume recovery/i })); });
      expect(recoverDatabaseRestore).toHaveBeenCalledWith(recovery.id, { silent: true });
      expect(restoreDatabase).toHaveBeenCalledTimes(1);
      expect(screen.queryByText('Database restore needs recovery')).toBeNull();
    });

    it('aborts and toasts when the dry-run reports no dump', async () => {
      withSnapshot();
      restoreDatabase.mockResolvedValue({ status: 'skipped', reason: 'no_dump' });
      await renderTab();

      await act(async () => {
        fireEvent.click(await screen.findByRole('button', { name: /Restore DB/i }));
      });

      expect(restoreDatabase).toHaveBeenCalledTimes(1); // only the dry-run
      expect(toast.error).toHaveBeenCalledWith('No DB dump in this snapshot');
      expect(screen.queryByText(/Restore database\?/i)).toBeNull();
    });

    it('aborts and reports an integrity failure before confirmation', async () => {
      withSnapshot();
      restoreDatabase.mockResolvedValue({ status: 'failed', reason: 'manifest_mismatch' });
      await renderTab();

      await act(async () => {
        fireEvent.click(await screen.findByRole('button', { name: /Restore DB/i }));
      });

      expect(restoreDatabase).toHaveBeenCalledTimes(1);
      expect(restoreDatabase).toHaveBeenCalledWith({ snapshotId: 'snap-2026-06-09', dryRun: true }, { silent: true });
      expect(toast.error).toHaveBeenCalledWith('Snapshot dump failed integrity verification');
      expect(screen.queryByText(/Restore database\?/i)).toBeNull();
    });

    // #16388: a blocked cut names the blocking ownership path and the recovery doc.
    it('shows the blocking publication path from a refused restore', async () => {
      withSnapshot();
      restoreDatabase.mockResolvedValue({ status: 'failed', reason: 'backup_snapshot_busy',
        error: 'Timed out draining asset publications for backup. Blocking publication ownership: data/backup-admission/publications/abc (uncertain, rollback failed).' });
      await renderTab();

      await act(async () => {
        fireEvent.click(await screen.findByRole('button', { name: /Restore DB/i }));
      });

      const [message] = toast.error.mock.calls.at(-1);
      expect(message).toContain('docs/BACKUP.md');
      expect(message).toContain('Details: Timed out draining asset publications for backup. Blocking publication ownership: data/backup-admission/publications/abc (uncertain');
    });

    it('explains an unreadable integrity manifest and does not open confirmation', async () => {
      withSnapshot();
      restoreDatabase.mockResolvedValue({ status: 'failed', reason: 'manifest_unreadable' });
      await renderTab();

      await act(async () => {
        fireEvent.click(await screen.findByRole('button', { name: /Restore DB/i }));
      });

      expect(restoreDatabase).toHaveBeenCalledTimes(1);
      expect(toast.error).toHaveBeenCalledWith(
        'Snapshot verification metadata could not be read. Choose another snapshot or repair the backup media before retrying.'
      );
      expect(screen.queryByText(/Restore database\?/i)).toBeNull();
    });

    // #8782: an incomplete legacy dump is refused at preview, so the operator
    // learns nothing changed instead of seeing an opaque reason code.
    it('explains an incomplete dump and does not open confirmation', async () => {
      withSnapshot();
      restoreDatabase.mockResolvedValue({
        status: 'failed', reason: 'dump_incomplete',
        error: 'The snapshot database dump is incomplete (missing table example_records). Restore was refused without changing data.',
      });
      await renderTab();

      await act(async () => {
        fireEvent.click(await screen.findByRole('button', { name: /Restore DB/i }));
      });

      expect(restoreDatabase).toHaveBeenCalledTimes(1);
      expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/incomplete.*Nothing was changed.*missing table example_records/));
      expect(screen.queryByText(/Restore database\?/i)).toBeNull();
    });
  });
});
