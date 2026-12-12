import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import HarnessBackupPreview from './HarnessBackupPreview';
import { previewUsageHarnessBackup } from '../../services/apiSystem';

vi.mock('../../services/apiSystem', () => ({ previewUsageHarnessBackup: vi.fn() }));
vi.mock('../FolderPicker', () => ({
  default: ({ onChange }) => <button type="button" onClick={() => onChange('/example/backup')}>Choose sample</button>,
}));

it('previews the selected Codex backup without offering a retirement action', async () => {
  previewUsageHarnessBackup.mockResolvedValueOnce({ complete: true, filesScanned: 2, includesLive: true,
    from: '2026-01-01', to: '2026-01-02', observedTokens: 150, savedTokens: 100, daysAboveSaved: 1 });
  render(<HarnessBackupPreview />);
  fireEvent.click(screen.getByRole('button', { name: 'Preview harness backup usage' }));
  fireEvent.change(screen.getByLabelText('Harness'), { target: { value: 'codex' } });
  fireEvent.click(screen.getByRole('button', { name: 'Choose sample' }));
  fireEvent.click(screen.getByRole('button', { name: 'Preview usage' }));
  expect(await screen.findByText(/150 tokens observed, 100 saved/)).toBeTruthy();
  expect(screen.getByText(/Don’t remove the backup/)).toBeTruthy();
  expect(previewUsageHarnessBackup).toHaveBeenCalledWith({ family: 'codex', backupPath: '/example/backup' }, { silent: true });
});
