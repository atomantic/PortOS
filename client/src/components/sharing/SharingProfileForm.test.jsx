import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import SharingProfileForm from './SharingProfileForm.jsx';

vi.mock('../../services/apiSystem.js', () => ({
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
}));
vi.mock('../ui/Toast');

import toast from '../ui/Toast';
import { getSettings, updateSettings } from '../../services/apiSystem.js';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('SharingProfileForm', () => {
  it('loads the saved name and bio, and keeps Save disabled until an edit is made', async () => {
    getSettings.mockResolvedValue({ sharingDisplayName: 'Alex', sharingBio: 'hello' });
    render(<SharingProfileForm />);
    expect(await screen.findByDisplayValue('Alex')).toBeInTheDocument();
    expect(screen.getByDisplayValue('hello')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('saves trimmed values silently, toasts once, and clears dirty state', async () => {
    getSettings.mockResolvedValue({ sharingDisplayName: 'Alex', sharingBio: '' });
    updateSettings.mockResolvedValue({ sharingDisplayName: 'Sam', sharingBio: 'bio' });
    const user = userEvent.setup();
    render(<SharingProfileForm />);
    const name = await screen.findByLabelText('Display name');
    await user.clear(name);
    await user.type(name, '  Sam  ');
    await user.type(screen.getByLabelText(/Bio/), 'bio');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Saved'));
    expect(updateSettings).toHaveBeenCalledWith({ sharingDisplayName: 'Sam', sharingBio: 'bio' }, { silent: true });
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
  });

  it('keeps edits dirty and toasts the error when save fails', async () => {
    getSettings.mockResolvedValue({ sharingDisplayName: 'Alex', sharingBio: '' });
    updateSettings.mockRejectedValue(new Error('disk full'));
    const user = userEvent.setup();
    render(<SharingProfileForm />);
    const name = await screen.findByLabelText('Display name');
    await user.type(name, 'x');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('disk full'));
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });
});
