import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import TimeMachinePanel from './TimeMachinePanel.jsx';

const api = vi.hoisted(() => ({
  checkTimeMachineExclusions: vi.fn(),
  addTimeMachineExclusions: vi.fn(),
}));
vi.mock('../../services/apiSystem', () => api);

describe('Time Machine panel', () => {
  it('waits for a check and asks before excluding selected folders', async () => {
    const user = userEvent.setup();
    const cache = { id: 'cache-test', label: 'Codex plugin cache', status: 'included', path: '/example/.codex/plugins/cache' };
    const backup = { id: 'thumb-test', label: 'Video thumbnails', status: 'excluded', path: '/example/data/video-thumbnails' };
    const kept = { id: 'kept-test', label: 'Cover art and posters', status: 'excluded', path: '/example/data/video-thumbnails' };
    const snapshot = { supported: true, settingsUrl: 'x-apple.systempreferences:com.apple.Time-Machine-Settings.extension', folders: [cache, backup], shouldBackUp: kept };
    api.checkTimeMachineExclusions.mockResolvedValue(snapshot);
    api.addTimeMachineExclusions.mockResolvedValue({ ...snapshot, folders: [{ ...cache, status: 'excluded' }, backup] });
    render(<TimeMachinePanel />);
    expect(api.checkTimeMachineExclusions).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Check Time Machine' }));
    expect(await screen.findByRole('checkbox', { name: /select video thumbnails/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Back up again' })).toBeVisible();
    await user.click(screen.getByRole('checkbox', { name: /select codex plugin cache/i }));
    await user.click(screen.getByRole('button', { name: 'Review selected exclusions' }));
    expect(api.addTimeMachineExclusions).not.toHaveBeenCalled();
    const confirmation = screen.getByText(/from future Time Machine backups/).parentElement;
    expect(confirmation).toBeVisible();
    await user.click(within(screen.getByRole('region', { name: 'Time Machine exclusions' })).getByRole('button', { name: 'Add exclusions' }));
    expect(api.addTimeMachineExclusions).toHaveBeenCalledExactlyOnceWith(['cache-test'], { silent: true });
    expect(await screen.findByText('The selected folders are now excluded.')).toBeVisible();
  });
});
