import { installTestHooks, renderTab } from './BackupTab.testFixtures.jsx';
import { describe, it, expect } from 'vitest';
import { screen, fireEvent, waitFor, act } from '@testing-library/react';
import { getSettings, patchSettingsSlice, getBackupStatus, triggerBackup, getBackupSnapshots, downloadBackupSnapshot, recheckFolderAccessHealth, restoreDatabase, deleteBackupSnapshot } from '../../services/apiSystem.js';
import toast from '../ui/Toast';
import socket from '../../services/socket';

installTestHooks();

describe('BackupTab', () => {
  it('replays a backup:changed that arrived during a visible snapshot load', async () => {
    getBackupSnapshots.mockResolvedValue([{ id: 'snap-old', selectionKey: 'local/snap-old' }]);
    await renderTab();
    let finishLoad;
    getBackupSnapshots.mockReturnValueOnce(new Promise((resolve) => { finishLoad = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: /^Snapshot history/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Snapshot history/i }));
    await act(async () => { socket.listeners('backup:changed').forEach(listener => listener()); });
    getBackupSnapshots.mockResolvedValue([{ id: 'snap-new', selectionKey: 'local/snap-new' }]);
    await act(async () => { finishLoad([{ id: 'snap-old', selectionKey: 'local/snap-old' }]); });
    await screen.findByRole('button', { name: 'Download snapshot snap-new' });
  });

  it('refreshes the open snapshot history on backup:changed and keeps the list if the read fails', async () => {
    getBackupSnapshots.mockResolvedValue([{ id: 'snap-old', selectionKey: 'local/snap-old' }]);
    await renderTab();
    expect(screen.getByRole('button', { name: 'Download snapshot snap-old' })).toBeEnabled();

    getBackupSnapshots.mockResolvedValue([{ id: 'snap-new', selectionKey: 'local/snap-new' }, { id: 'snap-old', selectionKey: 'local/snap-old' }]);
    await act(async () => { socket.listeners('backup:changed').forEach(listener => listener()); });
    await screen.findByRole('button', { name: 'Download snapshot snap-new' });

    getBackupSnapshots.mockRejectedValue(new Error('blip'));
    await act(async () => { socket.listeners('backup:changed').forEach(listener => listener()); });
    expect(screen.getByRole('button', { name: 'Download snapshot snap-new' })).toBeEnabled();
  });

  it('downloads a failed snapshot for salvage and allows only one snapshot download at a time', async () => {
    const snapshot = { id: 'snap-failed', source: 'local', selectionKey: 'local/snap-failed', failed: true };
    getBackupSnapshots.mockResolvedValue([snapshot, { id: 'snap-other', selectionKey: 'local/snap-other' }]);
    let finishDownload;
    downloadBackupSnapshot.mockReturnValue(new Promise((resolve) => { finishDownload = resolve; }));
    await renderTab();

    const download = screen.getByRole('button', { name: 'Download snapshot snap-failed' });
    expect(download).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Restore files from snapshot snap-failed (local)' })).toBeDisabled();
    expect(screen.getAllByRole('button', { name: /Restore DB/i })[0]).toBeDisabled();
    fireEvent.click(download);

    expect(downloadBackupSnapshot).toHaveBeenCalledWith('snap-failed', 'local');
    expect(screen.getByRole('button', { name: 'Download snapshot snap-other' })).toBeDisabled();
    await act(async () => { finishDownload({ filename: 'snapshot.tar.gz' }); });
    expect(toast.success).toHaveBeenCalledWith('Snapshot downloaded');
  });

  describe('snapshot history loading', () => {
    it('shows the macOS grant target and rechecks the snapshot inventory', async () => {
      const path = '/example/bin/node';
      const settingsUrl = 'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles';
      getBackupSnapshots.mockRejectedValueOnce(Object.assign(new Error('Denied'), {
        code: 'MACOS_ACCESS_DENIED',
        context: { fullDiskAccess: { launchedBy: 'launchd', paths: [path], settingsUrl } },
      })).mockResolvedValueOnce([{ id: 'snapshot-example' }]);
      await renderTab({ openSnapshots: false, initialHistoryOpen: true });

      expect(await screen.findByText(path)).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Open Full Disk Access settings' })).toHaveAttribute('href', settingsUrl);
      fireEvent.click(screen.getByRole('button', { name: 'Recheck' }));

      expect(await screen.findByText('snapshot-example')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Recheck' })).not.toBeInTheDocument();
      expect(getBackupSnapshots).toHaveBeenCalledTimes(2);
      expect(getBackupSnapshots).toHaveBeenLastCalledWith({ silent: true });
      expect(recheckFolderAccessHealth).toHaveBeenCalledOnce();
    });

    it.each([false, true])('loads settings before slow history with schedule enabled=%s', async (enabled) => {
      getSettings.mockResolvedValue({ backup: { destPath: '/backups', enabled, cronExpression: '0 2 * * *', retentionCount: null } });
      let finishHistory;
      getBackupSnapshots.mockReturnValue(new Promise(resolve => { finishHistory = resolve; }));
      await renderTab({ openExclusions: false, openSnapshots: false });
      expect(getBackupSnapshots).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: /^Snapshot history/i })).toHaveTextContent('Open to load');
      fireEvent.click(screen.getByRole('button', { name: /^Snapshot history/i }));
      expect(screen.getByText('Loading snapshot history')).toBeInTheDocument();
      expect(screen.queryByText(/No snapshots have been recorded/i)).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: /^Save$/i })).toBeEnabled();
      await act(async () => finishHistory([{ id: 'snap-loaded' }]));
      expect(screen.getByText('snap-loaded')).toBeInTheDocument();
    });

    it('retries a failed request and reloads history on reopening', async () => {
      getBackupSnapshots.mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValueOnce([{ id: 'snap-retried' }])
        .mockResolvedValueOnce([{ id: 'snap-reopened' }]);
      await renderTab({ openSnapshots: false });
      fireEvent.click(screen.getByRole('button', { name: /^Snapshot history/i }));
      expect(await screen.findByText(/Snapshot history is unavailable/i)).toBeInTheDocument();
      expect(screen.queryByText(/No snapshots have been recorded/i)).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(await screen.findByText('snap-retried')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /^Snapshot history/i }));
      fireEvent.click(screen.getByRole('button', { name: /^Snapshot history/i }));
      expect(await screen.findByText('snap-reopened')).toBeInTheDocument();
      expect(getBackupSnapshots).toHaveBeenCalledTimes(3);
    });

    it('does not fetch history after a backup while the disclosure is closed', async () => {
      triggerBackup.mockResolvedValue({ status: 'ok', filesChanged: 1 });
      await renderTab({ openSnapshots: false });
      await act(async () => fireEvent.click(screen.getByRole('button', { name: /Run Backup Now/i })));
      expect(getBackupSnapshots).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: /^Snapshot history/i }));
      await waitFor(() => expect(getBackupSnapshots).toHaveBeenCalledTimes(1));
    });

    it('reloads history after a save that keeps the same destination', async () => {
      getBackupSnapshots.mockResolvedValueOnce([{ id: 'snap-before-save' }])
        .mockResolvedValueOnce([{ id: 'snap-after-save' }]);
      patchSettingsSlice.mockResolvedValue({});
      await renderTab();
      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      expect(await screen.findByText('snap-after-save')).toBeInTheDocument();
    });

    it('discards history from the previous destination after a save', async () => {
      let finishOld;
      getBackupSnapshots.mockReturnValueOnce(new Promise(resolve => { finishOld = resolve; }))
        .mockResolvedValueOnce([{ id: 'snap-new-destination' }]);
      patchSettingsSlice.mockResolvedValue({});
      await renderTab({ openSnapshots: false });
      fireEvent.click(screen.getByRole('button', { name: /^Snapshot history/i }));
      fireEvent.change(screen.getByLabelText(/Destination Path/i), { target: { value: '/new-dest' } });
      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      expect(await screen.findByText('snap-new-destination')).toBeInTheDocument();
      await act(async () => finishOld([{ id: 'snap-old-destination' }]));
      expect(screen.queryByText('snap-old-destination')).not.toBeInTheDocument();
      expect(screen.getByText('snap-new-destination')).toBeInTheDocument();
    });

    it('discards a restore preview when the destination save starts', async () => {
      getBackupSnapshots.mockResolvedValue([{ id: 'snap-old' }]);
      let finishPreview;
      restoreDatabase.mockReturnValue(new Promise(resolve => { finishPreview = resolve; }));
      patchSettingsSlice.mockResolvedValue({});
      await renderTab();
      fireEvent.click(screen.getByRole('button', { name: 'Restore DB from snapshot snap-old (Current machine)' }));
      fireEvent.change(screen.getByLabelText(/Destination Path/i), { target: { value: '/new-dest' } });
      await act(async () => fireEvent.click(screen.getByRole('button', { name: /^Save$/i })));
      await act(async () => finishPreview({ status: 'ok', sizeBytes: 1, tableCount: 1 }));
      expect(screen.queryByRole('dialog', { name: 'Restore database' })).not.toBeInTheDocument();
    });

    it('refreshes again if a deletion overtakes an inventory request', async () => {
      let finishDelete;
      let finishOld;
      getBackupSnapshots.mockResolvedValueOnce([{ id: 'snap-deleted' }])
        .mockReturnValueOnce(new Promise(resolve => { finishOld = resolve; }))
        .mockResolvedValueOnce([]);
      deleteBackupSnapshot.mockReturnValue(new Promise(resolve => { finishDelete = resolve; }));
      triggerBackup.mockResolvedValue({ status: 'ok', filesChanged: 1 });
      await renderTab();
      fireEvent.click(screen.getByRole('button', { name: /Delete snapshot snap-deleted/i }));
      fireEvent.click(screen.getByRole('button', { name: /^Delete$/i }));
      fireEvent.click(screen.getByRole('button', { name: /Run Backup Now/i }));
      await act(async () => finishDelete({ deleted: true }));
      expect(await screen.findByText(/No snapshots have been recorded/i)).toBeInTheDocument();
      await act(async () => finishOld([{ id: 'snap-deleted' }]));
      expect(screen.queryByText('snap-deleted')).not.toBeInTheDocument();
      expect(getBackupSnapshots).toHaveBeenCalledTimes(3);
    });

    it('ignores an older request that resolves after a manual backup refresh', async () => {
      let finishOld;
      getBackupSnapshots.mockReturnValueOnce(new Promise(resolve => { finishOld = resolve; }))
        .mockResolvedValueOnce([{ id: 'snap-after-run' }]);
      triggerBackup.mockResolvedValue({ status: 'ok', filesChanged: 1 });
      await renderTab({ openSnapshots: false });
      fireEvent.click(screen.getByRole('button', { name: /^Snapshot history/i }));
      fireEvent.click(screen.getByRole('button', { name: /Run Backup Now/i }));
      expect(await screen.findByText('snap-after-run')).toBeInTheDocument();
      await act(async () => finishOld([{ id: 'snap-before-run' }]));
      expect(screen.queryByText('snap-before-run')).not.toBeInTheDocument();
      expect(screen.getByText('snap-after-run')).toBeInTheDocument();
    });
  });

  describe('snapshot deletion (#8334)', () => {
    it('does not delete until the confirmation modal is confirmed', async () => {
      getBackupSnapshots.mockResolvedValue([{ id: 'snap-2026-06-09' }]);
      await renderTab();

      fireEvent.click(await screen.findByRole('button', { name: /Delete snapshot snap-2026-06-09/i }));
      expect(screen.getByText(/Delete snapshot\?/i)).toBeInTheDocument();
      expect(deleteBackupSnapshot).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('button', { name: /^Cancel$/i }));
      await waitFor(() => expect(screen.queryByText(/Delete snapshot\?/i)).toBeNull());
      expect(deleteBackupSnapshot).not.toHaveBeenCalled();
    });

    it('deletes the exact source/ID pair and removes the row on confirm', async () => {
      getBackupSnapshots.mockResolvedValue([{ id: 'snap-2026-06-09', source: 'previous-machine', selectionKey: 'previous-machine/snap-2026-06-09' }]);
      deleteBackupSnapshot.mockResolvedValue({ deleted: true, snapshotId: 'snap-2026-06-09', source: 'previous-machine' });
      await renderTab();

      fireEvent.click(await screen.findByRole('button', { name: /Delete snapshot snap-2026-06-09/i }));
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Delete$/i }));
      });

      expect(deleteBackupSnapshot).toHaveBeenCalledWith('snap-2026-06-09', 'previous-machine', { silent: true });
      expect(toast.success).toHaveBeenCalledWith('Deleted snapshot snap-2026-06-09');
      await waitFor(() => expect(screen.queryByText('snap-2026-06-09')).not.toBeInTheDocument());
    });

    it('toasts an error and keeps the row when deletion fails', async () => {
      getBackupSnapshots.mockResolvedValue([{ id: 'snap-2026-06-09' }]);
      deleteBackupSnapshot.mockResolvedValue({ deleted: false });
      await renderTab();

      fireEvent.click(await screen.findByRole('button', { name: /Delete snapshot snap-2026-06-09/i }));
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Delete$/i }));
      });

      expect(toast.error).toHaveBeenCalledWith('Failed to delete snapshot');
      expect(screen.getByText('snap-2026-06-09')).toBeInTheDocument();
    });

    it('labels an interrupted snapshot and keeps it deletable but not restorable', async () => {
      getBackupSnapshots.mockResolvedValue([{ id: 'snap-interrupted', failed: true, interrupted: true }]);
      await renderTab();

      expect(await screen.findByText('Interrupted')).toBeInTheDocument();
      expect(screen.queryByText('Backup failed — download only')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Restore DB/i })).toBeDisabled();
      expect(screen.getByRole('button', { name: /Delete snapshot snap-interrupted/i })).toBeEnabled();
    });

    it('refreshes a failed deletion and offers retry for the pending snapshot', async () => {
      const snapshot = { id: 'snap-pending' };
      getBackupSnapshots.mockResolvedValueOnce([snapshot])
        .mockResolvedValueOnce([{ ...snapshot, interrupted: true, deletionPending: true }]);
      deleteBackupSnapshot.mockRejectedValueOnce(Object.assign(new Error('Backup snapshot deletion failed (EIO)'), {
        code: 'BACKUP_SNAPSHOT_DELETE_FAILED',
      }));
      await renderTab();
      const remove = await screen.findByRole('button', { name: /Delete snapshot snap-pending/i });
      fireEvent.click(remove);
      fireEvent.click(screen.getByRole('button', { name: /^Delete$/i }));

      expect(await screen.findByText('Deletion pending')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Restore DB from snapshot snap-pending (Current machine)' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Rehearse restore for snapshot snap-pending (Current machine)' })).toBeDisabled();
      expect(screen.getByTitle('Retry snapshot deletion')).toBeEnabled();
    });

    it('disables delete for a snapshot still being written', async () => {
      getBackupSnapshots.mockResolvedValue([{ id: 'snap-incomplete', incomplete: true }]);
      await renderTab();

      expect(await screen.findByRole('button', { name: /Delete snapshot snap-incomplete/i })).toBeDisabled();
    });
  });

  describe('status and snapshot load failures', () => {
    it('recovers health and snapshots after a successful backup while waiting for the exclusion catalog', async () => {
      let finishStatusRefresh;
      getBackupStatus.mockRejectedValueOnce(new Error('offline'))
        .mockImplementationOnce(() => new Promise(resolve => { finishStatusRefresh = resolve; }));
      getBackupSnapshots.mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValueOnce([{ id: 'snap-recovered' }]);
      triggerBackup.mockResolvedValue({ status: 'ok', filesChanged: 1, pgBackup: { status: 'ok', sizeBytes: 1024, tableCount: 7 } });
      await renderTab();

      expect(screen.getByText(/Backup status unavailable/i)).toBeInTheDocument();
      expect(screen.getByText(/Snapshot history is unavailable/i)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /Run Backup Now/i }));

      expect(await screen.findByText('snap-recovered')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /Restore DB/i })).toBeEnabled();
      expect(screen.getByText(/7 tables/i)).toBeInTheDocument();
      expect(screen.queryByText(/Backup status unavailable/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/Snapshot history is unavailable/i)).not.toBeInTheDocument();
      expect(screen.getByText(/Backup exclusion details are unavailable/i)).toBeInTheDocument();
      expect(screen.queryByLabelText(/Additional Exclude Paths/i)).not.toBeInTheDocument();

      await act(async () => finishStatusRefresh({ defaultExcludes: [{ path: '/example-cache/', reason: 'Generated cache', overridable: true }] }));

      expect(screen.queryByText(/Backup exclusion details are unavailable/i)).not.toBeInTheDocument();
      expect(screen.getByLabelText(/Additional Exclude Paths/i)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /Default exclusions/i }));
      expect(screen.getByRole('switch', { name: 'Disable default exclusion /example-cache/' })).toBeInTheDocument();
    });

    it('shows unavailable backup status instead of an empty exclusion state', async () => {
      getBackupStatus.mockRejectedValue(new Error('offline'));
      await renderTab({ openExclusions: false, openSnapshots: false });

      expect(screen.getByText(/Backup status unavailable — reload to retry/i)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /^Exclusions/i })).toHaveTextContent('Unavailable');

      fireEvent.click(screen.getByRole('button', { name: /^Exclusions/i }));
      expect(screen.getByText(/Backup exclusion details are unavailable/i)).toBeInTheDocument();
      expect(screen.queryByText(/0 active patterns/i)).not.toBeInTheDocument();
    });

    it('shows unavailable snapshot history instead of an empty list', async () => {
      getBackupSnapshots.mockRejectedValue(new Error('offline'));
      await renderTab({ openExclusions: false, openSnapshots: false });

      expect(screen.getByRole('button', { name: /^Snapshot history/i })).toHaveTextContent('Open to load');
      fireEvent.click(screen.getByRole('button', { name: /^Snapshot history/i }));
      expect(await screen.findByText(/Snapshot history is unavailable/i)).toBeInTheDocument();
      expect(screen.queryByText(/No snapshots yet/i)).not.toBeInTheDocument();
    });
  });
});
