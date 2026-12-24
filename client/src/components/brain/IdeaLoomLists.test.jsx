import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from '../../lib/router/index.js';

vi.mock('../../services/apiBrain.js', () => ({
  getIdeaLoomLists: vi.fn(),
  getIdeaLoomSettings: vi.fn(),
  createIdeaLoomList: vi.fn(),
  updateIdeaLoomList: vi.fn(),
  deleteIdeaLoomList: vi.fn(),
  importIdeaLoomFromObsidian: vi.fn(),
  syncIdeaLoomToObsidian: vi.fn(),
  updateIdeaLoomSettings: vi.fn(),
}));
vi.mock('../../services/apiNotes.js', () => ({
  getNotesVaults: vi.fn(),
}));
vi.mock('../ui/Toast');

import {
  getIdeaLoomLists,
  getIdeaLoomSettings,
  updateIdeaLoomSettings,
  syncIdeaLoomToObsidian,
  createIdeaLoomList,
  updateIdeaLoomList,
  deleteIdeaLoomList,
  importIdeaLoomFromObsidian,
} from '../../services/apiBrain.js';
import { getNotesVaults } from '../../services/apiNotes.js';
import toast from '../ui/Toast';
import IdeaLoomLists from './IdeaLoomLists';

function Location() {
  return <output data-testid="location">{useLocation().search}</output>;
}

function renderPanel(entry = '/brain/ideas') {
  return render(<MemoryRouter initialEntries={[entry]}><IdeaLoomLists /><Location /></MemoryRouter>);
}

// A stored list carries record metadata the strict list API refuses on the way
// back in — every test that saves asserts the payload stayed schema-shaped.
const storedList = (overrides = {}) => ({
  id: 'list-1',
  schemaVersion: 1,
  title: 'Launch ideas',
  prompt: 'What should we launch?',
  category: 'product',
  help: '',
  status: 'draft',
  ideas: ['First', 'Second'],
  sync: { noteHash: 'abc' },
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  getIdeaLoomLists.mockResolvedValue([]);
  getIdeaLoomSettings.mockResolvedValue({ enabled: false, obsidianVaultId: null, autoSync: false });
  getNotesVaults.mockResolvedValue([{ id: 'vault-1', name: 'Example Vault' }]);
});

describe('IdeaLoomLists', () => {
  it('opts into vault sync and automatic export one explicit step at a time', async () => {
    updateIdeaLoomSettings
      .mockResolvedValueOnce({ enabled: true, obsidianVaultId: null, autoSync: false })
      .mockResolvedValueOnce({ enabled: true, obsidianVaultId: 'vault-1', autoSync: false })
      .mockResolvedValueOnce({ enabled: true, obsidianVaultId: 'vault-1', autoSync: true });
    renderPanel();

    // The auto-sync toggle stays out of reach until sync is on AND a vault is
    // chosen, so it can never be enabled against an unconfigured integration.
    fireEvent.click(await screen.findByLabelText('Sync with an Obsidian vault'));
    await waitFor(() => expect(screen.queryByLabelText('Vault')).toBeTruthy());
    expect(screen.queryByLabelText(/Export automatically/)).toBeNull();

    fireEvent.change(screen.getByLabelText('Vault'), { target: { value: 'vault-1' } });
    const autoSync = await screen.findByLabelText(/Export automatically/);
    fireEvent.click(autoSync);

    await waitFor(() => expect(updateIdeaLoomSettings).toHaveBeenLastCalledWith({ autoSync: true }, expect.anything()));
  });

  it('shows a retryable error instead of an empty vault picker when the vault list fails to load', async () => {
    getIdeaLoomSettings.mockResolvedValue({ enabled: true, obsidianVaultId: 'vault-1', autoSync: false });
    getNotesVaults.mockRejectedValueOnce(new Error('vault service down'));
    renderPanel();

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load Obsidian vaults');
    expect(screen.queryByLabelText('Vault')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    const picker = await screen.findByLabelText('Vault');
    expect(picker).toHaveValue('vault-1');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('offers explicit recovery only after an exchange reports a deleted note', async () => {
    getIdeaLoomSettings.mockResolvedValue({ enabled: true, obsidianVaultId: 'vault-1', autoSync: false });
    syncIdeaLoomToObsidian
      .mockResolvedValueOnce({ counts: { exported: 0, missing: 1 } })
      .mockResolvedValueOnce({ counts: { exported: 1, missing: 0 } });
    renderPanel();

    expect(screen.queryByText(/Recreate/)).toBeNull();
    fireEvent.click(await screen.findByText('Export to Obsidian'));

    const recover = await screen.findByText('Recreate 1 deleted note');
    fireEvent.click(recover);

    await waitFor(() => expect(syncIdeaLoomToObsidian)
      .toHaveBeenLastCalledWith(null, expect.objectContaining({ recreateMissing: true })));
    // The first, automatic-shaped export must NOT have asked for a recreate.
    expect(syncIdeaLoomToObsidian.mock.calls[0][1]).not.toHaveProperty('recreateMissing');
    await waitFor(() => expect(screen.queryByText(/Recreate/)).toBeNull());
  });

  it('keeps local list editing available while vault sync is disabled', async () => {
    createIdeaLoomList.mockResolvedValue({ id: 'list-1', title: 'Launch ideas', prompt: 'Why?', category: 'product', status: 'draft', ideas: ['One'] });
    renderPanel();

    expect(await screen.findByText('Vault sync is disabled. Local lists remain available.')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Create IdeaLoom list'));
    fireEvent.change(screen.getByLabelText(/Title/), { target: { value: 'Launch ideas' } });
    fireEvent.change(screen.getByLabelText(/Prompt/), { target: { value: 'Why?' } });
    fireEvent.change(screen.getByLabelText(/Category/), { target: { value: 'product' } });
    fireEvent.change(screen.getByLabelText('New idea'), { target: { value: 'One' } });
    fireEvent.click(screen.getByLabelText('Add idea'));
    fireEvent.click(screen.getByText('Save list'));

    await waitFor(() => expect(createIdeaLoomList).toHaveBeenCalledWith(
      { title: 'Launch ideas', prompt: 'Why?', category: 'product', status: 'draft', help: '', ideas: ['One'] },
      { silent: true },
    ));
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('?list=list-1'));
  });

  it('tells the user the integration is on but unbound when no vault is selected', async () => {
    getIdeaLoomSettings.mockResolvedValue({ enabled: true, obsidianVaultId: null, autoSync: false });
    getIdeaLoomLists.mockResolvedValue([storedList()]);
    renderPanel();

    expect(await screen.findByText('No Obsidian vault is selected. Local lists remain available.')).toBeTruthy();
    // The notice is advisory: the list is still selectable and editable.
    fireEvent.click(screen.getByText('Launch ideas'));
    expect(await screen.findByLabelText('Idea 1')).toBeTruthy();
  });

  it('keeps idea inputs mounted while typing and reordering, and marks the active list', async () => {
    getIdeaLoomLists.mockResolvedValue([storedList()]);
    renderPanel('/brain/ideas?list=list-1');

    const selectedList = await screen.findByRole('button', { name: /Launch ideas/ });
    expect(selectedList).toHaveAttribute('aria-current', 'true');
    const input = await screen.findByLabelText('Idea 1');
    input.focus();
    for (const character of 'First idea') {
      fireEvent.change(input, { target: { value: `${input.value}${character}` } });
      expect(screen.getByLabelText('Idea 1')).toBe(input);
      expect(input).toHaveFocus();
    }
    fireEvent.click(screen.getByLabelText('Move idea 2 up'));
    expect(screen.getByLabelText('Idea 2')).toBe(input);
    expect(input).toHaveFocus();
  });

  it('keeps what an import brought when unsaved changes are saved after it', async () => {
    getIdeaLoomSettings.mockResolvedValue({ enabled: true, obsidianVaultId: 'vault-1', autoSync: false });
    const imported = storedList({ ideas: ['First', 'Second', 'Written in Obsidian'], updatedAt: '2026-01-03T00:00:00.000Z' });
    getIdeaLoomLists.mockResolvedValueOnce([storedList()]).mockResolvedValue([imported]);
    importIdeaLoomFromObsidian.mockResolvedValue({ counts: { imported: 1 } });
    updateIdeaLoomList.mockResolvedValue({ ...imported, title: 'Spring launch' });
    renderPanel('/brain/ideas?list=list-1');

    fireEvent.change(await screen.findByLabelText(/Title/), { target: { value: 'Spring launch' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Import from Obsidian' }));
    expect(await screen.findByLabelText('Idea 3')).toHaveValue('Written in Obsidian');
    expect(screen.getByLabelText(/Title/)).toHaveValue('Spring launch');
    fireEvent.click(screen.getByText('Save list'));

    await waitFor(() => expect(updateIdeaLoomList).toHaveBeenCalledWith('list-1', { title: 'Spring launch' }, { silent: true }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('List saved'));
    expect(screen.getByLabelText('Idea 3')).toHaveValue('Written in Obsidian');
  });

  it('offers explicit exchange controls only for a configured vault', async () => {
    getIdeaLoomSettings.mockResolvedValue({ enabled: true, obsidianVaultId: 'vault-1', autoSync: false });
    getIdeaLoomLists.mockResolvedValue([storedList()]);
    syncIdeaLoomToObsidian.mockResolvedValue({ counts: { exported: 1, skipped: 0 } });
    renderPanel();

    fireEvent.click(await screen.findByRole('button', { name: 'Export to Obsidian' }));
    await waitFor(() => expect(syncIdeaLoomToObsidian).toHaveBeenCalledWith(null, { silent: true }));
    expect(await screen.findByText(/Last exchange: 0 imported · 1 exported/)).toBeTruthy();
  });

  it('reports exchange problems instead of showing a successful completion', async () => {
    getIdeaLoomSettings.mockResolvedValue({ enabled: true, obsidianVaultId: 'vault-1', autoSync: false });
    syncIdeaLoomToObsidian.mockResolvedValue({ counts: { failed: 1 } });
    renderPanel();

    fireEvent.click(await screen.findByRole('button', { name: 'Export to Obsidian' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('IdeaLoom export complete with 1 issue'));
    expect(toast.success).not.toHaveBeenCalledWith('IdeaLoom export complete');
  });

  it('does not report an unread settings fetch as a disabled integration', async () => {
    getIdeaLoomSettings.mockRejectedValue(new Error('Server unreachable'));
    renderPanel();

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load IdeaLoom settings');
    expect(screen.getByRole('button', { name: 'Create IdeaLoom list' })).toBeEnabled();
    expect(screen.queryByText('Vault sync is disabled. Local lists remain available.')).toBeNull();
  });

  it.each([false, true])('retries a failed lists read (has lists: %s)', async (hasLists) => {
    getIdeaLoomLists.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce(hasLists ? [storedList()] : []);
    renderPanel();

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load IdeaLoom lists');
    expect(screen.queryByText('No IdeaLoom lists yet.')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(hasLists ? 'Launch ideas' : 'No IdeaLoom lists yet.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps the last lists and selected editor when the post-exchange read fails', async () => {
    getIdeaLoomSettings.mockResolvedValue({ enabled: true, obsidianVaultId: 'vault-1', autoSync: false });
    getIdeaLoomLists.mockResolvedValueOnce([storedList()]).mockRejectedValueOnce(new Error('Offline'));
    syncIdeaLoomToObsidian.mockResolvedValue({ counts: { exported: 1 } });
    renderPanel('/brain/ideas?list=list-1');

    expect(await screen.findByDisplayValue('Launch ideas')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Export to Obsidian' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load IdeaLoom lists');
    expect(screen.getByRole('button', { name: /Launch ideas/ })).toBeInTheDocument();
    expect(screen.getByDisplayValue('Launch ideas')).toBeInTheDocument();
    expect(screen.queryByText('No IdeaLoom lists yet.')).not.toBeInTheDocument();
  });

  it('reorders a selected list locally and saves only what changed', async () => {
    getIdeaLoomLists.mockResolvedValue([storedList()]);
    updateIdeaLoomList.mockResolvedValue(storedList({ ideas: ['Second', 'First'] }));
    renderPanel();

    fireEvent.click(await screen.findByText('Launch ideas'));
    await screen.findByLabelText('Move idea 2 up');
    fireEvent.click(screen.getByLabelText('Move idea 2 up'));
    fireEvent.click(screen.getByText('Save list'));

    await waitFor(() => expect(updateIdeaLoomList).toHaveBeenCalledWith(
      'list-1',
      { ideas: ['Second', 'First'] },
      { silent: true },
    ));
    expect(screen.getByTestId('location').textContent).toBe('?list=list-1');
  });

  it('completes a list in one click without discarding unsaved edits', async () => {
    getIdeaLoomLists.mockResolvedValue([storedList()]);
    updateIdeaLoomList.mockResolvedValue(storedList({ status: 'completed', ideas: ['Renamed', 'Second'] }));
    renderPanel('/brain/ideas?list=list-1');

    fireEvent.change(await screen.findByLabelText('Idea 1'), { target: { value: 'Renamed' } });
    fireEvent.click(screen.getByLabelText('Mark list completed'));

    await waitFor(() => expect(updateIdeaLoomList).toHaveBeenCalledWith(
      'list-1',
      expect.objectContaining({ status: 'completed', ideas: ['Renamed', 'Second'] }),
      { silent: true },
    ));
    expect(await screen.findByLabelText('Mark list draft')).toBeTruthy();
  });

  it('names the missing required field instead of posting an invalid list', async () => {
    renderPanel();

    fireEvent.click(await screen.findByLabelText('Create IdeaLoom list'));
    fireEvent.change(screen.getByLabelText(/Title/), { target: { value: 'Launch ideas' } });
    fireEvent.click(screen.getByText('Save list'));

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('A list prompt is required'));
    expect(createIdeaLoomList).not.toHaveBeenCalled();
  });

  it('deletes a list behind an inline confirmation and drops it from the URL', async () => {
    getIdeaLoomLists.mockResolvedValue([storedList()]);
    deleteIdeaLoomList.mockResolvedValue(null);
    renderPanel('/brain/ideas?list=list-1');

    fireEvent.click(await screen.findByLabelText('Delete list'));
    fireEvent.click(screen.getByTitle('Delete list'));

    await waitFor(() => expect(deleteIdeaLoomList).toHaveBeenCalledWith('list-1', { silent: true }));
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe(''));
    expect(await screen.findByText('No IdeaLoom lists yet.')).toBeTruthy();
  });
  describe('unsaved edits', () => {
    const two = () => [storedList(), storedList({ id: 'list-2', title: 'Other list' })];

    it('asks before switching lists and keeps the edit when the user cancels', async () => {
      getIdeaLoomLists.mockResolvedValue(two());
      renderPanel('/brain/ideas?list=list-1');
      fireEvent.change(await screen.findByLabelText(/Title/), { target: { value: 'Edited title' } });

      fireEvent.click(screen.getByRole('button', { name: /Other list/ }));
      fireEvent.click(await screen.findByRole('button', { name: 'Keep editing' }));
      expect(screen.getByTestId('location').textContent).toBe('?list=list-1');
      expect(screen.getByDisplayValue('Edited title')).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /Other list/ }));
      fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
      await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('?list=list-2'));
      expect(await screen.findByDisplayValue('Other list')).toBeInTheDocument();
    });

    it('does not prompt when a clean list is switched', async () => {
      getIdeaLoomLists.mockResolvedValue(two());
      renderPanel('/brain/ideas?list=list-1');
      await screen.findByDisplayValue('Launch ideas');
      fireEvent.click(screen.getByRole('button', { name: /Other list/ }));
      await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('?list=list-2'));
      expect(screen.queryByRole('button', { name: 'Discard' })).toBeNull();
    });

    it('asks before the + button replaces a dirty selected list with a blank one', async () => {
      getIdeaLoomLists.mockResolvedValue(two());
      renderPanel('/brain/ideas?list=list-1');
      fireEvent.change(await screen.findByLabelText(/Title/), { target: { value: 'Edited title' } });

      fireEvent.click(screen.getByLabelText('Create IdeaLoom list'));
      expect(screen.getByDisplayValue('Edited title')).toBeInTheDocument();
      fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
      await waitFor(() => expect(screen.getByText('New list')).toBeInTheDocument());
      expect(screen.getByLabelText(/Title/)).toHaveValue('');
    });

    it('asks before + discards a dirty new-list draft', async () => {
      renderPanel();
      fireEvent.click(await screen.findByLabelText('Create IdeaLoom list'));
      fireEvent.change(screen.getByLabelText(/Title/), { target: { value: 'Half typed' } });

      fireEvent.click(screen.getByLabelText('Create IdeaLoom list'));
      expect(screen.getByLabelText(/Title/)).toHaveValue('Half typed');
      fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
      await waitFor(() => expect(screen.getByLabelText(/Title/)).toHaveValue(''));
    });

    it('keeps a dirty draft when an Obsidian exchange refreshes the lists', async () => {
      getIdeaLoomSettings.mockResolvedValue({ enabled: true, obsidianVaultId: 'vault-1', autoSync: false });
      getIdeaLoomLists.mockResolvedValueOnce([storedList()]).mockResolvedValueOnce([storedList({ updatedAt: '2026-02-01T00:00:00.000Z' })]);
      syncIdeaLoomToObsidian.mockResolvedValue({ counts: { exported: 1 } });
      renderPanel('/brain/ideas?list=list-1');
      fireEvent.change(await screen.findByLabelText(/Title/), { target: { value: 'Edited title' } });

      fireEvent.click(await screen.findByRole('button', { name: 'Export to Obsidian' }));
      await waitFor(() => expect(getIdeaLoomLists).toHaveBeenCalledTimes(2));
      await screen.findByText(/Last exchange/);
      expect(screen.getByLabelText(/Title/)).toHaveValue('Edited title');
    });
  });
});
