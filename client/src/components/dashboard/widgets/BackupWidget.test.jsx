import { MemoryRouter } from '../../../lib/router/index.js';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockGetBackupStatus,
  mockGetBackupSnapshots,
  mockDownloadBackupSnapshot,
  mockRestoreBackup,
  mockTriggerBackup,
  mockToast,
} = vi.hoisted(() => ({
  mockGetBackupStatus: vi.fn(),
  mockGetBackupSnapshots: vi.fn(),
  mockDownloadBackupSnapshot: vi.fn(),
  mockRestoreBackup: vi.fn(),
  mockTriggerBackup: vi.fn(),
  mockToast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

vi.mock('../../../services/apiSystem.js', () => ({
  getBackupStatus: (...args) => mockGetBackupStatus(...args),
  getBackupSnapshots: (...args) => mockGetBackupSnapshots(...args),
  downloadBackupSnapshot: (...args) => mockDownloadBackupSnapshot(...args),
  restoreBackup: (...args) => mockRestoreBackup(...args),
  triggerBackup: (...args) => mockTriggerBackup(...args),
}));

vi.mock('../../ui/Toast', () => ({ default: mockToast }));

import BackupWidget from './BackupWidget.jsx';

// A tab returning to the foreground reconciles the resource.
const hideThenShowTab = () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get');
  for (const state of ['hidden', 'visible']) {
    visibility.mockReturnValue(state);
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
  }
  visibility.mockRestore();
};

const renderWidget = () => render(
  <MemoryRouter>
    <BackupWidget />
  </MemoryRouter>,
);

const openRestorePanel = async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'Snapshots' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));
  return screen.findByRole('textbox', { name: 'File restore folder (optional)' });
};

beforeEach(() => {
  vi.clearAllMocks();
  mockGetBackupStatus.mockResolvedValue({
    status: 'ok',
    lastRun: '2026-08-25T11:00:00Z',
    nextRun: '2026-08-26T11:00:00Z',
    filesChanged: 2,
    destPath: '/backup/example',
  });
  mockGetBackupSnapshots.mockResolvedValue([{ id: '2026-08-25T11-00-00', fileCount: 3 }]);
  mockDownloadBackupSnapshot.mockResolvedValue({ filename: 'portos-snapshot.tar.gz' });
});

describe('BackupWidget snapshots', () => {
  it('shows first-load failure and recovers through retry to a valid empty inventory', async () => {
    mockGetBackupSnapshots.mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue([]);
    renderWidget();
    fireEvent.click(await screen.findByRole('button', { name: 'Snapshots' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Snapshot inventory unavailable.');
    expect(screen.queryByText('No snapshots found.')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry snapshot inventory' }));
    expect(await screen.findByText('No snapshots found.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('marks retained inventory stale after refresh failure and clears it on retry', async () => {
    renderWidget();
    fireEvent.click(await screen.findByRole('button', { name: 'Snapshots' }));
    await screen.findByRole('button', { name: /Download snapshot/ });
    mockGetBackupSnapshots.mockRejectedValueOnce(new Error('unavailable'));
    await act(async () => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('Previously loaded inventory is stale.');
    expect(screen.getByRole('button', { name: /Download snapshot/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry snapshot inventory' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });

  it('offers neither action for a snapshot that is still being written', async () => {
    mockGetBackupSnapshots.mockResolvedValue([
      { id: '2026-08-25T12-00-00', fileCount: 0, incomplete: true },
    ]);
    renderWidget();

    fireEvent.click(await screen.findByRole('button', { name: 'Snapshots' }));
    expect(await screen.findByText('Still being written…')).toBeInTheDocument();
    // The server 409s both; a button that can only fail should not be offered.
    expect(screen.getByRole('button', { name: /Download snapshot/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Restore' })).toBeDisabled();
  });

  it.each([['Interrupted', false], ['Deletion pending', true]])('labels a snapshot as %s and disables download and restore', async (label, deletionPending) => {
    mockGetBackupSnapshots.mockResolvedValue([
      { id: '2026-08-25T12-00-00', fileCount: 0, incomplete: false, failed: true, interrupted: true, deletionPending },
    ]);
    renderWidget();

    fireEvent.click(await screen.findByRole('button', { name: 'Snapshots' }));
    expect(await screen.findByText(label)).toBeInTheDocument();
    expect(screen.queryByText('Still being written…')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Download snapshot/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Restore' })).toBeDisabled();
  });

  it('keeps failed snapshots downloadable for salvage but disables restore', async () => {
    mockGetBackupSnapshots.mockResolvedValue([
      { id: '2026-08-25T12-00-00', fileCount: 2, failed: true, incomplete: false },
    ]);
    renderWidget();

    fireEvent.click(await screen.findByRole('button', { name: 'Snapshots' }));
    expect(await screen.findByText('Backup failed — download available for salvage')).toBeInTheDocument();
    const download = screen.getByRole('button', { name: /Download snapshot/ });
    const restore = screen.getByRole('button', { name: 'Restore' });
    expect(download).toBeEnabled();
    expect(restore).toBeDisabled();

    fireEvent.click(download);
    await waitFor(() => expect(mockDownloadBackupSnapshot).toHaveBeenCalledWith('2026-08-25T12-00-00'));
    expect(mockRestoreBackup).not.toHaveBeenCalled();
  });

  it('offers a download action for each snapshot and confirms success', async () => {
    renderWidget();

    fireEvent.click(await screen.findByRole('button', { name: 'Snapshots' }));
    const download = await screen.findByRole('button', { name: /Download snapshot 2026-08-25T11-00-00/ });
    fireEvent.click(download);

    await waitFor(() => expect(mockDownloadBackupSnapshot).toHaveBeenCalledWith('2026-08-25T11-00-00'));
    expect(mockToast.success).toHaveBeenCalledWith('Snapshot downloaded');
  });

  it('keeps duplicate snapshot ids distinct and binds restore approval to source', async () => {
    mockGetBackupSnapshots.mockResolvedValue([
      {
        id: 'same-id',
        source: 'current-machine',
        sourceLabel: 'current-machine (current machine)',
        selectionKey: 'current-machine/same-id',
        fileCount: 2,
      },
      {
        id: 'same-id',
        source: 'previous-machine',
        sourceLabel: 'previous-machine',
        selectionKey: 'previous-machine/same-id',
        fileCount: 2,
      },
    ]);
    mockRestoreBackup
      .mockResolvedValueOnce({ changedFiles: ['brain/example.json'] })
      .mockResolvedValueOnce({ changedFiles: ['brain/example.json'] });
    renderWidget();

    fireEvent.click(await screen.findByRole('button', { name: 'Snapshots' }));
    expect(await screen.findByText('Source: previous-machine')).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Restore' })[1]);
    fireEvent.click(screen.getByRole('button', { name: 'Preview changes' }));

    expect(await screen.findByText('brain/example.json')).toBeInTheDocument();
    expect(mockRestoreBackup).toHaveBeenNthCalledWith(1, {
      snapshotId: 'same-id',
      source: 'previous-machine',
      subdirFilter: null,
      dryRun: true,
    }, { silent: true });

    fireEvent.click(screen.getByRole('button', { name: 'Restore 1 file(s)' }));
    await waitFor(() => expect(mockRestoreBackup).toHaveBeenNthCalledWith(2, {
      snapshotId: 'same-id',
      source: 'previous-machine',
      subdirFilter: null,
      dryRun: false,
    }, { silent: true }));
  });

  it('stays silent when the user dismisses the save dialog', async () => {
    mockDownloadBackupSnapshot.mockRejectedValue(
      Object.assign(new Error('The user aborted a request.'), { name: 'AbortError' }),
    );
    renderWidget();

    fireEvent.click(await screen.findByRole('button', { name: 'Snapshots' }));
    fireEvent.click(await screen.findByRole('button', { name: /Download snapshot 2026-08-25T11-00-00/ }));

    await waitFor(() => expect(mockDownloadBackupSnapshot).toHaveBeenCalled());
    expect(mockToast.error).not.toHaveBeenCalled();
    expect(mockToast.success).not.toHaveBeenCalled();
  });

  it('shows a toast when a snapshot download fails', async () => {
    mockDownloadBackupSnapshot.mockRejectedValue(new Error('Connection lost'));
    renderWidget();

    fireEvent.click(await screen.findByRole('button', { name: 'Snapshots' }));
    fireEvent.click(await screen.findByRole('button', { name: /Download snapshot 2026-08-25T11-00-00/ }));

    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith('Download failed: Connection lost'));
  });

  it('shows the exact live entry a restore will replace', async () => {
    mockRestoreBackup.mockResolvedValueOnce({
      changedFiles: [],
      typeConflicts: [{ path: 'example/record', liveType: 'directory', snapshotType: 'file' }],
    });
    renderWidget();

    await openRestorePanel();
    fireEvent.click(screen.getByRole('button', { name: 'Preview changes' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('example/record (directory → file)');
    expect(screen.getByRole('button', { name: 'Restore and replace entries' })).toBeEnabled();
  });

  it('restores exactly the selective scope accepted by the preview', async () => {
    let finishRestore;
    mockRestoreBackup
      .mockResolvedValueOnce({
        dryRun: true,
        snapshotId: '2026-08-25T11-00-00',
        subdirFilter: 'brain',
        changedFiles: ['brain/example.json'],
        verification: { status: 'verified', checkedFiles: 1 },
      })
      .mockReturnValueOnce(new Promise(resolve => { finishRestore = resolve; }));
    renderWidget();

    const snapshots = await screen.findByRole('button', { name: 'Snapshots' });
    fireEvent.click(snapshots);
    const restore = await screen.findByRole('button', { name: 'Restore' });
    fireEvent.click(restore);
    const filter = await screen.findByRole('textbox', { name: 'File restore folder (optional)' });
    fireEvent.change(filter, { target: { value: ' brain ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview changes' }));

    expect(await screen.findByText('brain/example.json')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Snapshot integrity verified (1 selected file(s)).');
    expect(mockRestoreBackup).toHaveBeenNthCalledWith(1, {
      snapshotId: '2026-08-25T11-00-00',
      subdirFilter: 'brain',
      dryRun: true,
    }, { silent: true });

    fireEvent.click(screen.getByRole('button', { name: 'Restore 1 file(s)' }));
    expect(mockRestoreBackup).toHaveBeenNthCalledWith(2, {
      snapshotId: '2026-08-25T11-00-00',
      subdirFilter: 'brain',
      dryRun: false,
    }, { silent: true });
    expect(filter).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Preview changes' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    expect(restore).toBeDisabled();
    expect(snapshots).toBeDisabled();

    await act(async () => {
      finishRestore({ changedFiles: ['brain/example.json'] });
    });
    expect(mockToast.success).toHaveBeenCalledWith('File restore complete — 1 file(s) restored');
  });

  it('keeps the live federation identity unless the operator adopts the snapshot identity (#12596)', async () => {
    const ids = { liveInstanceId: 'live-instance', snapshotInstanceId: 'other-instance' };
    mockRestoreBackup
      .mockResolvedValueOnce({ changedFiles: ['>f+++++++++ brain/example.json'], identityPreserved: ids })
      .mockResolvedValueOnce({ changedFiles: ['>f+++++++++ instances.json'], identityAdopted: ids })
      .mockResolvedValueOnce({ changedFiles: ['>f+++++++++ instances.json'], identityAdopted: ids });
    renderWidget();

    await openRestorePanel();
    fireEvent.click(screen.getByRole('button', { name: 'Preview changes' }));
    expect(await screen.findByText(/This machine keeps its own instances.json/)).toBeInTheDocument();
    const adopt = screen.getByRole('checkbox', { name: /Adopt the snapshot.s identity/ });
    expect(adopt).not.toBeChecked();

    // Adopting changes what execution does, so the old preview cannot authorize it.
    fireEvent.click(adopt);
    expect(screen.queryByRole('button', { name: /^Restore \d/ })).not.toBeInTheDocument();
    expect(screen.getByText(/will replace this machine.s/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Preview changes' }));
    expect(await screen.findByText('>f+++++++++ instances.json')).toBeInTheDocument();
    expect(mockRestoreBackup).toHaveBeenNthCalledWith(2, {
      snapshotId: '2026-08-25T11-00-00',
      subdirFilter: null,
      adoptIdentity: true,
      dryRun: true,
    }, { silent: true });

    fireEvent.click(screen.getByRole('button', { name: 'Restore 1 file(s)' }));
    await waitFor(() => expect(mockRestoreBackup).toHaveBeenNthCalledWith(3, {
      snapshotId: '2026-08-25T11-00-00',
      subdirFilter: null,
      adoptIdentity: true,
      dryRun: false,
    }, { silent: true }));
  });

  it('drops a hidden adoption when a fresh preview shows no identity mismatch (#12596)', async () => {
    mockRestoreBackup
      .mockResolvedValueOnce({ changedFiles: ['>f+++++++++ brain/example.json'], identityPreserved: { liveInstanceId: 'a', snapshotInstanceId: 'b' } })
      .mockResolvedValueOnce({ changedFiles: ['>f+++++++++ brain/example.json'] })
      .mockResolvedValueOnce({ changedFiles: ['>f+++++++++ brain/example.json'] });
    renderWidget();

    await openRestorePanel();
    fireEvent.click(screen.getByRole('button', { name: 'Preview changes' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /Adopt the snapshot.s identity/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Preview changes' }));

    fireEvent.click(await screen.findByRole('button', { name: 'Restore 1 file(s)' }));
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    await waitFor(() => expect(mockRestoreBackup).toHaveBeenNthCalledWith(3, {
      snapshotId: '2026-08-25T11-00-00',
      subdirFilter: null,
      dryRun: false,
    }, { silent: true }));
  });

  it('describes restore as files-only and never claims all data is up to date', async () => {
    mockRestoreBackup.mockResolvedValueOnce({ changedFiles: [] });
    renderWidget();
    await openRestorePanel();
    expect(screen.getByText(/PostgreSQL records are not restored here/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Restore PostgreSQL records in Backup settings' })).toHaveAttribute('href', '/settings/backup');
    fireEvent.click(screen.getByRole('button', { name: 'Preview changes' }));
    expect(await screen.findByText(/PostgreSQL data was not checked/)).toBeInTheDocument();
    expect(screen.queryByText(/already up to date/)).toBeNull();
  });

  it('keeps the legacy snapshot warning through restore completion', async () => {
    mockRestoreBackup.mockResolvedValue({
      dryRun: true,
      changedFiles: ['settings.json'],
      verification: { status: 'unverified', reason: 'manifest_absent', checkedFiles: 0 },
    });
    renderWidget();

    await openRestorePanel();
    fireEvent.click(screen.getByRole('button', { name: 'Preview changes' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Legacy snapshot: no integrity manifest is available. PortOS cannot verify these backup bytes before restore.',
    );
    expect(screen.getByRole('button', { name: 'Restore 1 file(s)' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Restore 1 file(s)' }));
    await waitFor(() => expect(mockToast.success).toHaveBeenCalledWith(
      'File restore complete — 1 file(s) restored (unverified legacy snapshot)',
    ));
  });

  it('warns when a folder restore installs files older than the applied migrations', async () => {
    mockRestoreBackup.mockResolvedValue({
      dryRun: true,
      changedFiles: ['cos/quota-burn.json'],
      ledgerGap: { count: 1, names: ['359-example.js'] },
    });
    renderWidget();
    const filter = await openRestorePanel();
    fireEvent.change(filter, { target: { value: 'cos' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview changes' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /predates 1 data migration this install has applied \(359-example\.js\).*full restore/,
    );
    // A warning, not a refusal: a folder no migration touched restores legitimately.
    expect(screen.getByRole('button', { name: 'Restore 1 file(s)' })).toBeEnabled();
  });

  it('announces a pre-split store conversion and names where the replaced store was kept', async () => {
    mockRestoreBackup
      .mockResolvedValueOnce({
        dryRun: true,
        changedFiles: ['brain/people.json'],
        restoredLegacyStores: [{ store: 'brain/people', legacyFile: 'brain/people.json', status: 'pending', parkedAs: null }],
      })
      .mockResolvedValueOnce({
        changedFiles: ['brain/people.json'],
        restoredLegacyStores: [{ store: 'brain/people', legacyFile: 'brain/people.json', status: 'converted', parkedAs: 'brain/people.pre-restore-example' }],
      });
    renderWidget();
    await openRestorePanel();
    fireEvent.click(screen.getByRole('button', { name: 'Preview changes' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/keeps brain\/people in an older single-file format.*pre-restore/);
    fireEvent.click(screen.getByRole('button', { name: 'Restore 1 file(s)' }));
    await waitFor(() => expect(mockToast.success).toHaveBeenCalledWith(
      'File restore complete — 1 file(s) restored. Converted older-format data; the replaced stores were kept as brain/people.pre-restore-example',
    ));
  });

  it('announces the migrations a pre-split restore runs through the split and reports them afterwards', async () => {
    const migrations = { through: '200-split-example.js', names: ['081-example.js', '200-split-example.js'] };
    mockRestoreBackup
      .mockResolvedValueOnce({ dryRun: true, changedFiles: ['brain/journals.json'], restoredLegacyMigrations: { status: 'pending', ...migrations } })
      .mockResolvedValueOnce({ changedFiles: ['brain/journals.json'], restoredLegacyMigrations: { status: 'applied', ...migrations } });
    renderWidget();
    await openRestorePanel();
    fireEvent.click(screen.getByRole('button', { name: 'Preview changes' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/predates 2 data migrations up to 200-split-example\.js.*runs them right away, in order/);
    fireEvent.click(screen.getByRole('button', { name: 'Restore 1 file(s)' }));
    await waitFor(() => expect(mockToast.success).toHaveBeenCalledWith(
      'File restore complete — 1 file(s) restored. Ran the 2 data migrations the snapshot predates through 200-split-example.js',
    ));
  });

  it('announces a pre-May-2026 ledger adoption and asks for a restart afterwards', async () => {
    mockRestoreBackup
      .mockResolvedValueOnce({
        dryRun: true,
        changedFiles: ['migrations/.applied.json'],
        restoredLegacyLedger: { status: 'pending', parkedAs: null },
      })
      .mockResolvedValueOnce({
        changedFiles: ['migrations/.applied.json'],
        restoredLegacyLedger: { status: 'adopted', parkedAs: 'migrations.applied.json.pre-restore-example' },
      });
    renderWidget();
    await openRestorePanel();
    fireEvent.click(screen.getByRole('button', { name: 'Preview changes' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/older migrations\/\.applied\.json location.*re-runs every migration/);
    fireEvent.click(screen.getByRole('button', { name: 'Restore 1 file(s)' }));
    await waitFor(() => expect(mockToast.success).toHaveBeenCalledWith(
      "File restore complete — 1 file(s) restored. Adopted the snapshot's migration record (previous record kept as migrations.applied.json.pre-restore-example); restart PortOS to re-run the migrations it predates",
    ));
  });

  it('warns that an unreadable legacy ledger keeps this install\'s record', async () => {
    mockRestoreBackup.mockResolvedValueOnce({
      dryRun: true,
      changedFiles: ['migrations/.applied.json'],
      restoredLegacyLedger: { status: 'unreadable', parkedAs: null },
    });
    renderWidget();
    await openRestorePanel();
    fireEvent.click(screen.getByRole('button', { name: 'Preview changes' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(/is unreadable, so this install keeps its own record/);
  });

  it('shows no migration warning for a gap that is empty or unknown', async () => {
    mockRestoreBackup
      .mockResolvedValueOnce({ changedFiles: ['cos/quota-burn.json'], ledgerGap: { count: 0, names: [] } })
      .mockResolvedValueOnce({ changedFiles: ['cos/quota-burn.json'], ledgerGap: null });
    renderWidget();
    const filter = await openRestorePanel();
    fireEvent.change(filter, { target: { value: 'cos' } });
    for (let i = 0; i < 2; i += 1) {
      fireEvent.click(screen.getByRole('button', { name: 'Preview changes' }));
      await screen.findByRole('button', { name: 'Restore 1 file(s)' });
      expect(screen.queryByRole('alert')).toBeNull();
    }
  });

  it('reports execution verification even when the preview was verified', async () => {
    mockRestoreBackup
      .mockResolvedValueOnce({
        changedFiles: ['settings.json'],
        verification: { status: 'verified', checkedFiles: 1 },
      })
      .mockResolvedValueOnce({
        changedFiles: ['settings.json'],
        verification: { status: 'unverified', reason: 'manifest_absent', checkedFiles: 0 },
      });
    renderWidget();
    await openRestorePanel();
    fireEvent.click(screen.getByRole('button', { name: 'Preview changes' }));
    await screen.findByRole('status');
    fireEvent.click(screen.getByRole('button', { name: 'Restore 1 file(s)' }));
    await waitFor(() => expect(mockToast.success).toHaveBeenCalledWith(
      'File restore complete — 1 file(s) restored (unverified legacy snapshot)',
    ));
  });

  it('invalidates a selective preview when the filter is cleared', async () => {
    mockRestoreBackup
      .mockResolvedValueOnce({ changedFiles: ['brain/example.json'] })
      .mockResolvedValueOnce({ changedFiles: ['brain/example.json', 'media/example.json'] })
      .mockResolvedValueOnce({ changedFiles: ['brain/example.json', 'media/example.json'] });
    renderWidget();

    const filter = await openRestorePanel();
    fireEvent.change(filter, { target: { value: 'brain' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview changes' }));
    expect(await screen.findByRole('button', { name: 'Restore 1 file(s)' })).toBeEnabled();

    fireEvent.change(filter, { target: { value: '' } });
    expect(screen.queryByText('brain/example.json')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Restore \d+ file/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Preview changes' }));
    expect(await screen.findByRole('button', { name: 'Restore 2 file(s)' })).toBeEnabled();
    expect(mockRestoreBackup).toHaveBeenNthCalledWith(2, {
      snapshotId: '2026-08-25T11-00-00',
      subdirFilter: null,
      dryRun: true,
    }, { silent: true });

    fireEvent.click(screen.getByRole('button', { name: 'Restore 2 file(s)' }));
    await waitFor(() => expect(mockRestoreBackup).toHaveBeenNthCalledWith(3, {
      snapshotId: '2026-08-25T11-00-00',
      subdirFilter: null,
      dryRun: false,
    }, { silent: true }));
  });

  it('ignores a late preview response after the filter changes', async () => {
    let finishPreview;
    mockRestoreBackup.mockReturnValue(new Promise(resolve => { finishPreview = resolve; }));
    renderWidget();

    const filter = await openRestorePanel();
    fireEvent.change(filter, { target: { value: 'brain' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview changes' }));
    fireEvent.change(filter, { target: { value: 'media' } });

    await act(async () => {
      finishPreview({ changedFiles: ['brain/example.json'] });
    });
    expect(screen.queryByText('brain/example.json')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Restore \d+ file/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Preview changes' })).toBeEnabled();
  });

  it('reports a current preview failure and re-enables previewing', async () => {
    mockRestoreBackup.mockRejectedValueOnce(new Error('disk offline'));
    renderWidget();

    await openRestorePanel();
    fireEvent.click(screen.getByRole('button', { name: 'Preview changes' }));

    await waitFor(() => expect(mockToast.error).toHaveBeenCalledWith('Preview failed: disk offline'));
    expect(screen.getByRole('button', { name: 'Preview changes' })).toBeEnabled();
  });

  it('suppresses a late preview failure after the filter changes', async () => {
    let rejectPreview;
    mockRestoreBackup.mockReturnValue(new Promise((_, reject) => { rejectPreview = reject; }));
    renderWidget();

    const filter = await openRestorePanel();
    fireEvent.change(filter, { target: { value: 'brain' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview changes' }));
    fireEvent.change(filter, { target: { value: 'media' } });

    await act(async () => {
      rejectPreview(new Error('disk offline'));
    });
    expect(mockToast.error).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Preview changes' })).toBeEnabled();
  });
});

describe('BackupWidget manual backup', () => {
  it('announces an already-running backup without success feedback', async () => {
    mockTriggerBackup.mockResolvedValue({ skipped: true });
    renderWidget();
    fireEvent.click(await screen.findByRole('button', { name: 'Backup Now' }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('Backup already running'));
    expect(mockToast.success).not.toHaveBeenCalled();
    expect(mockToast.error).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Backup Now' })).toBeEnabled();
  });

  it('reports the completed file count for a healthy backup', async () => {
    mockTriggerBackup.mockResolvedValue({ status: 'ok', filesChanged: 3, filesCopied: 3, filesLinked: 1120, cutMs: 450, deltaFiles: 0, preCutRecopied: 30000, pgBackup: { status: 'ok' } });
    renderWidget();
    fireEvent.click(await screen.findByRole('button', { name: 'Backup Now' }));

    await waitFor(() => expect(mockToast.success).toHaveBeenCalledWith('Backup complete — 3 files changed', { icon: '💾' }));
    expect(await screen.findByText('3 copied · 1,120 linked')).toBeVisible();
    expect(await screen.findByText('30,000 recopied before pausing writes')).toBeInTheDocument();
    expect(await screen.findByText('Writes paused for 450 ms · 0 paths reconciled')).toBeInTheDocument();
    expect(mockToast.success).toHaveBeenCalledTimes(1);
    expect(mockTriggerBackup).toHaveBeenCalledWith({ silent: true });
    expect(mockToast.error).not.toHaveBeenCalled();
  });

  it('qualifies file completion when the database dump failed', async () => {
    mockTriggerBackup.mockResolvedValue({ status: 'degraded', filesChanged: 3, pgBackup: { status: 'failed' } });
    renderWidget();
    fireEvent.click(await screen.findByRole('button', { name: 'Backup Now' }));

    await waitFor(() => expect(mockToast).toHaveBeenCalledWith('Backup complete — 3 files changed; database dump failed', { icon: '⚠️' }));
    expect(mockToast.success).not.toHaveBeenCalled();
    expect(mockToast.error).not.toHaveBeenCalled();
  });

  it('shows conversion guidance after a successful dump leaves legacy metadata in the snapshot', async () => {
    const message = 'Historical file metadata for universes cannot restore database-primary records. Convert this backup in a disposable offline upgrade install.';
    mockTriggerBackup.mockResolvedValue({
      status: 'degraded', filesChanged: 3, lastRun: new Date().toISOString(),
      pgBackup: { status: 'ok' }, error: message,
      restoreWarning: { code: 'BACKUP_LEGACY_DB_METADATA', domains: ['universes'], message },
    });
    renderWidget();
    fireEvent.click(await screen.findByRole('button', { name: 'Backup Now' }));

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.getByText('Warning')).toBeInTheDocument();
    expect(mockToast).toHaveBeenCalledWith(expect.stringContaining(message), { icon: '⚠️' });
    expect(mockToast.success).not.toHaveBeenCalled();
  });

  it('disables the pending action and clears it with one error on rejection', async () => {
    let rejectRun;
    mockTriggerBackup.mockReturnValue(new Promise((_, reject) => { rejectRun = reject; }));
    renderWidget();
    fireEvent.click(await screen.findByRole('button', { name: 'Backup Now' }));
    expect(screen.getByRole('button', { name: /Backup Now/ })).toBeDisabled();

    await act(async () => { rejectRun(new Error('Connection lost')); });

    expect(mockTriggerBackup).toHaveBeenCalledWith({ silent: true });
    expect(mockToast.error).toHaveBeenCalledExactlyOnceWith('Connection lost');
    expect(mockToast.success).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Backup Now' })).toBeEnabled();
  });
});

describe('BackupWidget status read states (#24036)', () => {
  beforeEach(() => {
    mockGetBackupStatus.mockReset();
  });

  it('shows a neutral loading state, not a health verdict, before the first read', () => {
    mockGetBackupStatus.mockReturnValue(new Promise(() => {}));
    renderWidget();

    expect(screen.getByText('Loading backup status...')).toBeInTheDocument();
    expect(screen.queryByText('Critical')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Backup Now' })).not.toBeInTheDocument();
  });

  it('recovers from a failed first read via Retry without claiming Critical', async () => {
    mockGetBackupStatus
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ status: 'ok', lastRun: new Date().toISOString() });
    renderWidget();

    expect(await screen.findByRole('alert')).toHaveTextContent('Backup status unavailable.');
    expect(screen.queryByText('Critical')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Healthy')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps the last known status with a stale warning when a refresh fails', async () => {
    const status = { status: 'ok', lastRun: new Date().toISOString() };
    mockGetBackupStatus
      .mockResolvedValueOnce(status)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue(status);
    renderWidget();
    expect(await screen.findByText('Healthy')).toBeInTheDocument();

    hideThenShowTab();
    expect(await screen.findByText(/Showing the last known status/)).toBeInTheDocument();
    expect(screen.getByText('Healthy')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText(/Showing the last known status/)).not.toBeInTheDocument());
  });
});

describe('BackupWidget destination', () => {
  const status = { status: 'ok', lastRun: '2026-08-25T11:00:00Z' };

  it('explains a removed destination and disables Backup Now', async () => {
    mockGetBackupStatus.mockResolvedValue({ ...status, destPath: null });
    renderWidget();
    expect(await screen.findByText('No backup destination is set.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Backup Now' })).toBeDisabled();
    expect(screen.getByRole('link', { name: 'Choose a destination' })).toHaveAttribute('href', '/settings/backup');
    expect(screen.getByRole('link', { name: 'Settings' })).toHaveAttribute('href', '/settings/backup');
  });

  it('claims nothing when the status omits the destination', async () => {
    mockGetBackupStatus.mockResolvedValue(status);
    renderWidget();
    expect(await screen.findByRole('button', { name: 'Backup Now' })).toBeEnabled();
    expect(screen.queryByText(/No backup destination/)).not.toBeInTheDocument();
  });
});
