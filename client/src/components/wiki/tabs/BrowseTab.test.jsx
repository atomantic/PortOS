import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigate } from '../../../lib/router/index.js';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import BrowseTab from './BrowseTab';
import toast from '../../ui/Toast';
import { createNote, getNote, getNotesVaultTags, updateNote } from '../../../services/apiNotes.js';

vi.mock('../../../services/apiNotes.js');

const sampleNote = {
  path: 'wiki/sources/example.md',
  name: 'Example Source',
  folder: 'wiki/sources',
  content: '---\ntitle: Example Source\n---\n\nBody text.',
  size: 42,
  modifiedAt: new Date().toISOString(),
  frontmatter: {},
  tags: [],
  wikilinks: [],
  backlinks: [],
};

const linkedNote = { ...sampleNote, path: 'wiki/concepts/linked.md', name: 'linked', folder: 'wiki/concepts', content: 'Linked page body' };
const notes = [sampleNote, linkedNote];

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}{location.search}</output>;
}

function renderTab(initialEntries = ['/wiki/browse'], onNoteCreated = vi.fn(), vaultNotes = notes) {
  return render(
    <MemoryRouter initialEntries={initialEntries}>
      <BrowseTab vaultId="v1" notes={vaultNotes} rawNotes={[]} allNotes={vaultNotes} onRefresh={() => {}} onNoteCreated={onNoteCreated} />
      <LocationProbe />
    </MemoryRouter>
  );
}

describe('BrowseTab responsive list/detail', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getNote.mockResolvedValue(sampleNote);
  });

  it('uses a full-width responsive grid parent instead of a fixed calc() height', () => {
    const { container } = renderTab();
    const root = container.firstChild;
    expect(root.className).toContain('w-full');
    expect(root.className).toContain('grid-cols-1');
    expect(root.className).toContain('md:grid-cols-[320px_1fr]');
    expect(root.className).toContain('min-h-0');
    // No magic viewport-offset height anymore.
    expect(container.innerHTML).not.toContain('calc(100dvh');
  });

  it('shows the empty detail placeholder before a note is selected', () => {
    renderTab();
    expect(screen.getByText('Select a page to view')).toBeInTheDocument();
  });

  it('selecting a note loads it and exposes a mobile back control that clears selection', async () => {
    renderTab();
    fireEvent.click(screen.getByText('Example Source'));
    await waitFor(() => expect(getNote).toHaveBeenCalledWith('v1', 'wiki/sources/example.md', { silent: true }));

    const back = await screen.findByLabelText('Back to list');
    // Back control is mobile-only (hidden from md+).
    expect(back.className).toContain('md:hidden');

    fireEvent.click(back);
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'Example Source' })).toBeNull());
    expect(screen.getByTestId('location')).toHaveTextContent('/wiki/browse');
  });

  it('opens a note from the URL and removes the note param when closed', async () => {
    renderTab(['/wiki/browse?vault=v1&note=wiki%2Fsources%2Fexample.md']);

    await waitFor(() => expect(getNote).toHaveBeenCalledWith('v1', 'wiki/sources/example.md', { silent: true }));
    expect(await screen.findByRole('heading', { name: 'Example Source' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Back to list' }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/wiki/browse?vault=v1'));
  });

  it('keeps a failed read selected and retries it without calling the page missing', async () => {
    getNote.mockRejectedValueOnce(new Error('temporary vault failure'));
    renderTab(['/wiki/browse?vault=v1&note=wiki%2Fsources%2Fexample.md']);

    expect(await screen.findByText('Note is unavailable')).toBeInTheDocument();
    expect(screen.queryByText('Page unavailable in this vault')).toBeNull();
    expect(screen.getByTestId('location')).toHaveTextContent('note=wiki%2Fsources%2Fexample.md');

    getNote.mockResolvedValueOnce(sampleNote);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('heading', { name: 'Example Source' })).toBeInTheDocument();
    expect(getNote).toHaveBeenCalledTimes(2);
  });

  it('shows empty and retryable error states for the Tags toggle with bordered button affordance', async () => {
    getNotesVaultTags
      .mockRejectedValueOnce(new Error('disk error'))
      .mockResolvedValueOnce({ tags: [], skippedUnavailable: 0 });
    renderTab();

    const rawToggle = screen.getByRole('button', { name: 'Raw (0)' });
    expect(rawToggle.className).toContain('border-port-border');

    const tagsBtn = screen.getByRole('button', { name: 'Tags' });
    expect(tagsBtn).toHaveAttribute('aria-pressed', 'false');
    expect(tagsBtn.className).toContain('border-port-border');

    fireEvent.click(tagsBtn);
    expect(tagsBtn).toHaveAttribute('aria-pressed', 'true');
    expect(await screen.findByText('Could not load tags')).toBeInTheDocument();
    expect(getNotesVaultTags).toHaveBeenCalledWith('v1', { silent: true });

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('No tags found')).toBeInTheDocument();

    // Closing the tags panel does not trigger another fetch.
    fireEvent.click(tagsBtn);
    expect(tagsBtn).toHaveAttribute('aria-pressed', 'false');
    expect(getNotesVaultTags).toHaveBeenCalledTimes(2);
  });

  it('drops a stale tags response when the panel is closed and reopened', async () => {
    let rejectFirst;
    getNotesVaultTags
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject; }))
      .mockResolvedValueOnce({ tags: [{ tag: 'fresh', count: 3 }], skippedUnavailable: 0 });
    renderTab();

    const tagsBtn = screen.getByRole('button', { name: 'Tags' });
    fireEvent.click(tagsBtn); // open (request 1 pending)
    fireEvent.click(tagsBtn); // close
    fireEvent.click(tagsBtn); // reopen (request 2 resolves)
    expect(await screen.findByText('#fresh')).toBeInTheDocument();

    await act(async () => { rejectFirst(new Error('stale failure')); });
    expect(screen.getByText('#fresh')).toBeInTheDocument();
    expect(screen.queryByText('Could not load tags')).toBeNull();
  });
});

/**
 * The iCloud force-save escape hatch — #3717. Mirrored from NotesTab: the same
 * lockout is reachable from the wiki editor, so the same way out has to be wired
 * here, and it must stay shut until the same page has been refused twice.
 */
describe('BrowseTab iCloud force save', () => {
  // Only a refusal the server flags as `stalled` (retrying cannot help) may arm
  // the override; a transient one must not.
  const evicted = ({ stalled = true } = {}) =>
    Object.assign(new Error('evicted'), { code: 'NOTE_EVICTED', context: { stalled } });

  beforeEach(() => {
    vi.clearAllMocks();
    getNote.mockResolvedValue(sampleNote);
  });

  const openEditor = async () => {
    renderTab();
    fireEvent.click(screen.getByText('Example Source'));
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    // Clicking Edit swaps the button row for the Save/Cancel pair — under
    // full-suite contention that re-render doesn't always land before the
    // next synchronous query runs, so wait for it here rather than assuming
    // it's already mounted at every clickSave() call site (#6051).
    await screen.findByRole('button', { name: /Save/ });
  };

  const clickSave = async () => {
    const before = updateNote.mock.calls.length;
    fireEvent.click(await screen.findByRole('button', { name: /Save/ }));
    await waitFor(() => expect(updateNote.mock.calls.length).toBe(before + 1));
  };

  it('arms "Save anyway" only on the second refusal, and only it forces', async () => {
    updateNote.mockRejectedValue(evicted());
    await openEditor();

    await clickSave();
    expect(screen.queryByRole('button', { name: 'Save anyway' })).toBeNull();

    await clickSave();
    const forceAnyway = await screen.findByRole('button', { name: 'Save anyway' });
    // An ordinary save must never carry `force` — that would make the override
    // the retry default and re-admit the blocking write with no user decision.
    for (const call of updateNote.mock.calls) {
      expect(call[3].force).toBe(false);
    }

    updateNote.mockResolvedValue(sampleNote);
    fireEvent.click(forceAnyway);
    await waitFor(() => expect(updateNote).toHaveBeenLastCalledWith(
      'v1', 'wiki/sources/example.md', sampleNote.content, expect.objectContaining({ force: true })
    ));
  });

  it('hides the override once the user leaves edit mode', async () => {
    updateNote.mockRejectedValue(evicted());
    await openEditor();

    await clickSave();
    await clickSave();
    expect(await screen.findByRole('button', { name: 'Save anyway' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save anyway' })).toBeNull());
  });

  it('does not arm on an unrelated save failure', async () => {
    updateNote.mockRejectedValue(Object.assign(new Error('nope'), { code: 'INVALID_PATH' }));
    await openEditor();

    await clickSave();
    await clickSave();

    expect(screen.queryByRole('button', { name: 'Save anyway' })).toBeNull();
  });

  it('does not arm while a download is genuinely in flight', async () => {
    updateNote.mockRejectedValue(evicted({ stalled: false }));
    await openEditor();

    await clickSave();
    await clickSave();

    expect(screen.queryByRole('button', { name: 'Save anyway' })).toBeNull();
  });
});

describe('BrowseTab page changed outside PortOS', () => {
  const opened = { ...sampleNote, contentHash: 'opened' };
  const newer = { ...sampleNote, content: 'Written in Obsidian', contentHash: 'newer' };
  const changed = () => Object.assign(new Error('Changed'), { code: 'NOTE_CHANGED' });
  const editor = () => screen.getByRole('textbox', { name: 'Note content' });

  beforeEach(async () => {
    vi.clearAllMocks();
    getNote.mockResolvedValueOnce(opened).mockResolvedValue(newer);
    updateNote.mockRejectedValueOnce(changed());
    renderTab();
    fireEvent.click(screen.getByText('Example Source'));
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.change(editor(), { target: { value: 'Typed here' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Example Source changed after you opened it');
    expect(updateNote).toHaveBeenLastCalledWith('v1', sampleNote.path, 'Typed here', expect.objectContaining({ ifMatch: 'opened' }));
    expect(editor()).toHaveValue('Typed here');
  });

  it('saves over it when asked', async () => {
    updateNote.mockResolvedValueOnce({ ...sampleNote, content: 'Typed here', contentHash: 'mine' });
    fireEvent.click(screen.getByRole('button', { name: 'Save mine anyway' }));
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Note content' })).toBeNull());
    expect(updateNote.mock.lastCall[3].ifMatch).toBeUndefined();
  });

  it('loads the newer version after the typed text is given up', async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Load the newer version' }));
    expect(editor()).toHaveValue('Typed here');
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(editor()).toHaveValue('Written in Obsidian'));
    // The refusal is cleared by an effect, which can run after the newer text is on screen.
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('holds an exit until the running save is answered, so a refused one still has its text', async () => {
    let refuse;
    updateNote.mockReturnValueOnce(new Promise((_, reject) => { refuse = reject; }));
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.click(screen.getByRole('button', { name: 'linked' }));
    await act(async () => { refuse(changed()); });
    expect(screen.getByTestId('location')).toHaveTextContent('example.md');
    expect(editor()).toHaveValue('Typed here');
  });
});

describe('BrowseTab save lifetimes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getNote.mockResolvedValue(sampleNote);
  });

  const openEditor = async () => {
    renderTab();
    fireEvent.click(screen.getByText('Example Source'));
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    return screen.findByRole('textbox', { name: 'Note content' });
  };

  it('keeps text typed during a deferred save visible and unsaved, and the next save sends it', async () => {
    let resolveSave;
    updateNote.mockReturnValueOnce(new Promise(resolve => { resolveSave = resolve; }));
    const editor = await openEditor();
    fireEvent.change(editor, { target: { value: 'Submitted body' } });
    fireEvent.click(screen.getByRole('button', { name: /Save/ }));
    fireEvent.change(editor, { target: { value: 'Later unsaved body' } });
    await act(async () => { resolveSave({ ...sampleNote, content: 'Submitted body' }); });
    expect(screen.getByRole('textbox', { name: 'Note content' })).toHaveValue('Later unsaved body');
    updateNote.mockResolvedValueOnce({ ...sampleNote, content: 'Later unsaved body' });
    fireEvent.click(screen.getByRole('button', { name: /Save/ }));
    await waitFor(() => expect(updateNote).toHaveBeenLastCalledWith(
      'v1', 'wiki/sources/example.md', 'Later unsaved body', expect.objectContaining({ force: false }),
    ));
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Note content' })).toBeNull());
  });

  it('closes the editor when the buffer is unchanged during the save', async () => {
    updateNote.mockResolvedValueOnce({ ...sampleNote, content: 'Submitted body' });
    const editor = await openEditor();
    fireEvent.change(editor, { target: { value: 'Submitted body' } });
    fireEvent.click(screen.getByRole('button', { name: /Save/ }));
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Note content' })).toBeNull());
  });
});

describe('BrowseTab workbench', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    getNote.mockImplementation(async (_vault, path) => path === linkedNote.path ? linkedNote : {
      ...sampleNote,
      content: '## Background\n\n**Evidence**: [[wiki/concepts/linked|Related concept]] and #research.\n\n`#code`',
    });
    getNotesVaultTags.mockImplementation(async (_vault, { tag }) => tag
      ? { paths: [sampleNote.path] }
      : { tags: [{ tag: 'research', count: 1 }] });
  });

  it('renders Markdown and opens an aliased, path-qualified wikilink', async () => {
    const { container } = renderTab(['/wiki/browse?note=wiki%2Fsources%2Fexample.md']);
    expect(await screen.findByRole('heading', { name: 'Background' })).toBeInTheDocument();
    expect(screen.getByText('Evidence').tagName).toBe('STRONG');
    expect(screen.getByText('#code').tagName).toBe('CODE');
    expect(container.firstChild.firstChild.className).toContain('hidden md:flex');
    fireEvent.click(screen.getByRole('button', { name: 'Related concept' }));
    expect(await screen.findByText('Linked page body')).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('note=wiki%2Fconcepts%2Flinked.md');
  });

  it('opens a page linked by its title and still reports a missing one', async () => {
    const errorToast = vi.spyOn(toast, 'error');
    const titled = { ...linkedNote, path: 'wiki/concepts/page-title.md', name: 'page-title', title: null, aliases: [] };
    getNote.mockImplementation(async (_vault, path) => path === titled.path ? titled : {
      ...sampleNote, content: 'See [[Page Title]] and [[Absent Page]].',
    });
    renderTab(['/wiki/browse?note=wiki%2Fsources%2Fexample.md'], vi.fn(), [sampleNote, titled]);

    fireEvent.click(await screen.findByRole('button', { name: 'Absent Page' }));
    expect(errorToast).toHaveBeenCalledWith(expect.stringContaining('Absent Page'));
    fireEvent.click(screen.getByRole('button', { name: 'Page Title' }));
    expect(await screen.findByText('Linked page body')).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('note=wiki%2Fconcepts%2Fpage-title.md');
  });

  it('opens the mobile list from an inline tag and clears the filter on demand', async () => {
    const { container } = renderTab(['/wiki/browse?note=wiki%2Fsources%2Fexample.md']);
    fireEvent.click(await screen.findByRole('button', { name: '#research' }));
    expect(await screen.findByRole('button', { name: 'Example Source' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: linkedNote.name })).toBeNull();
    expect(screen.getByTestId('location')).toHaveTextContent('/wiki/browse?tag=research');
    expect(container.firstChild.firstChild).not.toHaveClass('hidden');
    expect(getNotesVaultTags).toHaveBeenCalledWith('v1', { tag: 'research', silent: true });

    fireEvent.click(screen.getByRole('button', { name: 'Clear tag filter #research' }));
    expect(screen.getByRole('button', { name: linkedNote.name })).toBeInTheDocument();
  });

  it('toggles a vault tag badge and holds a failed tag lookup apart from empty results', async () => {
    getNotesVaultTags.mockImplementationOnce(async () => ({ tags: [{ tag: 'research', count: 1 }] }))
      .mockRejectedValueOnce(new Error('unavailable'));
    renderTab();
    fireEvent.click(screen.getByRole('button', { name: 'Tags' }));
    const tag = await screen.findByRole('button', { name: '#research 1' });
    fireEvent.click(tag);
    expect(tag).toHaveAttribute('aria-pressed', 'true');
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load pages with this tag');
    expect(screen.queryByText('No pages match this tag.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: 'Example Source' })).toBeInTheDocument();
    fireEvent.click(tag);
    expect(tag).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: linkedNote.name })).toBeInTheDocument();
  });

  it('rejects invalid filenames and preserves the form on a duplicate before opening the created note', async () => {
    const saved = vi.fn();
    renderTab(['/wiki/browse?folder=wiki%2Fentities'], saved);
    fireEvent.click(screen.getByRole('button', { name: 'New page' }));
    const title = screen.getByRole('textbox', { name: 'Title' });
    expect(screen.getByRole('combobox', { name: 'Folder' })).toHaveValue('wiki/entities');
    fireEvent.change(title, { target: { value: '???' } });
    expect(screen.getByRole('button', { name: 'Create page' })).toBeDisabled();
    expect(createNote).not.toHaveBeenCalled();

    fireEvent.change(title, { target: { value: 'Example: New Page' } });
    createNote.mockRejectedValueOnce(new Error('A note with this name already exists'));
    fireEvent.click(screen.getByRole('button', { name: 'Create page' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('A note with this name already exists');
    expect(title).toHaveValue('Example: New Page');
    expect(saved).not.toHaveBeenCalled();

    fireEvent.change(title, { target: { value: 'Fresh Page' } });
    const path = 'wiki/entities/fresh-page.md';
    const content = '---\ntype: entity\n---\n\n# Fresh Page\n';
    const created = { ...sampleNote, name: 'fresh-page', path, content };
    createNote.mockResolvedValueOnce(created);
    fireEvent.click(screen.getByRole('button', { name: 'Create page' }));
    expect(await screen.findByRole('textbox', { name: 'Note content' })).toHaveValue(content);
    expect(createNote).toHaveBeenLastCalledWith('v1', path, content, { silent: true });
    expect(saved).toHaveBeenCalledWith(created, 'wiki/entities');
    expect(getNote).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('BrowseTab unsaved edit guard (#24352)', () => {
  const notePath = '?vault=v1&note=wiki%2Fsources%2Fexample.md';
  const startEditing = async () => {
    renderTab([`/wiki/browse${notePath}`]);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    return screen.getByLabelText('Note content');
  };

  beforeEach(() => {
    vi.clearAllMocks();
    getNote.mockImplementation(async (_vault, path) => (path === linkedNote.path ? linkedNote : sampleNote));
  });

  it('confirms before another page replaces a dirty buffer; Keep editing preserves it verbatim', async () => {
    const editor = await startEditing();
    fireEvent.change(editor, { target: { value: 'my unsaved words' } });
    fireEvent.click(screen.getByRole('button', { name: 'linked' }));

    expect(await screen.findByRole('button', { name: 'Keep editing' })).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('example.md');
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(screen.getByLabelText('Note content')).toHaveValue('my unsaved words');
    expect(screen.getByTestId('location')).toHaveTextContent('example.md');
  });

  it('Discard completes the requested page switch', async () => {
    const editor = await startEditing();
    fireEvent.change(editor, { target: { value: 'my unsaved words' } });
    fireEvent.click(screen.getByRole('button', { name: 'linked' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('linked.md'));
    expect(screen.queryByLabelText('Note content')).toBeNull();
  });

  it('switches pages with no prompt when Edit mode was entered but nothing changed', async () => {
    await startEditing();
    fireEvent.click(screen.getByRole('button', { name: 'linked' }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('linked.md'));
    expect(screen.queryByRole('button', { name: 'Keep editing' })).toBeNull();
  });

  it('guards the Cancel button', async () => {
    const editor = await startEditing();
    fireEvent.change(editor, { target: { value: 'edited' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByRole('button', { name: 'Keep editing' })).toBeInTheDocument();
    expect(screen.getByLabelText('Note content')).toHaveValue('edited');
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(screen.queryByLabelText('Note content')).toBeNull();
  });

  it('parks vault switches and route exits behind the confirm', async () => {
    let go;
    function Nav() { go = useNavigate(); return null; }
    render(
      <MemoryRouter initialEntries={[`/wiki/browse${notePath}`]}>
        <BrowseTab vaultId="v1" notes={notes} rawNotes={[]} allNotes={notes} onRefresh={() => {}} onNoteCreated={vi.fn()} />
        <LocationProbe /><Nav />
      </MemoryRouter>
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Note content'), { target: { value: 'edited' } });

    act(() => { go('/wiki/browse?vault=v2&note=wiki%2Fsources%2Fexample.md', { replace: true }); });
    expect(await screen.findByRole('button', { name: 'Keep editing' })).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('vault=v1');
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));

    act(() => { go('/wiki/graph'); });
    expect(await screen.findByRole('button', { name: 'Keep editing' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/wiki/graph'));
  });

  it('cancels a clean edit immediately', async () => {
    await startEditing();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByLabelText('Note content')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Keep editing' })).toBeNull();
  });
});
