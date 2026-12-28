import { expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { getSettings, getBackupStatus, getBackupSnapshots } from '../../services/apiSystem.js';
import { BackupTab } from './BackupTab';

vi.mock('../../services/apiSystem.js', () => ({
  getSettings: vi.fn(),
  patchSettingsSlice: vi.fn(),
  getBackupStatus: vi.fn(),
  triggerBackup: vi.fn(),
  getBackupSnapshots: vi.fn(),
  downloadBackupSnapshot: vi.fn(),
  recheckFolderAccessHealth: vi.fn().mockResolvedValue(undefined),
  restoreBackup: vi.fn(),
  dismissFileRestore: vi.fn(),
  restoreDatabase: vi.fn(),
  recoverDatabaseRestore: vi.fn(),
  deleteBackupSnapshot: vi.fn(),
  backupRehearsalUrl: vi.fn(() => '/api/backup/snapshots/snap-example/rehearse'),
  cancelBackupRehearsal: vi.fn(),
  checkTimeMachineExclusions: vi.fn(async () => ({ supported: false, folders: [] })),
  includeInTimeMachine: vi.fn(),
}));

vi.mock('../../services/apiScaffold.js', () => ({
  getDirectories: vi.fn(),
}));

// The real `toast` is a callable function with `.success`/`.error`/`.warning`
// attached — the component calls the bare form (`toast('Backup already
// running')`) as well as the namespaced ones. Mock it faithfully so a future
// test of those bare-call paths doesn't trip over a non-callable stub.
vi.mock('../ui/Toast');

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

function installTestHooks() {
  beforeEach(() => {
    vi.clearAllMocks();
    // Sensible defaults — individual tests override as needed.
    getSettings.mockResolvedValue({ backup: { destPath: '/backups', enabled: false, cronExpression: '0 2 * * *', excludePaths: [], disabledDefaultExcludes: [], retentionCount: null } });
    getBackupStatus.mockResolvedValue({ status: 'never', defaultExcludes: [], pgBackup: null });
    getBackupSnapshots.mockResolvedValue([]);
  });
}

export {
  installTestHooks,
  renderTab,
};
