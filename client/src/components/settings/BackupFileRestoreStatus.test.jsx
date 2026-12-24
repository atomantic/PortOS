import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { dismissFileRestore } from '../../services/apiSystem.js';
import toast from '../ui/Toast';
import BackupFileRestoreStatus from './BackupFileRestoreStatus';

vi.mock('../../services/apiSystem.js', () => ({ dismissFileRestore: vi.fn() }));
vi.mock('../ui/Toast');

const waiting = { id: 'restore-new', snapshotId: 'snap-example', subdirFilter: null, restarting: false };
const failed = { id: 'restore-old', outcome: 'failed', snapshotId: 'snap-old', subdirFilter: 'brain', error: 'The disk is full. Free some space first.', partial: true };

describe('BackupFileRestoreStatus', () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it('asks for a restart by hand, and cancels only the waiting restore', async () => {
    dismissFileRestore.mockResolvedValue({ cancelled: true });
    const onChange = vi.fn();
    render(<BackupFileRestoreStatus fileRestore={{ waiting, result: failed }} onChange={onChange} />);
    expect(screen.getByRole('status')).toHaveTextContent(/Restart PortOS to restore the files.*snap-example/);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel restore' }));
    await waitFor(() => expect(onChange).toHaveBeenCalledExactlyOnceWith({ waiting: null, result: failed }));
    expect(dismissFileRestore).toHaveBeenCalledExactlyOnceWith('restore-new', { silent: true });
  });

  it.each([
    [true, /stopped before it ended.*The disk is full.*Some files may already be replaced\. Restore the snapshot again/],
    [false, /The file restore failed.*No file was changed/],
  ])('says what a failed restore changed and what to do (partial: %s)', async (partial, text) => {
    dismissFileRestore.mockRejectedValue(new Error('offline'));
    const onChange = vi.fn();
    render(<BackupFileRestoreStatus fileRestore={{ waiting: null, result: { ...failed, partial } }} onChange={onChange} />);
    expect(screen.getByRole('alert')).toHaveTextContent(text);
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Could not dismiss the message: offline'));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('names the replaced data that was kept and an unverified snapshot', () => {
    render(<BackupFileRestoreStatus onChange={vi.fn()} fileRestore={{ waiting: null, result: {
      id: 'restore-new', outcome: 'completed', snapshotId: 'snap-example', subdirFilter: null, changedFiles: null, verification: 'unverified',
      restoredLegacyStores: [{ status: 'converted', parkedAs: 'brain/people.pre-restore-example' }, { status: 'unreadable', parkedAs: null }],
      restoredLegacyLedger: { status: 'adopted', parkedAs: 'migrations.applied.json.pre-restore-example' },
    } }} />);
    expect(screen.getByRole('status')).toHaveTextContent(
      /could not verify its files.*kept as brain\/people\.pre-restore-example, migrations\.applied\.json\.pre-restore-example\./,
    );
  });
});
