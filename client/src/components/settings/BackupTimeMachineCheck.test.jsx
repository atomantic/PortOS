import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import BackupTimeMachineCheck from './BackupTimeMachineCheck.jsx';

const api = vi.hoisted(() => ({ checkTimeMachineExclusions: vi.fn(), includeInTimeMachine: vi.fn() }));
vi.mock('../../services/apiSystem', () => api);

describe('Settings Time Machine warning', () => {
  it('warns, says when the folder is still excluded, and clears once it is included', async () => {
    const user = userEvent.setup();
    const excluded = () => ({ supported: true, settingsUrl: 'x-apple.systempreferences:example', folders: [],
      shouldBackUp: { id: 'kept-test', label: 'Cover art and posters', status: 'excluded', path: '/example/data/video-thumbnails' } });
    api.checkTimeMachineExclusions.mockResolvedValue(excluded());
    api.includeInTimeMachine.mockResolvedValueOnce(excluded()).mockResolvedValueOnce({ ...excluded(), shouldBackUp: null });
    render(<BackupTimeMachineCheck />);
    await user.click(await screen.findByRole('button', { name: 'Back up again' }));
    expect(api.includeInTimeMachine).toHaveBeenCalledWith('kept-test', { silent: true });
    expect(await screen.findByRole('link', { name: 'Open Time Machine settings' })).toHaveAttribute('href', 'x-apple.systempreferences:example');
    await user.click(screen.getByRole('button', { name: 'Back up again' }));
    await waitFor(() => expect(screen.queryByText(/not backed up by Time Machine/)).not.toBeInTheDocument());
  });
});
