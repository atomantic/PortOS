import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { createMemoryRouter, MemoryRouter, RouterProvider } from '../../lib/router/index.js';

vi.mock('../../services/apiSystem.js', () => ({
  getSettings: vi.fn(),
  patchSettingsSlice: vi.fn(),
  getBackupStatus: vi.fn(),
  triggerBackup: vi.fn(),
  getBackupSnapshots: vi.fn(),
  downloadBackupSnapshot: vi.fn(),
  recheckFolderAccessHealth: vi.fn().mockResolvedValue(undefined),
  restoreBackup: vi.fn(),
  restoreDatabase: vi.fn(),
  recoverDatabaseRestore: vi.fn(),
  deleteBackupSnapshot: vi.fn(),
  backupRehearsalUrl: vi.fn(() => '/api/backup/snapshots/snap-example/rehearse'),
  cancelBackupRehearsal: vi.fn(),
}));
vi.mock('../../services/apiScaffold.js', () => ({
  getDirectories: vi.fn(),
}));
// The real `toast` is a callable function with `.success`/`.error`/`.warning`
// attached — the component calls the bare form (`toast('Backup already
// running')`) as well as the namespaced ones. Mock it faithfully so a future
// test of those bare-call paths doesn't trip over a non-callable stub.
vi.mock('../ui/Toast');

import {
  getSettings,
  patchSettingsSlice,
  getBackupStatus,
  triggerBackup,
  getBackupSnapshots,
  downloadBackupSnapshot,
  recheckFolderAccessHealth,
  restoreBackup,
  restoreDatabase,
  recoverDatabaseRestore,
  deleteBackupSnapshot,
  backupRehearsalUrl,
  cancelBackupRehearsal,
} from '../../services/apiSystem.js';
import toast from '../ui/Toast';
import socket from '../../services/socket';
import { BackupTab } from './BackupTab';

beforeEach(() => {
  vi.clearAllMocks();
  // Sensible defaults — individual tests override as needed.
  getSettings.mockResolvedValue({ backup: { destPath: '/backups', enabled: false, cronExpression: '0 2 * * *', excludePaths: [], disabledDefaultExcludes: [], retentionCount: null } });
  getBackupStatus.mockResolvedValue({ status: 'never', defaultExcludes: [], pgBackup: null });
  getBackupSnapshots.mockResolvedValue([]);
});

// Render and wait for the loading spinner to clear (the Save button only
// appears post-load).
const renderTab = async ({ openExclusions = true, openSnapshots = true, initialHistoryOpen = false } = {}) => {
  render(<BackupTab initialHistoryOpen={initialHistoryOpen} />, { wrapper: MemoryRouter });
  await waitFor(() => expect(screen.getByRole('button', { name: /^Save$/i })).toBeTruthy());
  if (openExclusions) {
    fireEvent.click(screen.getByRole('button', { name: /^Exclusions/i }));
  }
  if (openSnapshots) {
    fireEvent.click(screen.getByRole('button', { name: /^Snapshot history/i }));
    await waitFor(() => expect(screen.queryByText('Loading snapshot history')).not.toBeInTheDocument());
  }
};

describe('BackupTab', () => {
  it('shows midnight as the default even when the saved schedule runs at a different time', async () => {
    await renderTab({ openExclusions: false, openSnapshots: false });
    expect(screen.getByText('Default schedule at 00:00. Times use the configured timezone.')).toBeVisible();
  });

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
    expect(screen.getAllByRole('button', { name: 'Restore files' })[0]).toBeDisabled();
    expect(screen.getAllByRole('button', { name: /Restore DB/i })[0]).toBeDisabled();
    fireEvent.click(download);

    expect(downloadBackupSnapshot).toHaveBeenCalledWith('snap-failed', 'local');
    expect(screen.getByRole('button', { name: 'Download snapshot snap-other' })).toBeDisabled();
    await act(async () => { finishDownload({ filename: 'snapshot.tar.gz' }); });
    expect(toast.success).toHaveBeenCalledWith('Snapshot downloaded');
  });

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

    const restoreDb = screen.getAllByRole('button', { name: 'Restore DB' });
    const save = screen.getByRole('button', { name: 'Save' });
    const legacyRow = screen.getByText('Source: Legacy').closest('li');
    fireEvent.click(within(legacyRow).getByRole('button', { name: 'Restore files' }));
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

    await act(async () => { finishRestore({ changedFiles: ['brain/example.json'] }); });
    expect(toast.success).toHaveBeenCalledWith('File restore complete — 1 file(s) restored');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('discards a file preview when cancelled and refreshes the history for a deferred backup change', async () => {
    getBackupSnapshots.mockResolvedValue([{ id: 'snap-old', selectionKey: 'local/snap-old' }]);
    restoreBackup.mockResolvedValueOnce({ changedFiles: ['settings.json'] });
    await renderTab();
    fireEvent.click(screen.getByRole('button', { name: 'Restore files' }));
    const dialog = within(screen.getByRole('dialog'));
    fireEvent.click(dialog.getByRole('button', { name: 'Preview changes' }));
    await dialog.findByRole('button', { name: 'Restore 1 file(s)' });

    getBackupSnapshots.mockResolvedValue([{ id: 'snap-new', selectionKey: 'local/snap-new' }]);
    await act(async () => { socket.listeners('backup:changed').forEach(listener => listener()); });
    expect(getBackupSnapshots).toHaveBeenCalledTimes(1);
    fireEvent.click(dialog.getByRole('button', { name: 'Cancel' }));
    await screen.findByRole('button', { name: 'Download snapshot snap-new' });
    fireEvent.click(screen.getByRole('button', { name: 'Restore files' }));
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
      fireEvent.click(screen.getByRole('button', { name: 'Rehearse restore' }));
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


  describe('task-first workspace', () => {
    it('keeps the saved schedule summary separate from an unsaved draft', async () => {
      await renderTab({ openExclusions: false, openSnapshots: false });

      const savedSchedule = screen.getByRole('heading', { name: 'Saved schedule' }).parentElement;
      expect(within(savedSchedule).getByText('Scheduled backups are off')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('switch', { name: 'Scheduled backups' }));

      expect(within(savedSchedule).getByText('Scheduled backups are off')).toBeInTheDocument();
    });

    it('keeps exclusions and snapshot history behind named disclosures', async () => {
      getBackupSnapshots.mockResolvedValue([{ id: 'snap-hidden' }]);
      await renderTab({ openExclusions: false, openSnapshots: false });

      const exclusions = screen.getByRole('button', { name: /^Exclusions/i });
      const snapshots = screen.getByRole('button', { name: /^Snapshot history/i });
      expect(exclusions).toHaveAttribute('aria-expanded', 'false');
      expect(snapshots).toHaveAttribute('aria-expanded', 'false');
      expect(screen.queryByLabelText(/Additional Exclude Paths/i)).not.toBeInTheDocument();
      expect(screen.queryByText('snap-hidden')).not.toBeInTheDocument();

      const content = screen.getByTestId('backup-settings-workspace').textContent;
      expect(content.indexOf('Backup health')).toBeLessThan(content.indexOf('Run Backup Now'));
      expect(content.indexOf('Run Backup Now')).toBeLessThan(content.indexOf('Exclusions'));
      expect(content.indexOf('Exclusions')).toBeLessThan(content.indexOf('Snapshot history'));
      expect(screen.getByRole('button', { name: /^Save$/i }).parentElement).toHaveClass('sticky', 'top-0');
      expect(screen.getByRole('button', { name: /^Save$/i }).parentElement).not.toHaveClass('bottom-0');

      fireEvent.click(exclusions);
      expect(screen.getByLabelText(/Additional Exclude Paths/i)).toBeInTheDocument();
      fireEvent.click(snapshots);
      expect(await screen.findByText('snap-hidden')).toBeInTheDocument();
    });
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
      fireEvent.click(screen.getByRole('button', { name: 'Restore DB' }));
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

  describe('settings save flow', () => {
    it('persists the destination path and toasts success', async () => {
      patchSettingsSlice.mockResolvedValue({});
      await renderTab();

      const input = screen.getByLabelText(/Destination Path/i);
      fireEvent.change(input, { target: { value: '/new/dest' } });

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      });

      expect(patchSettingsSlice).toHaveBeenCalledWith('backup', {
        destPath: '/new/dest',
        enabled: false,
        cronExpression: '0 2 * * *',
        retentionCount: null,
        excludePaths: [],
        disabledDefaultExcludes: [],
      }, { silent: true });
      expect(toast.success).toHaveBeenCalledWith('Settings saved');
    });

    it('asks before navigating away with an unsaved edit and discards on confirm', async () => {
      const router = createMemoryRouter([
        { path: '/settings/backup', element: <BackupTab /> },
        { path: '/elsewhere', element: <div>Elsewhere</div> },
      ], { initialEntries: ['/settings/backup'] });
      render(<RouterProvider router={router} />);
      fireEvent.change(await screen.findByLabelText(/Destination Path/i), { target: { value: '/new/dest' } });
      await act(async () => { await router.navigate('/elsewhere'); });
      expect(screen.getByText('Discard your unsaved backup settings?')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
      await screen.findByText('Elsewhere');
    });

    it('toasts an error when the save fails', async () => {
      patchSettingsSlice.mockRejectedValue(new Error('disk full'));
      await renderTab();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      });

      expect(toast.error).toHaveBeenCalledWith('Failed to save settings: disk full Check the connection and try again.');
    });
  });

  describe('retention control (#8334)', () => {
    it('saves a numeric retentionCount typed into the field', async () => {
      getSettings.mockResolvedValue({
        backup: { destPath: '/backups', enabled: false, cronExpression: '0 2 * * *', retentionCount: 30, excludePaths: [], disabledDefaultExcludes: [] },
      });
      patchSettingsSlice.mockResolvedValue({});
      await renderTab({ openExclusions: false, openSnapshots: false });

      const input = screen.getByLabelText(/Retention \(snapshots kept on this machine\)/i);
      expect(input).not.toBeDisabled();
      fireEvent.change(input, { target: { value: '14' } });

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      });

      expect(patchSettingsSlice).toHaveBeenCalledWith(
        'backup',
        expect.objectContaining({ retentionCount: 14 }),
        { silent: true }
      );
    });

    // Regression: a controlled `value` bound straight to the clamped number
    // snapped back to the old digits the instant the field was cleared
    // (parseInt('') is NaN), so a user could never select-all and retype.
    it('lets the field go empty mid-edit without snapping back to the old value', async () => {
      getSettings.mockResolvedValue({
        backup: { destPath: '/backups', enabled: false, cronExpression: '0 2 * * *', retentionCount: 30, excludePaths: [], disabledDefaultExcludes: [] },
      });
      await renderTab({ openExclusions: false, openSnapshots: false });

      const input = screen.getByLabelText(/Retention \(snapshots kept on this machine\)/i);
      expect(input.value).toBe('30');

      fireEvent.change(input, { target: { value: '' } });
      expect(input.value).toBe('');

      fireEvent.change(input, { target: { value: '9' } });
      expect(input.value).toBe('9');

      // Blurring with an empty field reconciles the display back to the last
      // committed (valid) value rather than leaving it blank.
      fireEvent.change(input, { target: { value: '' } });
      fireEvent.blur(input);
      expect(input.value).toBe('9');
    });

    it('toggling Unlimited clears the field and saves retentionCount: null', async () => {
      getSettings.mockResolvedValue({
        backup: { destPath: '/backups', enabled: false, cronExpression: '0 2 * * *', retentionCount: 30, excludePaths: [], disabledDefaultExcludes: [] },
      });
      patchSettingsSlice.mockResolvedValue({});
      await renderTab({ openExclusions: false, openSnapshots: false });

      const input = screen.getByLabelText(/Retention \(snapshots kept on this machine\)/i);
      expect(input.value).toBe('30');

      fireEvent.click(screen.getByRole('switch', { name: 'Unlimited retention' }));
      expect(input).toBeDisabled();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      });

      expect(patchSettingsSlice).toHaveBeenCalledWith(
        'backup',
        expect.objectContaining({ retentionCount: null }),
        { silent: true }
      );
    });

    it('refuses to render the form when retentionCount is not projected', async () => {
      getSettings.mockResolvedValue({
        backup: { destPath: '/backups', enabled: false, cronExpression: '0 2 * * *', excludePaths: [], disabledDefaultExcludes: [] },
      });
      render(<BackupTab />, { wrapper: MemoryRouter });
      await waitFor(() => expect(screen.getByText(/Could not load backup settings/i)).toBeTruthy());
      getSettings.mockResolvedValue({ backup: { destPath: '/backups', enabled: false, cronExpression: '0 2 * * *', excludePaths: [], disabledDefaultExcludes: [], retentionCount: null } });
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(await screen.findByRole('button', { name: /^Save$/i })).toBeInTheDocument();
    });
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

      const restores = screen.getAllByRole('button', { name: 'Restore DB' });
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
        const restoreButtons = await screen.findAllByRole('button', { name: /Restore DB/i });
        fireEvent.click(restoreButtons.at(-1));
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
      expect(screen.getByRole('button', { name: 'Restore DB' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Rehearse restore' })).toBeDisabled();
      expect(screen.getByTitle('Retry snapshot deletion')).toBeEnabled();
    });

    it('disables delete for a snapshot still being written', async () => {
      getBackupSnapshots.mockResolvedValue([{ id: 'snap-incomplete', incomplete: true }]);
      await renderTab();

      expect(await screen.findByRole('button', { name: /Delete snapshot snap-incomplete/i })).toBeDisabled();
    });
  });

  describe('Run Now gating (saved state)', () => {
    // The AGENTS.md invariant: "Run Now must gate on saved state, not the form
    // input." `canRun` keys off `savedDestPath` + `dirty`, never the live input.
    it('disables Run Backup Now when no destination is saved', async () => {
      getSettings.mockResolvedValue({ backup: { destPath: '', enabled: false, cronExpression: '0 2 * * *', excludePaths: [], disabledDefaultExcludes: [], retentionCount: null } });
      await renderTab();

      const runBtn = screen.getByRole('button', { name: /Run Backup Now/i });
      expect(runBtn.disabled).toBe(true);
      expect(runBtn.title).toMatch(/Configure and save a destination path first/i);
      const reason = screen.getByText(/Configure and save a destination path first/i);
      expect(runBtn.getAttribute('aria-describedby')).toBe(reason.id);
    });

    it('disables Run Backup Now while the destination is edited-but-unsaved (dirty)', async () => {
      getSettings.mockResolvedValue({ backup: { destPath: '/backups', enabled: false, cronExpression: '0 2 * * *', excludePaths: [], disabledDefaultExcludes: [], retentionCount: null } });
      await renderTab();

      // Enabled at rest with a saved destination.
      expect(screen.getByRole('button', { name: /Run Backup Now/i }).disabled).toBe(false);

      // Editing the field makes it dirty — the action must lock until saved,
      // because the server reads the saved value, not this in-memory one.
      fireEvent.change(screen.getByLabelText(/Destination Path/i), { target: { value: '/backups/edited' } });

      const runBtn = screen.getByRole('button', { name: /Run Backup Now/i });
      expect(runBtn.disabled).toBe(true);
      expect(runBtn.title).toMatch(/Save your changes before running/i);
      const reason = screen.getByText(/Run Backup Now uses saved settings/i);
      expect(runBtn.getAttribute('aria-describedby')).toBe(reason.id);
    });

    it('re-enables Run Backup Now once the edited destination is saved', async () => {
      getSettings.mockResolvedValue({ backup: { destPath: '/backups', enabled: false, cronExpression: '0 2 * * *', excludePaths: [], disabledDefaultExcludes: [], retentionCount: null } });
      patchSettingsSlice.mockResolvedValue({});
      await renderTab();

      fireEvent.change(screen.getByLabelText(/Destination Path/i), { target: { value: '/backups/edited' } });
      expect(screen.getByRole('button', { name: /Run Backup Now/i }).disabled).toBe(true);

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      });

      // Save advances savedDestPath to the new value, clearing dirty → enabled.
      const runBtn = screen.getByRole('button', { name: /Run Backup Now/i });
      expect(runBtn.disabled).toBe(false);
      expect(runBtn.hasAttribute('aria-describedby')).toBe(false);
      expect(screen.queryByText(/Run Backup Now uses saved settings/i)).toBeNull();
    });

    it('disables Run Backup Now while a save is in flight (not just when dirty)', async () => {
      getSettings.mockResolvedValue({ backup: { destPath: '/backups', enabled: false, cronExpression: '0 2 * * *', excludePaths: [], disabledDefaultExcludes: [], retentionCount: null } });
      // Hold the save pending so we can observe the in-flight window. The
      // invariant is "disable while dirty *or* a save is in flight" — the
      // pending save (not dirtiness) is what must keep the action locked here.
      let resolveSave;
      patchSettingsSlice.mockReturnValue(new Promise((res) => { resolveSave = res; }));
      await renderTab();

      // Clean + saved → enabled at rest.
      expect(screen.getByRole('button', { name: /Run Backup Now/i }).disabled).toBe(false);

      // Fire Save without awaiting — it stays pending.
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      });

      const runBtn = screen.getByRole('button', { name: /Run Backup Now/i });
      expect(runBtn.disabled).toBe(true);
      expect(runBtn.title).toMatch(/Waiting for save to finish/i);
      const reason = screen.getByText(/Waiting for save to finish/i);
      expect(runBtn.getAttribute('aria-describedby')).toBe(reason.id);

      // Let the save settle → unlock.
      await act(async () => { resolveSave({}); });
      expect(screen.getByRole('button', { name: /Run Backup Now/i }).disabled).toBe(false);
      expect(screen.queryByText(/Waiting for save to finish/i)).toBeNull();
    });

    it('explains that a first destination save is in flight', async () => {
      getSettings.mockResolvedValue({ backup: { destPath: '', enabled: false, cronExpression: '0 2 * * *', excludePaths: [], disabledDefaultExcludes: [], retentionCount: null } });
      let resolveSave;
      patchSettingsSlice.mockReturnValue(new Promise((resolve) => { resolveSave = resolve; }));
      await renderTab();

      fireEvent.change(screen.getByLabelText(/Destination Path/i), { target: { value: '/backups' } });
      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

      const runBtn = screen.getByRole('button', { name: /Run Backup Now/i });
      const reason = screen.getByText(/Waiting for save to finish/i);
      expect(runBtn.getAttribute('aria-describedby')).toBe(reason.id);

      await act(async () => { resolveSave({}); });
    });

    it('explains that clearing a saved destination is in flight', async () => {
      let resolveSave;
      patchSettingsSlice.mockReturnValue(new Promise((resolve) => { resolveSave = resolve; }));
      await renderTab();

      fireEvent.change(screen.getByLabelText(/Destination Path/i), { target: { value: '' } });
      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

      expect(screen.getByText(/Waiting for save to finish/i)).toBeTruthy();

      await act(async () => { resolveSave({}); });
    });

    // `enabled` and `cronExpression` are saved by the same PATCH as destPath, so
    // they belong in the dirty check too — otherwise a user flips the schedule
    // and Run Backup Now stays live against the stale saved value.
    it('disables Run Backup Now while the Enabled toggle is edited-but-unsaved', async () => {
      await renderTab();
      expect(screen.getByRole('button', { name: /Run Backup Now/i }).disabled).toBe(false);

      fireEvent.click(screen.getByRole('switch', { name: /Scheduled backups/i }));

      const runBtn = screen.getByRole('button', { name: /Run Backup Now/i });
      expect(runBtn.disabled).toBe(true);
      expect(runBtn.title).toMatch(/Save your changes before running/i);
    });

    it('disables Run Backup Now while the cron schedule is edited-but-unsaved', async () => {
      patchSettingsSlice.mockResolvedValue({});
      await renderTab();

      fireEvent.change(screen.getByLabelText(/Schedule \(cron\)/i), { target: { value: '30 3 * * *' } });
      expect(screen.getByRole('button', { name: /Run Backup Now/i }).disabled).toBe(true);

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      });

      expect(screen.getByRole('button', { name: /Run Backup Now/i }).disabled).toBe(false);
    });
  });

  describe('action bar + default-exclusions disclosure', () => {
    const EXCLUDES = [
      { path: '/cache', reason: 'Regenerable cache', overridable: false },
      { path: '/models', reason: 'Large re-downloadable assets', overridable: true },
    ];

    it('surfaces an unsaved-changes hint next to Save and clears it on save', async () => {
      patchSettingsSlice.mockResolvedValue({});
      await renderTab();
      expect(screen.queryByText(/Unsaved changes/i)).toBeNull();

      fireEvent.change(screen.getByLabelText(/Destination Path/i), { target: { value: '/backups/edited' } });
      expect(screen.getByText(/Unsaved changes/i)).toBeTruthy();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));
      });
      expect(screen.queryByText(/Unsaved changes/i)).toBeNull();
    });

    it('opens the effective rules and optional controls from the coverage note', async () => {
      const renderPath = '/music-video/*/blender/renders/';
      getBackupStatus.mockResolvedValue({ status: 'never', defaultExcludes: [
        { path: renderPath, reason: 'Blender film renders', overridable: true },
        { path: '/browser-profile/', reason: 'Browser cache', overridable: false },
      ] });
      getSettings.mockResolvedValue({ backup: { destPath: '/backups', enabled: false, cronExpression: '0 2 * * *', retentionCount: null, excludePaths: ['/custom/'], disabledDefaultExcludes: [] } });
      await renderTab({ openExclusions: false, openSnapshots: false });

      expect(screen.getByText(/not your whole installation or Mac/i)).toBeInTheDocument();
      expect(screen.getByText(/even disabling every optional exclusion does not make a complete backup/i)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Review backup exclusions' }));

      const exclusions = screen.getByRole('button', { name: /^Exclusions/i });
      expect(exclusions).toHaveFocus();
      expect(exclusions).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByRole('button', { name: /Default exclusions/i })).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByRole('button', { name: /Effective exclude list/i })).toHaveAttribute('aria-expanded', 'true');
      expect(screen.getByText('Optional ·')).toBeInTheDocument();
      expect(screen.getByText('Always excluded ·')).toBeInTheDocument();
      expect(screen.getByLabelText('Additional Exclude Paths')).toBeInTheDocument();
      const effectivePanel = document.getElementById(screen.getByRole('button', { name: /Effective exclude list/i }).getAttribute('aria-controls'));
      expect(within(effectivePanel).getByText(renderPath)).toBeInTheDocument();
      expect(within(effectivePanel).getByText('/custom/')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('switch', { name: `Disable default exclusion ${renderPath}` }));
      expect(within(effectivePanel).queryByText(renderPath)).not.toBeInTheDocument();
      expect(within(effectivePanel).getByText('/browser-profile/')).toBeInTheDocument();
      expect(within(effectivePanel).getByText('/custom/')).toBeInTheDocument();
      expect(getBackupSnapshots).not.toHaveBeenCalled();
    });

    it('opens the unavailable state when exclusions cannot load', async () => {
      getBackupStatus.mockRejectedValue(new Error('offline'));
      await renderTab({ openExclusions: false, openSnapshots: false });
      fireEvent.click(screen.getByRole('button', { name: 'Review backup exclusions' }));
      expect(screen.getByRole('button', { name: /^Exclusions/i })).toHaveFocus();
      expect(screen.getByText(/Backup exclusion details are unavailable/i)).toBeInTheDocument();
      expect(screen.queryByLabelText('Additional Exclude Paths')).not.toBeInTheDocument();
    });

    it('collapses the default-exclusions catalog behind a disclosure summarizing the count', async () => {
      getBackupStatus.mockResolvedValue({ status: 'never', defaultExcludes: EXCLUDES, pgBackup: null });
      await renderTab();

      const disclosure = screen.getByRole('button', { name: /Default exclusions/i });
      expect(disclosure.getAttribute('aria-expanded')).toBe('false');
      expect(disclosure.textContent).toMatch(/2 enabled, 0 disabled/);
      // Collapsed: the per-path rows (and their toggles) are not in the DOM, so
      // the tab's actionable content isn't pushed below the fold.
      expect(screen.queryByRole('switch', { name: /Disable default exclusion \/models/i })).toBeNull();

      fireEvent.click(disclosure);
      expect(disclosure.getAttribute('aria-expanded')).toBe('true');
      expect(screen.getByRole('switch', { name: /Disable default exclusion \/models/i })).toBeTruthy();
    });

    it('names each custom exclusion removal button and removes the selected path', async () => {
      getSettings.mockResolvedValue({
        backup: { destPath: '/backups', enabled: false, cronExpression: '0 2 * * *', retentionCount: null, excludePaths: ['/first/', '/second/'] },
      });
      await renderTab();

      const first = screen.getByRole('button', { name: 'Remove exclude path /first/' });
      const second = screen.getByRole('button', { name: 'Remove exclude path /second/' });
      expect(first).toHaveAttribute('type', 'button');
      expect(second).toHaveAttribute('type', 'button');
      fireEvent.click(first);
      expect(screen.queryByRole('button', { name: 'Remove exclude path /first/' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Remove exclude path /second/' })).toBeInTheDocument();
    });

    // #7241: a bare directory name is an rsync any-depth filter, so the chip has
    // to show the anchored form the server will actually run — otherwise the user
    // discovers what `cache/` really matched at restore time.
    it('anchors a newly added exclude and shows the effective rsync filter list', async () => {
      getBackupStatus.mockResolvedValue({ status: 'never', defaultExcludes: EXCLUDES, pgBackup: null });
      await renderTab();

      fireEvent.change(screen.getByLabelText('Additional Exclude Paths'), { target: { value: 'cache/' } });
      fireEvent.click(screen.getByLabelText('Add exclude path'));
      expect(screen.getByText('/cache/')).toBeTruthy();
      expect(screen.queryByText('cache/')).toBeNull();

      // A wildcard-led pattern is the deliberate any-depth escape hatch and is
      // left exactly as typed.
      fireEvent.change(screen.getByLabelText('Additional Exclude Paths'), { target: { value: '**/raw/' } });
      fireEvent.click(screen.getByLabelText('Add exclude path'));
      expect(screen.getByText('**/raw/')).toBeTruthy();

      // The effective list is the defaults plus those two, collapsed until asked
      // for so it can't push the action bar below the fold.
      const disclosure = screen.getByRole('button', { name: /Effective exclude list/i });
      expect(disclosure.getAttribute('aria-expanded')).toBe('false');
      expect(disclosure.textContent).toMatch(/4 rsync patterns/);
      fireEvent.click(disclosure);
      for (const pattern of ['/cache', '/models', '/cache/', '**/raw/']) {
        expect(screen.getAllByText(pattern).length).toBeGreaterThan(0);
      }
    });

    it('refuses an exclude pattern that would escape the data root', async () => {
      getBackupStatus.mockResolvedValue({ status: 'never', defaultExcludes: [], pgBackup: null });
      await renderTab();

      fireEvent.change(screen.getByLabelText('Additional Exclude Paths'), { target: { value: '../../etc' } });
      // The server rejects this at the settings boundary; the button stays
      // disabled so the user never gets a chip that cannot be saved.
      expect(screen.getByLabelText('Add exclude path').disabled).toBe(true);
      fireEvent.click(screen.getByLabelText('Add exclude path'));
      expect(screen.queryByText('../../etc')).toBeNull();
    });

    // Regression: wildcard rules must survive edits and reload without the UI
    // promising that disabling a default includes the matching files.
    it('preserves independent custom rules through default toggles, save, and reload', async () => {
      const checkpointPath = '/training-runs/**/checkpoints/';
      const custom = ['*.safetensors', '/lo*/', 'loras/'];
      const backup = { destPath: '/backups', enabled: false, cronExpression: '0 2 * * *', retentionCount: null, excludePaths: custom, disabledDefaultExcludes: [checkpointPath, '/cache'] };
      getSettings.mockResolvedValue({ backup });
      getBackupStatus.mockResolvedValue({ defaultExcludes: [EXCLUDES[0], { path: checkpointPath, reason: 'Intermediate LoRA checkpoints', overridable: true }] });
      patchSettingsSlice.mockImplementation(async (_slice, partial) => { getSettings.mockResolvedValue({ backup: partial }); return {}; });
      await renderTab();

      expect(screen.getByText(/Additional rules still apply/)).toBeTruthy();
      expect(screen.getByRole('button', { name: /Default exclusions/ }).textContent).toMatch(/1 enabled, 1 disabled/);
      fireEvent.click(screen.getByRole('button', { name: /Default exclusions/ }));
      const toggle = screen.getByRole('switch', { name: `Disable default exclusion ${checkpointPath}` });
      expect(toggle.getAttribute('aria-checked')).toBe('true');
      expect(screen.getByText('(Default exclusion disabled)')).toBeTruthy();
      expect(screen.queryByText(/re-included|\(included\)|paths? skipped/)).toBeNull();
      expect(screen.queryByRole('switch', { name: /default exclusion \/cache/ })).toBeNull();
      expect(screen.getByTitle('Fixed default exclusion — always enabled')).toBeTruthy();

      fireEvent.click(toggle);
      expect(toggle.getAttribute('aria-checked')).toBe('false');
      fireEvent.click(toggle);
      expect(toggle.getAttribute('aria-checked')).toBe('true');
      for (const pattern of custom) expect(screen.getByText(pattern)).toBeTruthy();

      // Broader patterns used to be rejected by the prefix approximation.
      fireEvent.change(screen.getByLabelText('Additional Exclude Paths'), { target: { value: 'loras/**' } });
      fireEvent.click(screen.getByLabelText('Add exclude path'));
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Save$/ })); });
      // Anchored on the way in (#7241): `loras/**` is a path, not a wildcard-led
      // any-depth pattern, so it becomes `/loras/**`.
      expect(patchSettingsSlice).toHaveBeenLastCalledWith('backup', { ...backup, disabledDefaultExcludes: ['/cache', checkpointPath], excludePaths: [...custom, '/loras/**'] }, { silent: true });
      expect(toast.error).not.toHaveBeenCalled();

      cleanup();
      await renderTab();
      for (const pattern of [...custom, '/loras/**']) expect(screen.getByText(pattern)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: /Default exclusions/ }));
      expect(screen.getByRole('switch', { name: `Disable default exclusion ${checkpointPath}` }).getAttribute('aria-checked')).toBe('true');
      expect(screen.getByText('(Default exclusion disabled)')).toBeTruthy();
      expect(screen.getByText(/Disabling a default does not guarantee/)).toBeTruthy();
    });
  });

  describe('Run Now — backup-already-running skip path', () => {
    it('uses Running… alone while a backup is in flight', async () => {
      let resolveRun;
      triggerBackup.mockReturnValue(new Promise((resolve) => { resolveRun = resolve; }));
      await renderTab();

      fireEvent.click(screen.getByRole('button', { name: /Run Backup Now/i }));

      const runBtn = await screen.findByRole('button', { name: /Running…/i });
      expect(runBtn.hasAttribute('aria-describedby')).toBe(false);
      expect(document.getElementById('backup-run-disabled-reason').textContent).toBe('');

      fireEvent.change(screen.getByLabelText(/Destination Path/i), { target: { value: '/backups/edited' } });
      expect(screen.getByText('Unsaved changes')).toBeTruthy();

      await act(async () => { resolveRun({ skipped: true }); });
    });

    it('keeps the configure-first reason during an empty no-op save', async () => {
      getSettings.mockResolvedValue({ backup: { destPath: '', enabled: false, cronExpression: '0 2 * * *', excludePaths: [], disabledDefaultExcludes: [], retentionCount: null } });
      let resolveSave;
      patchSettingsSlice.mockReturnValue(new Promise((resolve) => { resolveSave = resolve; }));
      await renderTab();

      fireEvent.click(screen.getByRole('button', { name: /^Save$/i }));

      expect(screen.getByText(/Configure and save a destination path first/i)).toBeTruthy();
      expect(screen.queryByText(/Waiting for save to finish/i)).toBeNull();

      await act(async () => { resolveSave({}); });
    });

    it('toasts "Backup already running" and leaves rendered status/snapshots untouched when skipped', async () => {
      getSettings.mockResolvedValue({ backup: { destPath: '/backups', enabled: false, cronExpression: '0 2 * * *', excludePaths: [], disabledDefaultExcludes: [], retentionCount: null } });
      // Seed real prior state so the test catches a regression that mutates the
      // VISIBLE status/snapshots (not just one that triggers a refetch): a healthy
      // last-dump line and one existing snapshot must both survive the skip.
      getBackupStatus.mockResolvedValue({ status: 'ok', defaultExcludes: [], pgBackup: { status: 'ok', sizeBytes: 1024, tableCount: 7 } });
      getBackupSnapshots.mockResolvedValue([{ id: 'snap-existing' }]);
      triggerBackup.mockResolvedValue({ skipped: true });
      await renderTab();

      // Baseline: existing status + snapshot are on screen, fetched once on opening history.
      expect(screen.getByText(/7 tables/i)).toBeTruthy();
      expect(screen.getByText('snap-existing')).toBeTruthy();
      expect(getBackupStatus).toHaveBeenCalledTimes(1);
      expect(getBackupSnapshots).toHaveBeenCalledTimes(1);

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /Run Backup Now/i }));
      });

      expect(triggerBackup).toHaveBeenCalledTimes(1);
      // Bare-callable toast (not .success/.error) announces the skip.
      expect(toast).toHaveBeenCalledWith('Backup already running');
      expect(toast.success).not.toHaveBeenCalled();
      // The skip is a pure no-op: no refetch AND the rendered state is unchanged.
      expect(getBackupStatus).toHaveBeenCalledTimes(1);
      expect(getBackupSnapshots).toHaveBeenCalledTimes(1);
      expect(screen.getByText(/7 tables/i)).toBeTruthy();
      expect(screen.getByText('snap-existing')).toBeTruthy();
    });

    it('refreshes snapshots and toasts success on a non-skipped run', async () => {
      getSettings.mockResolvedValue({ backup: { destPath: '/backups', enabled: false, cronExpression: '0 2 * * *', excludePaths: [], disabledDefaultExcludes: [], retentionCount: null } });
      // Empty on opening history, a named snapshot on the post-run refetch — so the test
      // proves the returned snapshots are actually applied to state and rendered,
      // not merely that a second fetch happened.
      getBackupSnapshots.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'snap-fresh' }]);
      triggerBackup.mockResolvedValue({ status: 'ok', filesChanged: 3, pgBackup: { status: 'ok', sizeBytes: 1024, tableCount: 7 } });
      await renderTab();

      expect(getBackupSnapshots).toHaveBeenCalledTimes(1);
      expect(screen.queryByText('snap-fresh')).toBeNull();

      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /Run Backup Now/i }));
      });

      expect(toast).not.toHaveBeenCalledWith('Backup already running');
      expect(toast.success).toHaveBeenCalledWith('Backup complete — 3 files changed', { icon: '💾' });
      expect(screen.getByText(/7 tables/i)).toBeInTheDocument();
      // A real run refetches AND applies the result — the new snapshot renders.
      expect(getBackupSnapshots).toHaveBeenCalledTimes(2);
      await waitFor(() => expect(screen.getByText('snap-fresh')).toBeTruthy());
    });
  });

  describe('manual backup failures', () => {
    it('updates the rendered degraded status and snapshots without an extra error toast', async () => {
      getBackupSnapshots.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 'snap-degraded' }]);
      triggerBackup.mockResolvedValue({
        status: 'degraded', filesChanged: 3, pgBackup: { status: 'failed', reason: 'version_mismatch' },
      });
      await renderTab();
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /Run Backup Now/i }));
      });

      expect(toast).toHaveBeenCalledWith('Backup complete — 3 files changed; database dump failed', { icon: '⚠️' });
      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
      expect(screen.getByText(/Last backup degraded/i)).toBeInTheDocument();
      expect(screen.getByText(/Dump failed: version_mismatch/i)).toBeInTheDocument();
      expect(await screen.findByText('snap-degraded')).toBeInTheDocument();
    });

    it('clears pending state with one error and preserves prior status on rejection', async () => {
      getBackupStatus.mockResolvedValue({ status: 'ok', defaultExcludes: [], pgBackup: { status: 'ok', sizeBytes: 1024, tableCount: 7 } });
      getBackupSnapshots.mockResolvedValue([{ id: 'snap-existing' }]);
      let rejectRun;
      triggerBackup.mockReturnValue(new Promise((_, reject) => { rejectRun = reject; }));
      await renderTab();
      fireEvent.click(screen.getByRole('button', { name: /Run Backup Now/i }));
      expect(screen.getByRole('button', { name: /Running…/i })).toBeDisabled();

      await act(async () => { rejectRun(new Error('Connection lost')); });

      expect(triggerBackup).toHaveBeenCalledWith({ silent: true });
      expect(toast.error).toHaveBeenCalledExactlyOnceWith('Connection lost');
      expect(toast.success).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: /Run Backup Now/i })).toBeEnabled();
      expect(screen.getByText(/7 tables/i)).toBeInTheDocument();
      expect(screen.getByText('snap-existing')).toBeInTheDocument();
      expect(getBackupSnapshots).toHaveBeenCalledTimes(1);
    });
  });

  describe('pgBackup conditional rendering', () => {
    it('shows legacy conversion guidance while preserving the successful dump status', async () => {
      const message = 'Historical file metadata for universes cannot restore database-primary records. Convert this backup in a disposable offline upgrade install.';
      getBackupStatus.mockResolvedValue({ status: 'degraded', defaultExcludes: [],
        pgBackup: { status: 'ok', sizeBytes: 1024, tableCount: 7 },
        restoreWarning: { domains: ['universes'], message },
      });
      await renderTab();
      expect(await screen.findByText(message)).toBeInTheDocument();
      expect(screen.getByText(/Last backup degraded/)).toBeInTheDocument();
      expect(screen.queryByText(/Files were saved but the database dump failed/)).not.toBeInTheDocument();
    });
    it('shows "No backup run yet" when pgBackup is null', async () => {
      getBackupStatus.mockResolvedValue({ status: 'never', defaultExcludes: [], pgBackup: null });
      await renderTab();
      expect(screen.getByText(/No backup run yet/i)).toBeTruthy();
    });

    it('shows size + table count when the last dump succeeded', async () => {
      getBackupStatus.mockResolvedValue({
        status: 'ok',
        defaultExcludes: [],
        pgBackup: { status: 'ok', sizeBytes: 1024, tableCount: 7 },
      });
      await renderTab();
      expect(screen.getByText(/7 tables/i)).toBeTruthy();
    });

    it('surfaces the degraded banner when the last dump failed', async () => {
      getBackupStatus.mockResolvedValue({
        status: 'degraded',
        defaultExcludes: [],
        pgBackup: { status: 'failed', reason: 'version_mismatch' },
      });
      await renderTab();
      expect(screen.getByText(/Last backup degraded/i)).toBeTruthy();
      expect(screen.getByText(/Dump failed: version_mismatch/i)).toBeTruthy();
    });
  });

  describe('resolved schedule from the API (#6632)', () => {
    // The regression: editing something unrelated and saving used to write the
    // screen's own defaults over the schedule, cancelling it.
    it('preserves the resolved schedule when only an exclusion is edited and saved', async () => {
      getSettings.mockResolvedValue({
        backup: { destPath: '/example-backups', enabled: true, cronExpression: '0 0 * * *', retentionCount: null, excludePaths: [], disabledDefaultExcludes: [] }
      });
      patchSettingsSlice.mockResolvedValue({});
      await renderTab();

      fireEvent.change(screen.getByPlaceholderText('/repos/'), { target: { value: 'scratch/' } });
      fireEvent.click(screen.getByLabelText('Add exclude path'));
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^Save$/i })); });

      // Anchored on the way in (#7241): an unanchored `scratch/` would match every
      // scratch/ at any depth under data/, not the one the user meant.
      expect(patchSettingsSlice).toHaveBeenCalledWith(
        'backup',
        expect.objectContaining({ enabled: true, cronExpression: '0 0 * * *', excludePaths: ['/scratch/'] }),
        { silent: true }
      );
    });

    // An unresolved response is not 'the defaults': the form must not render, so
    // nothing can be saved over a live schedule.
    it('refuses to render the form when the response carries no resolved schedule', async () => {
      getSettings.mockResolvedValue({ backup: { destPath: '/example-backups' } });
      render(<BackupTab />, { wrapper: MemoryRouter });
      await waitFor(() => expect(screen.getByText(/Could not load backup settings/i)).toBeTruthy());
      expect(screen.queryByRole('button', { name: /^Save$/i })).toBeNull();
    });

    it('refuses to render the form when cron is not a string', async () => {
      getSettings.mockResolvedValue({
        backup: { destPath: '/example-backups', enabled: true, cronExpression: 2 },
      });
      render(<BackupTab />, { wrapper: MemoryRouter });
      await waitFor(() => expect(screen.getByText(/Could not load backup settings/i)).toBeTruthy());
      expect(screen.queryByRole('button', { name: /^Save$/i })).toBeNull();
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
