import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import ShellSourcesCard from './ShellSourcesCard';
import toast from '../ui/Toast';
import { getSettings, patchSettingsSlice } from '../../services/apiSystem.js';

vi.mock('../../services/apiSystem.js', () => ({ getSettings: vi.fn(), patchSettingsSlice: vi.fn() }));
vi.mock('../ui/Toast');

describe('ShellSourcesCard', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(cleanup);

  it('loads the current state and toggles it through the layeredIntelligence slice', async () => {
    getSettings.mockResolvedValue({ layeredIntelligence: {} });
    patchSettingsSlice.mockResolvedValue({});
    render(<ShellSourcesCard />);
    expect(await screen.findByText(/shell commands off/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Allow full-shell commands/ }));
    await waitFor(() => expect(screen.getByText(/shell commands on/i)).toBeInTheDocument());
    expect(patchSettingsSlice).toHaveBeenCalledWith('layeredIntelligence', { trustShellSources: true }, { silent: true });
    expect(toast.success).toHaveBeenCalled();
  });

  it('shows on when the setting is true', async () => {
    getSettings.mockResolvedValue({ layeredIntelligence: { trustShellSources: true } });
    render(<ShellSourcesCard />);
    expect(await screen.findByText(/shell commands on/i)).toBeInTheDocument();
  });

  it('surfaces a host-control refusal inline and keeps the state', async () => {
    getSettings.mockResolvedValue({});
    patchSettingsSlice.mockRejectedValue(new Error('HOST_CONTROL_FORBIDDEN'));
    render(<ShellSourcesCard />);
    fireEvent.click(await screen.findByRole('button', { name: /Allow full-shell commands/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('HOST_CONTROL_FORBIDDEN');
    expect(screen.getByText(/shell commands off/i)).toBeInTheDocument();
  });

  it('does not report off when the load fails', async () => {
    getSettings.mockRejectedValue(new Error('boom'));
    render(<ShellSourcesCard />);
    expect(await screen.findByText(/Could not load/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});
