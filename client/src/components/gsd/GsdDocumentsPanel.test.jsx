import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render as renderBare, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

const api = vi.hoisted(() => ({
  getGsdDocument: vi.fn(),
  saveGsdDocument: vi.fn(),
}));

const toastMock = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }));
vi.mock('../ui/Toast', () => ({ default: toastMock }));

vi.mock('../../services/apiGSD.js', () => ({
  getGsdDocument: api.getGsdDocument,
  saveGsdDocument: api.saveGsdDocument,
}));

import GsdDocumentsPanel from './GsdDocumentsPanel';

const render = (ui) => renderBare(ui, { wrapper: MemoryRouter });
const flushMicrotasks = () => new Promise(resolve => setTimeout(resolve, 0));

const renderPanel = (selectedDoc = 'PROJECT.md') => render(
  <GsdDocumentsPanel
    appId="example-app"
    selectedDoc={selectedDoc}
    onSelectDoc={vi.fn()}
  />
);

beforeEach(() => {
  vi.clearAllMocks();
});

describe('GsdDocumentsPanel document loading', () => {
  it('discards stale responses and loading state after switching documents', async () => {
    let resolveProject;
    let resolveRoadmap;
    api.getGsdDocument.mockImplementation((_appId, document) => (
      document === 'PROJECT.md'
        ? new Promise(resolve => { resolveProject = resolve; })
        : new Promise(resolve => { resolveRoadmap = resolve; })
    ));

    const { rerender } = renderPanel();
    await waitFor(() => expect(api.getGsdDocument).toHaveBeenCalledWith('example-app', 'PROJECT.md', { silent: true }));

    rerender(
      <GsdDocumentsPanel
        appId="example-app"
        selectedDoc="ROADMAP.md"
        onSelectDoc={vi.fn()}
      />
    );
    await waitFor(() => expect(api.getGsdDocument).toHaveBeenCalledWith('example-app', 'ROADMAP.md', { silent: true }));

    await act(async () => {
      resolveProject({ content: 'Project body' });
      await flushMicrotasks();
    });
    expect(screen.getByText('Loading document')).toBeInTheDocument();
    expect(screen.queryByText('Project body')).not.toBeInTheDocument();

    await act(async () => {
      resolveRoadmap({ content: 'Roadmap body' });
      await flushMicrotasks();
    });
    expect(screen.getByText('Roadmap body')).toBeInTheDocument();
    expect(screen.queryByText('Project body')).not.toBeInTheDocument();

    api.getGsdDocument.mockResolvedValue({ content: 'Roadmap body', revision: 'r1' });
    fireEvent.click(screen.getByRole('button', { name: /edit/i }));
    expect(await screen.findByRole('textbox', { name: 'Document content' })).toHaveValue('Roadmap body');
  });

  it('offers Create for a missing document and keeps an empty file distinct', async () => {
    api.getGsdDocument.mockResolvedValueOnce({ content: null });
    const { unmount } = renderPanel('ROADMAP.md');
    expect(await screen.findByRole('button', { name: /create/i })).toBeInTheDocument();
    expect(screen.getByText('Document not found')).toBeInTheDocument();
    unmount();

    api.getGsdDocument.mockResolvedValueOnce({ content: '' });
    renderPanel('ROADMAP.md');
    expect(await screen.findByRole('button', { name: /edit/i })).toBeInTheDocument();
    expect(screen.getByText('Document is empty')).toBeInTheDocument();
  });

  it('shows a load error with Retry, and no Create, when the read fails with a non-404', async () => {
    api.getGsdDocument.mockRejectedValueOnce(Object.assign(new Error('disk exploded'), { status: 500 }));
    renderPanel('ROADMAP.md');
    expect(await screen.findByRole('alert')).toHaveTextContent('disk exploded');
    expect(screen.queryByRole('button', { name: /create/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /edit/i })).not.toBeInTheDocument();

    api.getGsdDocument.mockResolvedValueOnce({ content: 'Roadmap body' });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Roadmap body')).toBeInTheDocument();
  });

  it('still offers Create when the read fails with a 404', async () => {
    api.getGsdDocument.mockRejectedValueOnce(Object.assign(new Error('Document not found'), { status: 404 }));
    renderPanel('ROADMAP.md');
    expect(await screen.findByRole('button', { name: /create/i })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('toasts the server message once when a save fails', async () => {
    api.getGsdDocument.mockResolvedValue({ content: 'Body', revision: 'r1' });
    api.saveGsdDocument.mockRejectedValueOnce(new Error('git commit refused'));
    renderPanel('ROADMAP.md');
    fireEvent.click(await screen.findByRole('button', { name: /edit/i }));
    await screen.findByRole('textbox', { name: 'Document content' });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /save/i })); });
    expect(api.saveGsdDocument).toHaveBeenCalledWith('example-app', 'ROADMAP.md', { content: 'Body', baseRevision: 'r1' }, { silent: true });
    expect(toastMock.error).toHaveBeenCalledTimes(1);
    expect(toastMock.error).toHaveBeenCalledWith('git commit refused');
  });

  it('asks before another document drops typed text', async () => {
    api.getGsdDocument.mockResolvedValue({ content: 'Body', revision: 'r1' });
    const onSelectDoc = vi.fn();
    render(<GsdDocumentsPanel appId="example-app" selectedDoc="ROADMAP.md" onSelectDoc={onSelectDoc} />);
    fireEvent.click(await screen.findByRole('button', { name: /edit/i }));
    fireEvent.change(await screen.findByRole('textbox', { name: 'Document content' }), { target: { value: 'typed' } });

    fireEvent.click(screen.getByRole('button', { name: 'State' }));
    expect(onSelectDoc).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(onSelectDoc).toHaveBeenCalledWith('STATE.md');
  });
});
