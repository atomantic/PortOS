import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route, Navigate, useLocation } from '../lib/router/index.js';

vi.mock('../services/apiNotes.js', () => ({
  getNotesVaults: vi.fn(),
  scanNotesVault: vi.fn(),
  getNote: vi.fn(),
  updateNote: vi.fn(),
  deleteNote: vi.fn(),
}));

vi.mock('../services/apiSystem.js', () => ({
  recheckFolderAccessHealth: vi.fn(async () => undefined),
}));

vi.mock('../services/apiAgents.js', () => ({
  getCosJobs: vi.fn(async () => ({ jobs: [] })),
  triggerCosJob: vi.fn(),
}));
vi.mock('../components/wiki/tabs/SearchTab', () => ({ default: () => <div>search</div> }));
vi.mock('../components/wiki/tabs/GraphTab', () => ({ default: () => <div>graph</div> }));
vi.mock('../components/wiki/tabs/LogTab', () => ({ default: () => <div>log</div> }));

import Wiki, { TABS } from './Wiki';
import { getNotesVaults, scanNotesVault, getNote, updateNote, deleteNote } from '../services/apiNotes.js';
import { expectPageNavTabs } from '../test/pageNavTabAssertions.js';

describe('Wiki TABS ↔ nav manifest', () => {
  it('renders the wiki tabGroup in page order with a presentation entry each', () => {
    expectPageNavTabs(TABS, [
      'overview:Overview', 'browse:Browse', 'search:Search', 'graph:Graph', 'log:Log',
    ]);
  });

  it('uses compact icon-only tab labels below sm so all five sections fit on phones', async () => {
    renderWiki('/wiki/overview');
    const overviewTab = await screen.findByRole('tab', { name: 'Overview' });
    expect(overviewTab.className).toContain('max-sm:min-w-[44px]');
  });
});

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="location">{loc.pathname + loc.search}</div>;
}

// Mirrors App.jsx's RedirectWithSearch so the base /wiki redirect keeps ?vault=.
function RedirectWithSearch({ to }) {
  const { search, hash } = useLocation();
  return <Navigate to={`${to}${search}${hash}`} replace />;
}

const renderWiki = (initialEntry) =>
  render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <LocationProbe />
      <Routes>
        <Route path="/wiki" element={<RedirectWithSearch to="/wiki/overview" />} />
        <Route path="/wiki/:tab" element={<Wiki />} />
      </Routes>
    </MemoryRouter>,
  );

beforeEach(() => {
  vi.resetAllMocks();
  getNotesVaults.mockResolvedValue([
    { id: 'vault-a', name: 'Vault A' },
    { id: 'vault-b', name: 'Vault B' },
  ]);
  scanNotesVault.mockResolvedValue({ notes: [] });
});

const noteA = {
  path: 'wiki/index.md', name: 'Example A', folder: 'wiki', content: 'Example A body',
  size: 14, modifiedAt: '2026-01-01T00:00:00Z',
};
const noteB = { ...noteA, name: 'Example B', content: 'Example B body' };
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

describe('Wiki vault editor isolation', () => {
  beforeEach(() => {
    scanNotesVault.mockImplementation(async id => ({ notes: [id === 'vault-a' ? noteA : noteB] }));
    getNote.mockImplementation(async id => id === 'vault-a' ? noteA : noteB);
    updateNote.mockImplementation(async (id, path, content) => ({ ...(id === 'vault-a' ? noteA : noteB), path, content }));
    deleteNote.mockResolvedValue(null);
  });

  const switchToB = () => fireEvent.change(screen.getByRole('combobox', { name: 'Vault' }), { target: { value: 'vault-b' } });
  const openA = () => renderWiki('/wiki/browse?vault=vault-a&note=wiki%2Findex.md');

  it('loads the destination note before editing or deleting a shared path in another vault', async () => {
    openA();
    await screen.findByText(noteA.content);
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Note content' }), { target: { value: 'Example A draft' } });

    switchToB();
    // A dirty draft parks the vault switch behind a confirm (#24352).
    expect(screen.getByTestId('location')).toHaveTextContent('vault=vault-a');
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    await screen.findByText(noteB.content);
    expect(screen.queryByRole('textbox', { name: 'Note content' })).not.toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/wiki/browse?vault=vault-b&note=wiki%2Findex.md');
    expect(getNote).toHaveBeenCalledWith('vault-b', noteB.path, { silent: true });

    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByRole('textbox', { name: 'Note content' })).toHaveValue(noteB.content);
    fireEvent.change(screen.getByRole('textbox', { name: 'Note content' }), { target: { value: 'Example B edited' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Example B edited');
    expect(updateNote.mock.calls).toEqual([['vault-b', noteB.path, 'Example B edited', expect.objectContaining({ force: false })]]);

    fireEvent.click(screen.getByRole('button', { name: 'Delete note' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(deleteNote).toHaveBeenCalledWith('vault-b', noteB.path));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/wiki/browse?vault=vault-b'));
  });

  it('ignores a previous vault scan and note read that finish after the destination has loaded', async () => {
    const scanA = deferred();
    const readA = deferred();
    scanNotesVault.mockImplementation(id => id === 'vault-a' ? scanA.promise : Promise.resolve({ notes: [noteB] }));
    getNote.mockImplementation(id => id === 'vault-a' ? readA.promise : Promise.resolve(noteB));
    openA();
    await waitFor(() => expect(getNote).toHaveBeenCalledWith('vault-a', noteA.path, { silent: true }));

    switchToB();
    await screen.findByText(noteB.content);
    await act(async () => {
      scanA.resolve({ notes: [noteA] });
      readA.resolve(noteA);
    });
    expect(screen.getByText(noteB.content)).toBeInTheDocument();
    expect(screen.queryByText(noteA.name)).not.toBeInTheDocument();
    expect(screen.queryByText(noteA.content)).not.toBeInTheDocument();
  });

  it('keeps a destination draft intact when a previous vault save completes', async () => {
    const saveA = deferred();
    updateNote.mockReturnValue(saveA.promise);
    openA();
    await screen.findByText(noteA.content);
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(updateNote).toHaveBeenCalledWith('vault-a', noteA.path, noteA.content, expect.objectContaining({ force: false })));

    switchToB();
    await screen.findByText(noteB.content);
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByRole('textbox', { name: 'Note content' }), { target: { value: 'Example B draft' } });
    await act(async () => { saveA.resolve({ ...noteA, content: 'Example A saved' }); });
    expect(screen.getByRole('textbox', { name: 'Note content' })).toHaveValue('Example B draft');
    expect(scanNotesVault.mock.calls.filter(([id]) => id === 'vault-a')).toHaveLength(1);
    expect(screen.getByTestId('location')).toHaveTextContent('/wiki/browse?vault=vault-b&note=wiki%2Findex.md');
  });

  it('keeps the URL-selected page when an earlier note read in the same vault finishes late', async () => {
    const readA = deferred();
    const second = { ...noteA, path: 'wiki/second.md', name: 'Second page', content: 'Second page body' };
    scanNotesVault.mockResolvedValue({ notes: [noteA, second] });
    getNote.mockImplementation((_id, path) => path === noteA.path ? readA.promise : Promise.resolve(second));
    openA();
    fireEvent.click(await screen.findByRole('button', { name: second.name }));
    await screen.findByText(second.content);
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Example second-note draft' } });
    await act(async () => { readA.resolve(noteA); });
    expect(screen.getByRole('textbox')).toHaveValue('Example second-note draft');
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
    expect(screen.queryByText(noteA.content)).not.toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('note=wiki%2Fsecond.md');
  });

  it('shows an unavailable destination note without retaining the previous editor or repeatedly fetching', async () => {
    getNote.mockImplementation(id => id === 'vault-a' ? Promise.resolve(noteA) : Promise.reject(new Error('Note not found')));
    openA();
    await screen.findByText(noteA.content);
    switchToB();
    await screen.findByText('Note is unavailable');
    expect(screen.queryByRole('button', { name: 'Edit' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete note' })).not.toBeInTheDocument();
    await act(async () => {});
    expect(getNote.mock.calls.filter(([id]) => id === 'vault-b')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Back to list' }));
    expect(screen.getByText('Select a page to view')).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('/wiki/browse?vault=vault-b');
  });
});

describe('Wiki vault URL wiring', () => {
  it('defaults to the first vault when no ?vault= param is present', async () => {
    renderWiki('/wiki/overview');
    await waitFor(() => expect(scanNotesVault).toHaveBeenLastCalledWith('vault-a', { limit: 1000, silent: true }));
    // scanNotesVault is fired by a separate effect keyed on the selected vault id;
    // wait for that async side-effect rather than asserting it synchronously — the
    // passive effect can lag the committed overview render under full-suite load (#2643).
    await waitFor(() => expect(scanNotesVault).toHaveBeenCalledWith('vault-a', { limit: 1000, silent: true }));
  });

  it('restores the selected vault from the ?vault= param', async () => {
    renderWiki('/wiki/overview?vault=vault-b');
    await waitFor(() => expect(scanNotesVault).toHaveBeenLastCalledWith('vault-b', { limit: 1000, silent: true }));
  });

  it('preserves ?vault= through the base /wiki redirect', async () => {
    renderWiki('/wiki?vault=vault-b');
    await waitFor(() =>
      expect(screen.getByTestId('location')).toHaveTextContent('/wiki/overview?vault=vault-b'),
    );
    await waitFor(() => expect(scanNotesVault).toHaveBeenLastCalledWith('vault-b', { limit: 1000, silent: true }));
  });

  it('writes the chosen vault to the URL when selecting from the dropdown', async () => {
    renderWiki('/wiki/overview');
    await waitFor(() => expect(scanNotesVault).toHaveBeenLastCalledWith('vault-a', { limit: 1000, silent: true }));
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'vault-b' } });
    await waitFor(() =>
      expect(screen.getByTestId('location')).toHaveTextContent('/wiki/overview?vault=vault-b'),
    );
    await waitFor(() => expect(scanNotesVault).toHaveBeenLastCalledWith('vault-b', { limit: 1000, silent: true }));
  });

  it('renders a not-found fallback for a stale/deleted vault id', async () => {
    renderWiki('/wiki/overview?vault=deleted');
    await waitFor(() => expect(screen.getByText('Vault not found')).toBeInTheDocument());
    expect(scanNotesVault).not.toHaveBeenCalled();
    // Clearing the param recovers the default vault.
    fireEvent.click(screen.getByRole('button', { name: /show default vault/i }));
    await waitFor(() => expect(scanNotesVault).toHaveBeenLastCalledWith('vault-a', { limit: 1000, silent: true }));
  });
});

describe('Wiki vault load failure (#10279)', () => {
  it('does not claim no vault is connected when the vault list fails, and retries', async () => {
    getNotesVaults.mockRejectedValueOnce(new Error('offline'));
    renderWiki('/wiki/overview');

    expect(await screen.findByText('Could not load Obsidian vaults.')).toBeInTheDocument();
    expect(screen.queryByText('No Obsidian vaults connected')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText('Could not load Obsidian vaults.')).not.toBeInTheDocument());
    expect(getNotesVaults).toHaveBeenCalledTimes(2);
  });
});

describe('Wiki vault scan', () => {
  const wikiNotes = (from, count) => Array.from({ length: count }, (_, i) => ({
    name: `Page ${from + i}`, path: `wiki/concepts/page-${from + i}.md`, folder: 'wiki/concepts',
  }));

  it('counts wiki pages past the first scan page', async () => {
    scanNotesVault.mockImplementation(async (_id, { offset = 0 }) => ({
      notes: offset ? wikiNotes(1000, 5) : wikiNotes(0, 1000), total: 1005,
    }));
    renderWiki('/wiki/overview?vault=vault-a');
    expect(await screen.findByText('1005 wiki pages')).toBeInTheDocument();
  });

  it('disables write actions and withholds empty states and counts until a retry succeeds', async () => {
    scanNotesVault.mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ notes: wikiNotes(0, 2), total: 2 });
    renderWiki('/wiki/overview?vault=vault-a');
    expect(await screen.findByRole('alert')).toHaveTextContent("Could not load this vault's notes");
    expect(screen.getByText('— wiki pages')).toBeInTheDocument();
    expect(screen.getByText('— sources')).toBeInTheDocument();
    expect(screen.getAllByText('—')).toHaveLength(7);
    expect(screen.queryByText(/No wiki pages yet/)).not.toBeInTheDocument();
    expect(screen.queryByText('No lint report yet')).not.toBeInTheDocument();
    for (const name of ['Add raw source', 'Run maintenance now']) {
      const action = screen.getByRole('button', { name });
      expect(action).toBeDisabled();
      expect(action).toHaveAttribute('title', 'offline');
    }
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('2 wiki pages')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add raw source' })).toBeEnabled();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each(['overview', 'browse', 'graph'])('shows Full Disk Access guidance in %s and rechecks the scan', async tab => {
    scanNotesVault.mockRejectedValueOnce(Object.assign(new Error('macOS denied folder access.'), {
      code: 'MACOS_ACCESS_DENIED',
      context: { fullDiskAccess: {
        paths: ['/example/bin/node'],
        launchedBy: 'launchd',
        settingsUrl: 'x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles',
      } },
    })).mockResolvedValue({ notes: wikiNotes(0, 2), total: 2 });
    renderWiki(`/wiki/${tab}?vault=vault-a`);
    const banner = within(await screen.findByRole('alert'));
    expect(banner.getByText('/example/bin/node')).toBeInTheDocument();
    expect(banner.getByRole('link', { name: 'Open Full Disk Access settings' })).toBeInTheDocument();
    fireEvent.click(banner.getByRole('button', { name: 'Recheck' }));
    expect(await screen.findByText('2 wiki pages')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    if (tab === 'graph') expect(screen.getByText('graph')).toBeInTheDocument();
  });
});
