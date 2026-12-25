import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

import { MemoryRouter } from '../lib/router/index.js';

const api = vi.hoisted(() => ({
  getApps: vi.fn(),
  saveRuntimeStartupList: vi.fn(),
  executeCommand: vi.fn(),
}));

vi.mock('../services/apiApps.js', () => ({ getApps: api.getApps }));
vi.mock('../services/apiLocalLlm.js', () => ({ saveRuntimeStartupList: api.saveRuntimeStartupList }));
vi.mock('../services/apiCommands.js', () => ({ executeCommand: api.executeCommand }));
vi.mock('../components/apps/tabs/ProcessesTab', () => ({
  default: () => <div data-testid="processes-tab">Processes Tab</div>,
}));
vi.mock('../components/ui/Toast');
import toast from '../components/ui/Toast';
vi.mock('./AgentsPage', () => ({
  default: () => <p>Running AI agents</p>,
}));

import { ProcessesPage } from './ProcessesPage';

describe('ProcessesPage list resources (#12171)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('shows error row with Retry when managed apps fail to load, and recovers on retry', async () => {
    api.getApps.mockRejectedValueOnce(new Error('pm2 offline'));

    render(<MemoryRouter initialEntries={['/devtools/processes']}><ProcessesPage /></MemoryRouter>);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load managed apps — pm2 offline');

    api.getApps.mockResolvedValueOnce([{ id: 'app-1', name: 'App 1', pm2ProcessNames: ['portos-app-1'] }]);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    await waitFor(() => {
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    });
    expect(screen.getByTestId('processes-tab')).toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Processes' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /PM2 Save/ })).toBeInTheDocument();
  });

  it('opens the agent tab without loading PM2 and switches back to the PM2 view', async () => {
    api.getApps.mockResolvedValue([]);
    render(<MemoryRouter initialEntries={['/devtools/processes/agents']}><ProcessesPage /></MemoryRouter>);

    expect(screen.getByRole('tab', { name: 'AI Agents', selected: true })).toBeInTheDocument();
    expect(screen.getByText('Running AI agents')).toBeInTheDocument();
    expect(api.getApps).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /PM2 Save/ })).not.toBeInTheDocument();
    expect(screen.getByRole('tablist', { name: 'Process views' }).parentElement.className).toContain('shrink-0 px-3 sm:px-4');
    fireEvent.click(screen.getByRole('tab', { name: 'Background Processes' }));
    expect(await screen.findByText('No managed apps configured.')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Background Processes', selected: true })).toBeInTheDocument();
    const save = screen.getByRole('button', { name: /PM2 Save/ });
    expect(screen.getByRole('heading', { level: 1, name: 'Processes' }).closest('.border-b')).toContainElement(save);
  });

  it('shows empty copy when managed apps list is empty', async () => {
    api.getApps.mockResolvedValue([]);

    render(<MemoryRouter initialEntries={['/devtools/processes']}><ProcessesPage /></MemoryRouter>);

    expect(await screen.findByText('No managed apps configured.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByTestId('processes-tab')).toBeInTheDocument();
  });

  it('saves the PM2 list through the runtime endpoint and reports success after it resolves', async () => {
    api.getApps.mockResolvedValue([]);
    let resolveSave;
    api.saveRuntimeStartupList.mockImplementation(() => new Promise((resolve) => { resolveSave = resolve; }));
    render(<MemoryRouter initialEntries={['/devtools/processes']}><ProcessesPage /></MemoryRouter>);

    await screen.findByText('No managed apps configured.');
    fireEvent.click(screen.getByRole('button', { name: 'PM2 Save' }));
    expect(api.saveRuntimeStartupList).toHaveBeenCalledWith({ silent: true });
    expect(api.executeCommand).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    resolveSave();
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('PM2 process list saved'));
  });

  it('shows the shared error toast and no success toast when the PM2 save fails', async () => {
    api.getApps.mockResolvedValue([]);
    api.saveRuntimeStartupList.mockRejectedValue(new Error('save failed'));
    render(<MemoryRouter initialEntries={['/devtools/processes']}><ProcessesPage /></MemoryRouter>);

    await screen.findByText('No managed apps configured.');
    fireEvent.click(screen.getByRole('button', { name: 'PM2 Save' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('save failed'));
    expect(toast.success).not.toHaveBeenCalled();
    expect(api.executeCommand).not.toHaveBeenCalled();
  });
});
