import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from '../lib/router/index.js';

vi.mock('../services/apiWorkspaceContexts.js', () => ({
  listWorkspaceContexts: vi.fn(),
  getWorkspaceContext: vi.fn(),
  saveWorkspaceContext: vi.fn(),
  restoreWorkspaceContext: vi.fn(),
  deleteWorkspaceContext: vi.fn(),
}));
vi.mock('../components/ui/Toast');

import WorkspaceContexts from './WorkspaceContexts';
import { listWorkspaceContexts, getWorkspaceContext, restoreWorkspaceContext } from '../services/apiWorkspaceContexts.js';

import { useParams } from '../lib/router/index.js';
const ShellProbe = () => <div>shell {useParams().id}</div>;

const renderPage = async (path = '/workspace-contexts') => {
  render(<MemoryRouter initialEntries={[path]}><Routes><Route path="/workspace-contexts/:appId?" element={<WorkspaceContexts />} /><Route path="/shell/:id" element={<ShellProbe />} /></Routes></MemoryRouter>);
  await act(async () => {});
};

describe('WorkspaceContexts list', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows the empty copy only for a successful empty read', async () => {
    listWorkspaceContexts.mockResolvedValue({ contexts: [] });
    await renderPage();
    expect(await screen.findByText(/No active projects/)).toBeInTheDocument();
  });

  it('shows a Retry instead of the empty copy on a failed read, and recovers on Retry', async () => {
    listWorkspaceContexts.mockRejectedValueOnce(new Error('503 down')).mockResolvedValue({
      contexts: [{ appId: 'app-1', appName: 'Example App', saved: null }],
    });
    await renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load workspace projects');
    expect(screen.queryByText(/No active projects/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Example App')).toBeInTheDocument();
  });
});

const detail = {
  appId: 'app-1', appName: 'Example App', isRepo: true, branch: 'main', dirty: false,
  shellSessions: [], tasks: [], saved: { savedAt: new Date().toISOString(), branch: 'feat', shellSessionIds: ['s1', 's2'], taskIds: [] },
};

describe('WorkspaceContexts detail', () => {
  beforeEach(() => vi.clearAllMocks());

  it('renders a not-found fallback with the back link on a 404', async () => {
    getWorkspaceContext.mockRejectedValue(Object.assign(new Error('not found'), { status: 404 }));
    await renderPage('/workspace-contexts/stale');
    expect(screen.getByText('No project with this id')).toBeInTheDocument();
    expect(screen.getByText('← All projects')).toBeInTheDocument();
  });

  it('renders the error with Retry on a 500 and recovers', async () => {
    getWorkspaceContext.mockRejectedValueOnce(Object.assign(new Error('boom'), { status: 500 })).mockResolvedValue(detail);
    await renderPage('/workspace-contexts/app-1');
    expect(screen.getByRole('alert')).toHaveTextContent('boom');
    expect(screen.getByText('← All projects')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Example App')).toBeInTheDocument();
  });

  it('shows live and gone shells and the branch line after Compare with now', async () => {
    getWorkspaceContext.mockResolvedValue(detail);
    restoreWorkspaceContext.mockResolvedValue({
      saved: detail.saved,
      restorable: { shellSessions: [{ sessionId: 's1', label: 'dev' }], missingShellSessionIds: ['s2'], branchMatches: false },
    });
    await renderPage('/workspace-contexts/app-1');
    fireEvent.click(await screen.findByRole('button', { name: /Compare with now/ }));
    const result = await screen.findByTestId('comparison-result');
    expect(result).toHaveTextContent('live');
    expect(result).toHaveTextContent('dev');
    expect(result).toHaveTextContent('gone');
    expect(result).toHaveTextContent('s2');
    expect(result).toHaveTextContent('Branch differs');
    fireEvent.click(screen.getByRole('button', { name: /Open/ }));
    expect(await screen.findByText('shell s1')).toBeInTheDocument();
  });

  it('disables Save and Delete while a compare is in flight', async () => {
    getWorkspaceContext.mockResolvedValue(detail);
    restoreWorkspaceContext.mockReturnValue(new Promise(() => {}));
    await renderPage('/workspace-contexts/app-1');
    fireEvent.click(await screen.findByRole('button', { name: /Compare with now/ }));
    expect(screen.getByRole('button', { name: /Save context/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled();
  });

  it('does not show a comparison computed against a different saved record', async () => {
    getWorkspaceContext.mockResolvedValueOnce(detail).mockResolvedValue({
      ...detail, saved: { ...detail.saved, savedAt: '2020-01-01T00:00:00.000Z' },
    });
    restoreWorkspaceContext.mockResolvedValue({
      saved: detail.saved,
      restorable: { shellSessions: [], missingShellSessionIds: ['s2'], branchMatches: true },
    });
    await renderPage('/workspace-contexts/app-1');
    fireEvent.click(await screen.findByRole('button', { name: /Compare with now/ }));
    await act(async () => {});
    expect(screen.queryByTestId('comparison-result')).toBeNull();
  });
});
