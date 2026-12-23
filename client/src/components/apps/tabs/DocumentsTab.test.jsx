import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { createMemoryRouter, MemoryRouter, RouterProvider } from '../../../lib/router/index.js';
import { toast, Toaster } from '../../ui/Toast';
import DocumentsTab from './DocumentsTab';

vi.mock('../../../services/apiApps.js', () => ({
  getAppDocuments: vi.fn(),
  getAppDocument: vi.fn(),
  saveAppDocument: vi.fn(),
}));

import { getAppDocument, getAppDocuments, saveAppDocument } from '../../../services/apiApps.js';

// Assert on the requested path only — the third arg is the shared request()
// options bag ({ silent: true }), not part of this component's contract.
const requestedPaths = () => getAppDocument.mock.calls.map(([, filename]) => filename);

const listing = {
  documents: [
    { filename: 'ARCHITECTURE.md', exists: true },
    { filename: 'README.md', exists: true },
    { filename: 'AGENTS.md', exists: false }
  ],
  docs: ['docs/API.md', 'docs/decisions/2026-01-01-choice.md'],
  hasPlanning: false
};

const renderTab = (initialPath = '/apps/app-1/documents') =>
  render(
    <MemoryRouter initialEntries={[initialPath]}>
      <DocumentsTab appId="app-1" repoPath="/repo/example" />
      <Toaster />
    </MemoryRouter>
  );

describe('DocumentsTab', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    toast.dismiss();
    getAppDocuments.mockResolvedValue(listing);
    getAppDocument.mockImplementation((_id, filename) =>
      Promise.resolve({ filename, content: `# ${filename}` }));
  });

  it('lists every root markdown file, not just the conventional four', async () => {
    renderTab();

    expect(await screen.findByRole('button', { name: /ARCHITECTURE\.md/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /README\.md/ })).toBeInTheDocument();
    // Auto-selects the first existing root document
    await waitFor(() => expect(requestedPaths()).toContain('ARCHITECTURE.md'));
  });

  it('groups the docs/ tree by directory and opens a nested file by its full path', async () => {
    renderTab();

    expect(await screen.findByText('docs/')).toBeInTheDocument();
    expect(screen.getByText('docs/decisions/')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /2026-01-01-choice\.md/ }));

    await waitFor(() => expect(requestedPaths()).toContain('docs/decisions/2026-01-01-choice.md'));
  });

  it('opens the document named by the URL instead of auto-selecting', async () => {
    renderTab('/apps/app-1/documents?doc=docs%2FAPI.md');

    await waitFor(() => expect(requestedPaths()).toEqual(['docs/API.md']));
  });

  it('renders an empty document as empty, not as a load failure', async () => {
    getAppDocument.mockResolvedValue({ filename: 'ARCHITECTURE.md', content: '' });

    renderTab();

    expect(await screen.findByText('This document is empty.')).toBeInTheDocument();
    expect(screen.queryByText('Failed to load document')).not.toBeInTheDocument();
  });

  it('retries a failed document load inside an alert and recovers the same document', async () => {
    getAppDocument
      .mockRejectedValueOnce(new Error('temporary failure'))
      .mockResolvedValueOnce({ filename: 'ARCHITECTURE.md', content: '# Recovered' });

    renderTab('/apps/app-1/documents?doc=ARCHITECTURE.md');

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Failed to load document');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(await screen.findByRole('heading', { name: 'Recovered' })).toBeInTheDocument();
    expect(requestedPaths()).toEqual(['ARCHITECTURE.md', 'ARCHITECTURE.md']);
  });

  it('still offers to create a conventional document the repo is missing', async () => {
    renderTab();

    expect(await screen.findByRole('button', { name: /AGENTS\.md/ })).toBeInTheDocument();
  });

  it('shows the empty state only when the root and docs/ are both empty', async () => {
    getAppDocuments.mockResolvedValue({ documents: [], docs: [], hasPlanning: false });

    renderTab();

    expect(await screen.findByText('No documents found')).toBeInTheDocument();
    expect(getAppDocument).not.toHaveBeenCalled();
  });

  it('reports a failed listing inside an alert instead of claiming the repo has no documents', async () => {
    getAppDocuments.mockRejectedValue(new Error('boom'));

    renderTab();

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(/Could not load the document list/);
    expect(screen.queryByText('No documents found')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('asks before another document drops unsaved edits and moves focus to the confirm prompt', async () => {
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    expect(screen.getByRole('heading', { level: 2, name: 'Documents' })).toBeInTheDocument();
    const editor = screen.getByRole('textbox', { name: 'Document content' });
    fireEvent.change(editor, { target: { value: 'typed text' } });

    fireEvent.click(screen.getByRole('button', { name: /README\.md/ }));
    expect(screen.getByRole('group', { name: 'Confirm discarding unsaved changes to ARCHITECTURE.md' })).toHaveFocus();
    expect(editor).toHaveValue('typed text');
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(requestedPaths()).not.toContain('README.md');

    fireEvent.click(screen.getByRole('button', { name: /README\.md/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(await screen.findByRole('heading', { name: 'README.md' })).toBeInTheDocument();
  });

  it('moves focus into the editor on Edit and back to Edit after Cancel', async () => {
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    expect(screen.getByRole('textbox', { name: 'Document content' })).toHaveFocus();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: 'Edit' })).toHaveFocus();
  });

  it('marks the open document and names docs/ entries by their full path', async () => {
    renderTab();
    const open = await screen.findByRole('button', { name: /ARCHITECTURE\.md/ });
    // The list renders before the auto-selection reaches the URL.
    await waitFor(() => expect(open).toHaveAttribute('aria-current', 'page'));
    expect(screen.getByRole('button', { name: /README\.md/ })).not.toHaveAttribute('aria-current');
    expect(screen.getByRole('button', { name: 'docs/API.md' })).toBeInTheDocument();
  });

  it('dismisses the discard prompt on Escape and keeps the typed edit', async () => {
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Document content' }), { target: { value: 'typed text' } });
    fireEvent.click(screen.getByRole('button', { name: /README\.md/ }));
    const prompt = screen.getByRole('group', { name: 'Confirm discarding unsaved changes to ARCHITECTURE.md' });

    fireEvent.keyDown(prompt, { key: 'Escape' });
    expect(prompt).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Document content' })).toHaveValue('typed text');
    expect(requestedPaths()).not.toContain('README.md');
  });

  it('confirms dirty Cancel and exits immediately when the editor is clean', async () => {
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Document content' }), { target: { value: 'typed text' } });

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByRole('button', { name: 'Keep editing' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Document content' })).toHaveValue('typed text');

    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('button', { name: 'Keep editing' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
  });

  it('returns to the open document when creating another is cancelled', async () => {
    renderTab();
    await screen.findByRole('button', { name: 'Edit' });
    fireEvent.click(await screen.findByRole('button', { name: /AGENTS\.md/ }));
    fireEvent.click(screen.getByRole('button', { name: /Cancel/ }));
    expect(screen.getByRole('button', { name: 'Edit' })).toBeInTheDocument();
  });

  it('shows the server refusal and preserves the draft when a save fails', async () => {
    const message = 'App is not a git repository';
    saveAppDocument.mockRejectedValueOnce(new Error(message));
    renderTab();

    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    const editor = screen.getByRole('textbox', { name: 'Document content' });
    fireEvent.change(editor, { target: { value: 'typed text' } });
    const save = screen.getByRole('button', { name: /Save & Commit/ });
    fireEvent.click(save);

    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(editor).toHaveValue('typed text');
    expect(save).toBeEnabled();
  });

  it('keeps a slow save out of the document opened meanwhile', async () => {
    let finish;
    saveAppDocument.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Document content' }), { target: { value: '# Saved text' } });
    fireEvent.click(screen.getByRole('button', { name: /Save & Commit/ }));
    fireEvent.click(screen.getByRole('button', { name: /README\.md/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await screen.findByRole('heading', { name: 'README.md' });

    await act(async () => { finish({ hash: 'abc1234' }); });
    expect(screen.getByRole('heading', { name: 'README.md' })).toBeInTheDocument();
    expect(screen.queryByText('Saved text')).not.toBeInTheDocument();
  });

  it('clears loading state and allows Create mode when ?doc= clears mid-fetch', async () => {
    let resolveDoc;
    getAppDocument.mockReturnValue(new Promise(resolve => { resolveDoc = resolve; }));

    const router = createMemoryRouter(
      [{ path: '/apps/app-1/documents', element: <DocumentsTab appId="app-1" repoPath="/repo/example" /> }],
      { initialEntries: ['/apps/app-1/documents', '/apps/app-1/documents?doc=ARCHITECTURE.md'] }
    );
    render(<RouterProvider router={router} />);

    expect(await screen.findByText('Loading document')).toBeInTheDocument();

    await act(async () => { await router.navigate(-1); });

    await waitFor(() => {
      expect(screen.queryByText('Loading document')).not.toBeInTheDocument();
    });
    expect(screen.getByText('Select a document to view')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /AGENTS\.md/ }));
    expect(screen.getByText('Editing AGENTS.md')).toBeInTheDocument();

    await act(async () => { resolveDoc({ filename: 'ARCHITECTURE.md', content: '# Stale' }); });
    expect(screen.getByText('Editing AGENTS.md')).toBeInTheDocument();
    expect(screen.queryByText('Stale')).not.toBeInTheDocument();
  });

  it('discards out-of-order fetchDocuments responses', async () => {
    let resolveSecond;
    let resolveThird;
    getAppDocuments
      .mockResolvedValueOnce(listing)
      .mockImplementationOnce(() => new Promise(resolve => { resolveSecond = resolve; }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveThird = resolve; }));

    renderTab('/apps/app-1/documents?doc=ARCHITECTURE.md');
    await screen.findByRole('button', { name: /ARCHITECTURE\.md/ });

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));

    await act(async () => {
      resolveThird({ documents: [{ filename: 'NEW.md', exists: true }], docs: [], hasPlanning: false });
    });
    expect(screen.getByRole('button', { name: /NEW\.md/ })).toBeInTheDocument();

    await act(async () => {
      resolveSecond({ documents: [{ filename: 'STALE.md', exists: true }], docs: [], hasPlanning: false });
    });
    expect(screen.getByRole('button', { name: /NEW\.md/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /STALE\.md/ })).not.toBeInTheDocument();
  });

  it('skips auto-selecting firstExisting while Create mode is active', async () => {
    getAppDocuments
      .mockResolvedValueOnce({ documents: [{ filename: 'AGENTS.md', exists: false }], docs: [], hasPlanning: false })
      .mockResolvedValueOnce(listing);

    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /Create AGENTS\.md/ }));
    expect(screen.getByText('Editing AGENTS.md')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await screen.findByRole('button', { name: /ARCHITECTURE\.md/ });

    expect(screen.getByText('Editing AGENTS.md')).toBeInTheDocument();
    expect(getAppDocument).not.toHaveBeenCalled();
  });
});
