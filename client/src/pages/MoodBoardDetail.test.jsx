import { StrictMode } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, act, within } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes, useNavigate } from '../lib/router/index.js';

// ── Mocks must be declared before any imports that use them ──────────────────

const mockUploadRequest = vi.fn();
vi.mock('../services/apiCore.js', async importOriginal => ({ ...await importOriginal(), request: (...args) => mockUploadRequest(...args) }));

const mockGetMoodBoard = vi.fn();
const mockUpdateMoodBoard = vi.fn();
const mockAddMoodBoardItem = vi.fn();
const mockUpdateMoodBoardItem = vi.fn();
const mockRemoveMoodBoardItem = vi.fn();
const mockSyncMoodBoardPinterest = vi.fn();
const mockImportMoodBoardPinterest = vi.fn();
const mockImportMoodBoardXPost = vi.fn();
const mockLocalizeMoodBoardMedia = vi.fn();
const mockRenderMoodBoardItem = vi.fn();
const mockExtractMoodBoardItemFrames = vi.fn();
const socketHandlers = new Map();
const mockNavigate = vi.fn();

vi.mock('../services/socket', () => ({
  default: {
    on: (evt, fn) => socketHandlers.set(evt, fn),
    off: (evt) => socketHandlers.delete(evt),
  },
}));

vi.mock('../services/apiMoodBoard.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getMoodBoard: (...args) => mockGetMoodBoard(...args),
  getMoodBoardAnalyze: vi.fn(async () => null),
  getMoodBoardUsages: vi.fn(async () => ({ films: [], musicVideos: [], storyboards: [], codeAnimations: [] })),
  updateMoodBoard: (...args) => mockUpdateMoodBoard(...args),
  addMoodBoardItem: (...args) => mockAddMoodBoardItem(...args),
  updateMoodBoardItem: (...args) => mockUpdateMoodBoardItem(...args),
  removeMoodBoardItem: (...args) => mockRemoveMoodBoardItem(...args),
  linkMoodBoardPinterest: vi.fn(),
  unlinkMoodBoardPinterest: vi.fn(),
  syncMoodBoardPinterest: (...args) => mockSyncMoodBoardPinterest(...args),
  importMoodBoardPinterest: (...args) => mockImportMoodBoardPinterest(...args),
  importMoodBoardXPost: (...args) => mockImportMoodBoardXPost(...args),
  localizeMoodBoardMedia: (...args) => mockLocalizeMoodBoardMedia(...args),
  renderMoodBoardItem: (...args) => mockRenderMoodBoardItem(...args),
  extractMoodBoardItemFrames: (...args) => mockExtractMoodBoardItemFrames(...args),
}));

const mockToastError = vi.fn();
const mockToastSuccess = vi.fn();
vi.mock('../components/ui/Toast', () => ({
  default: Object.assign(vi.fn(), {
    success: (...args) => mockToastSuccess(...args),
    error: (...args) => mockToastError(...args),
    warning: vi.fn(),
  }),
}));

// Stub the prompt-from-media modal (#4188 Phase 3) — the analysis flow under
// test is the page's own wiring (open, persist via onResult, stored-analysis
// children), not the analyzer internals, which have their own suite.
let analysisDelay = null;
vi.mock('../components/imageGen/GalleryImagePicker', () => ({ default: ({ open, onSelect }) => open ? <button onClick={() => onSelect({ key: 'image:pic.png', previewUrl: '/data/images/pic.png' })}>Choose fixture</button> : null }));
vi.mock('../components/moodBoard/MoodBoardGeneratePanel', () => ({ default: () => <div data-testid="generate-more-panel" /> }));
vi.mock('../components/moodBoard/MoodBoardUsedBy', () => ({ default: () => null }));
vi.mock('../hooks/useVisionModelIds', () => ({ default: () => ({ idsByProvider: {} }) }));
vi.mock('../hooks/useProviderModels', () => ({ default: () => ({ providers: [], availableModels: [], loading: false }) }));
vi.mock('../hooks/useImageRenderSettings', () => ({ default: () => ({ imageCfg: {}, backends: [] }) }));
vi.mock('../hooks/useSingleImageRender', () => ({ default: () => ({ jobId: null, render: vi.fn(), handleComplete: vi.fn() }) }));

vi.mock('../components/media/MediaLightbox', () => ({
  default: ({ item, onClose }) => (
    <div data-testid="lightbox" data-src={item.previewUrl}>
      <button type="button" onClick={onClose}>close-lightbox</button>
    </div>
  ),
}));

vi.mock('../components/media/PromptFromMedia', () => ({
  PromptFromMediaModal: ({ open, item, onResult, children }) => (open && item ? (
    <div data-testid="pfm-modal">
      {children}
      <button
        type="button"
        onClick={() => {
          const deliver = () => onResult?.({
            imagePrompt: 'a moody castle at dusk',
            imageNegativePrompt: 'blurry',
            rationale: 'gothic look',
            providerId: 'openai',
            model: 'gpt-4o',
          });
          if (analysisDelay) analysisDelay.then(deliver);
          else deliver();
        }}
      >
        mock-generate
      </button>
    </div>
  ) : null),
}));

// Control the board id `useParams` returns so we can simulate the user
// navigating from one board to another mid-fetch.
let currentId = 'a';
let realNavigation = false;
vi.mock('../lib/router/index.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useParams: () => ({ id: currentId }),
    useNavigate: () => {
      const navigate = actual.useNavigate();
      return realNavigation ? navigate : mockNavigate;
    },
  };
});

import MoodBoardDetail from './MoodBoardDetail.jsx';

// A promise plus its resolver, so a test can control exactly when (and in what
// order) each fetch settles.
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

// Flush pending microtasks + one macrotask so an awaited fetch continuation
// (including its `.catch()` link) has fully run before we assert.
const flush = async () => {
  await new Promise((r) => setTimeout(r, 0));
  await Promise.resolve();
};

const renderPage = (initialEntries = ['/mood-boards/a']) => render(
  <MemoryRouter initialEntries={initialEntries}><MoodBoardDetail /></MemoryRouter>,
);

const boardNameValue = () => screen.queryByLabelText('Name')?.value ?? screen.getByTitle('Rename board').textContent;
const editName = async () => {
  fireEvent.click(await screen.findByTitle('Rename board'));
  return screen.getByLabelText('Name');
};
const openTool = (name) => fireEvent.click(within(screen.getByRole('navigation', { name: 'Board tools' })).getByRole('button', { name }));
// `pin` starts the pin's name, such as "image 1".
const openPinMenu = async (pin) => fireEvent.click(await screen.findByRole('button', { name: new RegExp(`^Actions for ${pin}`) }));
const pinAction = async (pin, name) => {
  await openPinMenu(pin);
  fireEvent.click(await screen.findByRole('menuitem', { name }));
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  mockLocalizeMoodBoardMedia.mockResolvedValue({ board: null, localized: 0, failed: 0 });
  currentId = 'a';
  realNavigation = false;
  analysisDelay = null;
});

function GuardedBoardRoutes() {
  const navigate = useNavigate();
  return <>
    <Link to="/mood-boards">Board list</Link>
    <Link to="/mood-boards/a?frames=video">Frames link</Link>
    <button onClick={() => navigate(-1)}>History back</button>
    <Routes>
      <Route path="/mood-boards/a" element={<MoodBoardDetail />} />
      <Route path="/mood-boards" element={<h1>Boards index</h1>} />
    </Routes>
  </>;
}

const renderGuardedBoard = () => {
  realNavigation = true;
  render(<MemoryRouter initialEntries={['/mood-boards', '/mood-boards/a']}><GuardedBoardRoutes /></MemoryRouter>);
};

const beforeUnload = () => {
  const event = new Event('beforeunload', { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
};

describe('MoodBoardDetail unsaved changes', () => {
  it('guards a dirty name, permits same-board tool and frame links, and discards on confirmation', async () => {
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [] });
    renderGuardedBoard();
    const name = await editName();
    expect(beforeUnload()).toBe(false);
    fireEvent.change(name, { target: { value: 'Unfinished title' } });
    expect(beforeUnload()).toBe(true);
    openTool('Import');
    fireEvent.click(screen.getByRole('link', { name: 'Frames link' }));
    expect(screen.queryByText('Discard your unsaved board changes?')).toBeNull();
    expect(name).toHaveValue('Unfinished title');
    fireEvent.click(screen.getByRole('button', { name: 'Back to boards' }));
    expect(screen.getByText('Discard your unsaved board changes?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    expect(name).toHaveValue('Unfinished title');
    fireEvent.click(screen.getByRole('link', { name: 'Board list' }));
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(await screen.findByRole('heading', { name: 'Boards index' })).toBeInTheDocument();
    expect(beforeUnload()).toBe(false);
  });

  it('shows a collapsed dirty Board prompt and guards browser Back until the draft is saved', async () => {
    const board = { id: 'a', name: 'Board A', description: 'Saved prompt', items: [] };
    mockGetMoodBoard.mockResolvedValueOnce(board);
    mockUpdateMoodBoard.mockResolvedValueOnce({ ...board, description: 'Draft prompt' });
    renderGuardedBoard();
    const summary = await screen.findByText('Board prompt', { selector: 'summary' });
    fireEvent.click(summary);
    fireEvent.change(screen.getByLabelText('Board prompt'), { target: { value: 'Draft prompt' } });
    fireEvent.click(summary);
    expect(summary).toHaveTextContent('Unsaved');
    expect(beforeUnload()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'History back' }));
    expect(screen.getByText('Discard your unsaved board changes?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    fireEvent.click(summary);
    fireEvent.click(screen.getByRole('button', { name: 'Save prompt' }));
    await waitFor(() => expect(summary).not.toHaveTextContent('Unsaved'));
    expect(beforeUnload()).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'History back' }));
    expect(await screen.findByRole('heading', { name: 'Boards index' })).toBeInTheDocument();
  });

  it.each(['Style prompt', 'Negative prompt (optional)'])('guards dirty %s with another tool visible and with the tools closed', async (label) => {
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [], style: { prompt: 'Ink', negativePrompt: 'Gloss' } });
    renderGuardedBoard();
    await screen.findByTitle('Rename board');
    openTool('Style');
    fireEvent.change(await screen.findByLabelText(label), { target: { value: 'Draft style' } });
    expect(beforeUnload()).toBe(true);
    openTool('Add');
    fireEvent.click(screen.getByRole('button', { name: 'Close board tools' }));
    fireEvent.click(screen.getByRole('button', { name: 'Back to boards' }));
    expect(screen.getByText('Discard your unsaved board changes?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    openTool('Style');
    expect(screen.getByLabelText(label)).toHaveValue('Draft style');
  });
});

describe('MoodBoardDetail board change events', () => {
  it('filters unrelated changes and updates pins and clean metadata without replacing dirty drafts', async () => {
    const board = { id: 'a', name: 'Board A', description: 'Saved prompt', items: [], style: { prompt: 'Ink', negativePrompt: 'Gloss' } };
    mockGetMoodBoard.mockResolvedValueOnce(board);
    renderPage();
    const name = await editName();
    fireEvent.click(screen.getByText('Board prompt', { selector: 'summary' }));
    const description = screen.getByLabelText('Board prompt');
    const changed = socketHandlers.get('mood-board:changed');
    await act(async () => changed({ id: 'b' }));
    expect(mockGetMoodBoard).toHaveBeenCalledTimes(1);

    const oldRead = deferred();
    mockGetMoodBoard.mockReturnValueOnce(oldRead.promise);
    act(() => { changed({ id: 'a' }); });
    fireEvent.change(name, { target: { value: 'Draft title' } });
    const fresh = { ...board, name: 'External title', description: 'New prompt', items: [{ id: 'new', type: 'text', text: 'New note' }] };
    mockGetMoodBoard.mockResolvedValueOnce(fresh);
    await act(async () => changed({ id: 'a' }));
    expect(await screen.findByText('New note')).toBeInTheDocument();
    expect(name).toHaveValue('Draft title');
    expect(description).toHaveValue('New prompt');
    await act(async () => oldRead.resolve(board));
    expect(screen.getByText('New note')).toBeInTheDocument();
    expect(description).toHaveValue('New prompt');

    fireEvent.change(name, { target: { value: fresh.name } });
    fireEvent.change(description, { target: { value: 'Draft prompt' } });
    openTool('Style');
    const style = await screen.findByLabelText('Style prompt');
    fireEvent.change(style, { target: { value: 'Draft style' } });
    mockGetMoodBoard.mockResolvedValueOnce({ ...fresh, name: 'Renamed elsewhere', description: 'External prompt', style: { prompt: 'Watercolor', negativePrompt: 'Noise' } });
    await act(async () => changed({}));
    expect(name).toHaveValue('Renamed elsewhere');
    expect(description).toHaveValue('Draft prompt');
    expect(style).toHaveValue('Draft style');
    expect(screen.getByLabelText('Negative prompt (optional)')).toHaveValue('Noise');
    expect(beforeUnload()).toBe(true);
  });
});

describe('MoodBoardDetail item removal', () => {
  it('removes a pin only after confirmation and keeps the keyboard place on the wall', async () => {
    const items = [
      { id: 'i1', type: 'image', imageUrl: '/data/images/one.png' },
      { id: 'i2', type: 'image', imageUrl: '/data/images/two.png' },
    ];
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items });
    mockRemoveMoodBoardItem.mockResolvedValue({ id: 'a', items: [items[1]] });
    renderPage();
    const trigger = await screen.findByRole('button', { name: 'Actions for image 1' });
    await pinAction('image 1', 'Remove');
    const confirmation = screen.getByRole('group', { name: 'Remove this mood board item?' });
    expect(document.activeElement).toBe(confirmation);
    fireEvent.click(within(confirmation).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText('Remove this item?')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));

    await pinAction('image 1', 'Remove');
    fireEvent.keyDown(screen.getByRole('group', { name: 'Remove this mood board item?' }), { key: 'Escape' });
    expect(screen.queryByText('Remove this item?')).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    expect(mockRemoveMoodBoardItem).not.toHaveBeenCalled();

    await pinAction('image 1', 'Remove');
    fireEvent.click(screen.getByRole('button', { name: 'Remove', exact: true }));
    await waitFor(() => expect(screen.getAllByRole('button', { name: /^Preview image / })).toHaveLength(1));
    expect(mockRemoveMoodBoardItem).toHaveBeenCalledWith('a', 'i1', { silent: true });
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Preview image 1' }));

    mockRemoveMoodBoardItem.mockResolvedValue({ id: 'a', items: [] });
    await pinAction('image 1', 'Remove');
    fireEvent.click(screen.getByRole('button', { name: 'Remove', exact: true }));
    expect(await screen.findByText(/^No items yet/)).toBeInTheDocument();
    expect(document.activeElement).toBe(screen.getByRole('region', { name: 'Mood board items' }));
  });
});

describe('MoodBoardDetail image preview', () => {
  it('opens the standard lightbox when an image item is clicked and closes it', async () => {
    mockGetMoodBoard.mockResolvedValueOnce({
      id: 'a', name: 'Board A',
      items: [{ id: 'i1', type: 'image', imageUrl: '/data/images/one.png', caption: 'one' }],
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /^Preview image / }));
    expect(screen.getByTestId('lightbox').dataset.src).toBe('/data/images/one.png');
    fireEvent.click(screen.getByText('close-lightbox'));
    expect(screen.queryByTestId('lightbox')).toBeNull();
  });

  it('opens lightbox automatically when initial URL has preview search param', async () => {
    mockGetMoodBoard.mockResolvedValueOnce({
      id: 'a', name: 'Board A',
      items: [{ id: 'i1', type: 'image', imageUrl: '/data/images/one.png', caption: 'one' }],
    });
    renderPage(['/mood-boards/a?preview=i1']);
    expect((await screen.findByTestId('lightbox')).dataset.src).toBe('/data/images/one.png');
  });

  it('opens lightbox automatically when initial URL has item search param', async () => {
    mockGetMoodBoard.mockResolvedValueOnce({
      id: 'a', name: 'Board A',
      items: [{ id: 'i1', type: 'image', imageUrl: '/data/images/one.png', caption: 'one' }],
    });
    renderPage(['/mood-boards/a?item=i1']);
    expect((await screen.findByTestId('lightbox')).dataset.src).toBe('/data/images/one.png');
  });
});

describe('MoodBoardDetail stale-response guards', () => {
  it('renders the loaded board', async () => {
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [] });
    renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));
  });

  it('ignores an out-of-order (stale) response after the board id changes', async () => {
    const first = deferred();
    const second = deferred();
    mockGetMoodBoard
      .mockReturnValueOnce(first.promise)   // board 'a'
      .mockReturnValueOnce(second.promise); // board 'b'

    const { rerender } = renderPage();
    // The user navigates to board 'b' before board 'a' has resolved.
    currentId = 'b';
    rerender(<MemoryRouter><MoodBoardDetail /></MemoryRouter>);

    // Newer request resolves first — its data should show.
    second.resolve({ id: 'b', name: 'Board B', items: [] });
    await waitFor(() => expect(boardNameValue()).toBe('Board B'));
    // GalleryImagePicker mounts with the loaded board and resets its filter
    // state in a mount effect. Settle it before the unwrapped stale response.
    await act(async () => {});

    // Older (stale) request resolves last — it must NOT overwrite current state.
    first.resolve({ id: 'a', name: 'Board A', items: [] });
    await flush();
    expect(boardNameValue()).toBe('Board B');
  });

  it('still renders under StrictMode (mount guard re-arms on remount)', async () => {
    // StrictMode double-invokes mount/effects in dev; the mount guard must be
    // re-armed on the real mount or the board would be stuck on "Loading…".
    mockGetMoodBoard.mockResolvedValue({ id: 'a', name: 'Board A', items: [] });
    render(
      <StrictMode><MemoryRouter><MoodBoardDetail /></MemoryRouter></StrictMode>,
    );
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));
  });

  it('drops updates from a response that resolves after unmount', async () => {
    const pending = deferred();
    mockGetMoodBoard.mockReturnValueOnce(pending.promise);

    const { unmount } = renderPage();
    unmount();

    // A not-found response after unmount must not fire its error toast — the
    // unmounted guard returns before any setState / toast.
    pending.resolve(null);
    await flush();
    expect(mockToastError).not.toHaveBeenCalled();
  });

  it('keeps the new board drafts and pending save when the old save and pin finish', async () => {
    const oldSave = deferred();
    const newSave = deferred();
    const oldPin = deferred();
    mockGetMoodBoard
      .mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [] })
      .mockResolvedValueOnce({ id: 'b', name: 'Board B', items: [] });
    mockUpdateMoodBoard.mockReturnValueOnce(oldSave.promise).mockReturnValueOnce(newSave.promise);
    mockAddMoodBoardItem.mockReturnValueOnce(oldPin.promise);
    const { rerender } = renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));

    fireEvent.change(await editName(), { target: { value: 'Edited A' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }));
    fireEvent.click(screen.getByRole('tab', { name: 'Note' }));
    fireEvent.change(screen.getByLabelText('Note', { selector: 'textarea' }), { target: { value: 'A note' } });
    fireEvent.click(screen.getByRole('button', { name: 'Pin to board' }));

    currentId = 'b';
    rerender(<MemoryRouter><MoodBoardDetail /></MemoryRouter>);
    await waitFor(() => expect(boardNameValue()).toBe('Board B'));
    expect(screen.getByLabelText('Image URL')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Pin to board' })).not.toBeDisabled();
    fireEvent.change(screen.getByLabelText('Image URL'), { target: { value: 'https://example.com/b.png' } });
    fireEvent.change(await editName(), { target: { value: 'Edited B' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }));

    await act(async () => {
      oldSave.resolve({ id: 'a', name: 'Edited A', items: [] });
      oldPin.resolve({ id: 'a-note', type: 'text', text: 'A note' });
    });
    expect(boardNameValue()).toBe('Edited B');
    expect(screen.getByLabelText('Image URL')).toHaveValue('https://example.com/b.png');
    expect(screen.queryByText('A note')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save', exact: true })).toBeDisabled();
    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(mockToastError).not.toHaveBeenCalled();

    await act(async () => { newSave.resolve({ id: 'b', name: 'Edited B', items: [] }); });
    expect(mockUpdateMoodBoard).toHaveBeenLastCalledWith('b', { name: 'Edited B', description: '' }, { silent: true });
    expect(mockToastSuccess).toHaveBeenCalledWith('Board saved');
  });

  it('clears the old board when the next GET fails and ignores a rejected old sync', async () => {
    const nextLoad = deferred();
    const oldSync = deferred();
    mockGetMoodBoard
      .mockResolvedValueOnce({
        id: 'a', name: 'Board A', items: [],
        pinterest: { boardUrl: 'https://www.pinterest.com/example/board/', feedUrl: 'https://example.com/feed.rss' },
      })
      .mockReturnValueOnce(nextLoad.promise);
    mockSyncMoodBoardPinterest.mockReturnValueOnce(oldSync.promise);
    const { rerender } = renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));
    openTool('Import');
    fireEvent.click(screen.getByRole('button', { name: 'Sync now' }));

    currentId = 'missing';
    rerender(<MemoryRouter><MoodBoardDetail /></MemoryRouter>);
    expect(screen.queryByTitle('Rename board')).not.toBeInTheDocument();
    await act(async () => { nextLoad.reject(Object.assign(new Error('Not found'), { status: 404 })); });
    expect(screen.getByText('This mood board doesn’t exist.')).toBeInTheDocument();
    expect(screen.queryByTitle('Rename board')).not.toBeInTheDocument();
    expect(mockToastError).toHaveBeenCalledExactlyOnceWith('Mood board not found');

    await act(async () => { oldSync.reject(new Error('Sync failed')); });
    expect(mockToastError).toHaveBeenCalledExactlyOnceWith('Mood board not found');
    expect(mockToastSuccess).not.toHaveBeenCalled();
  });
});

describe('MoodBoardDetail live refresh after the board changes', () => {
  it('shows the missing-board state when a live refresh finds the board deleted', async () => {
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [] });
    renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));

    const changed = socketHandlers.get('mood-board:changed');
    mockGetMoodBoard.mockRejectedValueOnce(Object.assign(new Error('Not found'), { status: 404 }));
    await act(async () => changed({ id: 'a' }));

    expect(await screen.findByText('This mood board doesn’t exist.')).toBeInTheDocument();
    expect(screen.queryByTitle('Rename board')).not.toBeInTheDocument();
    expect(mockToastError).toHaveBeenCalledExactlyOnceWith('Mood board not found');
  });

  it('keeps the loaded board when a live refresh fails with a transient error', async () => {
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [] });
    renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));

    const changed = socketHandlers.get('mood-board:changed');
    mockGetMoodBoard.mockRejectedValueOnce(Object.assign(new Error('Server unavailable'), { status: 503 }));
    await act(async () => changed({ id: 'a' }));

    expect(mockToastError).toHaveBeenCalledExactlyOnceWith('Server unavailable');
    expect(screen.queryByText('This mood board doesn’t exist.')).not.toBeInTheDocument();
    expect(boardNameValue()).toBe('Board A');
  });
});

describe('MoodBoardDetail failed read', () => {
  it('offers Retry for a failed read instead of saying the board does not exist', async () => {
    mockGetMoodBoard
      .mockRejectedValueOnce(Object.assign(new Error('Server unavailable'), { status: 503 }))
      .mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [] });
    renderPage();
    await waitFor(() => expect(screen.getByText('Couldn’t load this mood board')).toBeInTheDocument());
    expect(screen.queryByText('This mood board doesn’t exist.')).not.toBeInTheDocument();
    expect(mockToastError).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));
  });

  it('reloads the whole board when a render event arrives after a failed read', async () => {
    mockGetMoodBoard
      .mockRejectedValueOnce(Object.assign(new Error('Server unavailable'), { status: 503 }))
      .mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [] });
    renderPage();
    await waitFor(() => expect(screen.getByText('Couldn’t load this mood board')).toBeInTheDocument());

    await act(async () => { socketHandlers.get('connect')(); });
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));
  });
});

describe('MoodBoardDetail render event during the first load', () => {
  it('lets the pending first read finish instead of restarting it', async () => {
    const first = deferred();
    mockGetMoodBoard.mockReturnValueOnce(first.promise);
    renderPage();
    await act(async () => { socketHandlers.get('mood-board:item-render')({ boardId: 'a', itemId: 'i1', status: 'failed', error: 'GPU busy' }); });
    expect(mockGetMoodBoard).toHaveBeenCalledTimes(1);
    expect(mockToastError).toHaveBeenCalledWith('Render failed: GPU busy');
    // The pending read captured the board before the event; the refresh after
    // it settles carries the rendered item.
    mockGetMoodBoard.mockResolvedValueOnce({
      id: 'a', name: 'Board A',
      items: [{ id: 'i1', type: 'image', mediaKey: 'image:job-1.png' }],
    });
    await act(async () => { first.resolve({ id: 'a', name: 'Board A', items: [] }); });
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));
    expect(await screen.findByRole('button', { name: /^Preview image / })).toBeInTheDocument();
    expect(mockGetMoodBoard).toHaveBeenCalledTimes(2);
    expect(mockToastError).toHaveBeenCalledOnce();
  });
});

describe('MoodBoardDetail private Pinterest import', () => {
  it('reports the server error when the PortOS browser is stopped', async () => {
    const message = 'The PortOS browser is not running';
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [] });
    mockImportMoodBoardPinterest.mockRejectedValueOnce(new Error(message));
    renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));

    openTool('Import');
    fireEvent.change(screen.getByLabelText('Pin or board URL'), {
      target: { value: 'https://www.pinterest.com/pin/9999999999999999999/' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Import pins' }));

    await waitFor(() => expect(mockToastError).toHaveBeenCalledExactlyOnceWith(message));
  });

  it('imports a single Pin through the signed-in PortOS browser action', async () => {
    const boardUrl = 'https://www.pinterest.com/pin/9999999999999999999/';
    const importedBoard = {
      id: 'a',
      name: 'Board A',
      items: [{
        id: 'mbi-1',
        type: 'image',
        imageUrl: '/data/images/pinterest-example.jpg',
        caption: 'Example pin',
        source: 'https://www.pinterest.com/pin/9999999999999999999/',
      }],
    };
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [] });
    mockImportMoodBoardPinterest.mockResolvedValueOnce({ board: importedBoard, added: 1, found: 1, skipped: 0 });
    renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));

    openTool('Import');
    fireEvent.change(screen.getByLabelText('Pin or board URL'), { target: { value: boardUrl } });
    fireEvent.click(screen.getByRole('button', { name: 'Import pins' }));

    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith('Added 1 of 1 Pinterest pin'));
    expect(mockImportMoodBoardPinterest).toHaveBeenCalledWith('a', boardUrl, { silent: true });
    expect(screen.getByAltText('Example pin')).toHaveAttribute('src', '/data/image-thumbnails/pinterest-example.webp');
  });
});

describe('MoodBoardDetail Pinterest sync', () => {
  it('shows why pins are missing and links to the browser when only the newest ones were readable', async () => {
    const board = {
      id: 'a', name: 'Board A', items: [],
      pinterest: { boardUrl: 'https://www.pinterest.com/example/board/', feedUrl: 'https://www.pinterest.com/example/board.rss' },
    };
    const notice = 'Only the newest pins were checked. Sign in to Pinterest in the PortOS browser, then try again.';
    mockGetMoodBoard.mockResolvedValueOnce(board);
    mockSyncMoodBoardPinterest
      .mockResolvedValueOnce({ board, added: 25, found: 25, notice, limited: true })
      .mockResolvedValueOnce({ board, added: 537, found: 562, notice: null, limited: false });
    renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));
    openTool('Import');

    fireEvent.click(screen.getByRole('button', { name: 'Sync now' }));
    expect(await screen.findByText(notice)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open Browser' })).toHaveAttribute('href', '/browser');

    fireEvent.click(screen.getByRole('button', { name: 'Sync now' }));
    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith('Added 537 new pins'));
    expect(screen.queryByText(notice)).not.toBeInTheDocument();
  });
});

describe('MoodBoardDetail external media re-hosting', () => {
  it('imports external pins into the gallery on load and swaps in the localized board', async () => {
    mockGetMoodBoard.mockResolvedValueOnce({
      id: 'a', name: 'Board A',
      items: [{ id: 'mbi-1', type: 'image', imageUrl: 'https://example.com/a.jpg' }],
    });
    mockLocalizeMoodBoardMedia.mockResolvedValueOnce({
      board: { id: 'a', name: 'Board A', items: [{ id: 'mbi-1', type: 'image', imageUrl: '/data/images/board-1.jpg' }] },
      localized: 1,
      failed: 0,
    });
    renderPage();
    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith('Imported 1 external image into the gallery'));
    expect(mockLocalizeMoodBoardMedia).toHaveBeenCalledWith('a', { silent: true });
    expect(document.querySelector('img[src="/data/image-thumbnails/board-1.webp"]')).not.toBeNull();
  });

  it('does not call the importer when every pin is already local', async () => {
    mockGetMoodBoard.mockResolvedValueOnce({
      id: 'a', name: 'Board A',
      items: [{ id: 'mbi-1', type: 'image', imageUrl: '/data/images/x.jpg' }],
    });
    renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));
    expect(mockLocalizeMoodBoardMedia).not.toHaveBeenCalled();
  });
});

describe('MoodBoardDetail X post import', () => {
  it('imports a post URL and merges the returned board', async () => {
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [] });
    mockImportMoodBoardXPost.mockResolvedValueOnce({
      board: { id: 'a', name: 'Board A', items: [{ id: 'mbi-1', type: 'image', imageUrl: '/data/images/x.jpg' }] },
      added: 1,
    });
    renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));

    openTool('Import');
    fireEvent.change(screen.getByLabelText('Post URL'), { target: { value: 'https://x.com/user/status/1' } });
    fireEvent.click(within(screen.getByRole('complementary', { name: 'Board tools' })).getByRole('button', { name: 'Import' }));

    await waitFor(() => expect(mockToastSuccess).toHaveBeenCalledWith('Added 1 item from the post'));
    expect(mockImportMoodBoardXPost).toHaveBeenCalledWith('a', 'https://x.com/user/status/1', { silent: true });
    expect(screen.getByLabelText('Post URL')).toHaveValue('');
  });

  it('toasts an error and keeps the typed URL on failure', async () => {
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [] });
    const message = 'That post has no photos or video attached';
    mockImportMoodBoardXPost.mockRejectedValueOnce(new Error(message));
    renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));

    openTool('Import');
    fireEvent.change(screen.getByLabelText('Post URL'), { target: { value: 'https://x.com/user/status/1' } });
    fireEvent.click(within(screen.getByRole('complementary', { name: 'Board tools' })).getByRole('button', { name: 'Import' }));

    await waitFor(() => expect(mockToastError).toHaveBeenCalledExactlyOnceWith(message));
    expect(screen.getByLabelText('Post URL')).toHaveValue('https://x.com/user/status/1');
  });
});

describe('MoodBoardDetail item-type tabs (#7244)', () => {
  it('keeps one tab stop on the bar and switches the add form with arrow keys', async () => {
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [] });
    renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));

    const image = await screen.findByRole('tab', { name: 'Image' });
    const note = screen.getByRole('tab', { name: 'Note' });
    expect(image).toHaveAttribute('tabindex', '0');
    expect(note).toHaveAttribute('tabindex', '-1');

    // ArrowRight moves the tab stop and swaps the add-item form together.
    image.focus();
    fireEvent.keyDown(image, { key: 'ArrowRight' });
    expect(note).toHaveAttribute('aria-selected', 'true');
    expect(note).toHaveAttribute('tabindex', '0');
    expect(document.activeElement).toBe(note);
    // The tabpanel is also named "Note" (labelled by its tab), so pin the field itself.
    expect(screen.getByLabelText('Note', { selector: 'textarea' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Image URL')).not.toBeInTheDocument();
  });
});

describe('MoodBoardDetail video items (#4188)', () => {
  it('renders a video item as a poster with a play affordance, then plays inline', async () => {
    mockGetMoodBoard.mockResolvedValueOnce({
      id: 'a',
      name: 'Board A',
      items: [{
        id: 'mbi-1',
        type: 'video',
        mediaKey: 'video:upload-ab12cd34.mp4',
        imageUrl: '/data/video-thumbnails/upload-ab12cd34.jpg',
        caption: null,
        source: null,
      }],
    });
    const { container } = renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));

    const playButton = screen.getByRole('button', { name: /^Play video / });
    expect(playButton.querySelector('img').getAttribute('src')).toBe('/data/video-poster-thumbnails/upload-ab12cd34.webp');
    fireEvent.click(playButton);
    await waitFor(() => {
      const video = container.querySelector('video');
      expect(video).not.toBeNull();
      expect(video.getAttribute('src')).toBe('/data/videos/upload-ab12cd34.mp4');
    });
  });

  it('extracts four frames from the menu, or a chosen number from the frame picker', async () => {
    const board = { id: 'a', name: 'Board A', items: [
      { id: 'video-a', type: 'video', mediaKey: 'video:coast.mp4', caption: 'Rocky coast' },
      { id: 'video-b', type: 'video', mediaKey: 'video:forest.mp4', caption: 'Forest path' },
    ] };
    mockGetMoodBoard.mockResolvedValueOnce(board);
    mockExtractMoodBoardItemFrames.mockResolvedValue({ board, added: 0 });
    renderPage();

    await pinAction('video 1', 'Extract 4 frames');
    await waitFor(() => expect(screen.queryByText('Extracting frames…')).toBeNull());
    await pinAction('video 2', 'Pick frames…');
    const count = screen.getByRole('spinbutton', { name: 'Number of evenly spaced frames' });
    fireEvent.change(count, { target: { value: '7' } });
    fireEvent.blur(count);
    fireEvent.click(screen.getByRole('button', { name: 'Add 7 spaced frames' }));
    await waitFor(() => expect(screen.queryByTestId('frame-picker-video')).toBeNull());
    expect(mockExtractMoodBoardItemFrames.mock.calls).toEqual([
      ['a', 'video-a', 4, { silent: true }],
      ['a', 'video-b', 7, { silent: true }],
    ]);
  });

  it('falls back to the derived stem poster when the stored thumbnail 404s (synced download pin)', async () => {
    // A downloaded video's sender-side thumbnail is `<id>.jpg`, but a peer
    // regenerates `<filename-stem>.jpg` on pull — the stored URL 404s there.
    mockGetMoodBoard.mockResolvedValueOnce({
      id: 'a',
      name: 'Board A',
      items: [{
        id: 'mbi-1',
        type: 'video',
        mediaKey: 'video:downloaded-abc123.mp4',
        imageUrl: '/data/video-thumbnails/abc123.jpg',
        caption: null,
        source: null,
      }],
    });
    renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));

    const poster = screen.getByRole('button', { name: /^Play video / }).querySelector('img');
    expect(poster.getAttribute('src')).toBe('/data/video-poster-thumbnails/abc123.webp');
    fireEvent.error(poster);
    expect(poster.getAttribute('src')).toBe('/data/video-thumbnails/abc123.jpg');
    fireEvent.error(poster);
    expect(poster.getAttribute('src')).toBe('/data/video-thumbnails/downloaded-abc123.jpg');
  });
});

describe('MoodBoardDetail item analysis (#4188 Phase 3)', () => {
  const galleryImageItem = {
    id: 'i1', type: 'image', mediaKey: 'image:ref.png', imageUrl: null, caption: null, source: null,
  };

  it('does not persist an analysis callback delivered after leaving its board', async () => {
    const pendingAnalysis = deferred();
    analysisDelay = pendingAnalysis.promise;
    mockGetMoodBoard
      .mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [galleryImageItem] })
      .mockResolvedValueOnce({ id: 'b', name: 'Board B', items: [] });
    const { rerender } = renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));
    await pinAction('image 1', 'Prompt from media');
    fireEvent.click(screen.getByRole('button', { name: 'mock-generate' }));

    currentId = 'b';
    rerender(<MemoryRouter><MoodBoardDetail /></MemoryRouter>);
    await waitFor(() => expect(boardNameValue()).toBe('Board B'));
    expect(screen.queryByTestId('pfm-modal')).not.toBeInTheDocument();
    await act(async () => { pendingAnalysis.resolve(); });
    expect(mockUpdateMoodBoardItem).not.toHaveBeenCalled();
    expect(mockToastSuccess).not.toHaveBeenCalled();
    expect(mockToastError).not.toHaveBeenCalled();
  });

  it('offers the analyze action only on gallery-backed media items', async () => {
    mockGetMoodBoard.mockResolvedValueOnce({
      id: 'a',
      name: 'Board A',
      items: [
        galleryImageItem,
        { id: 'i2', type: 'text', text: 'note', caption: null, source: null },
        { id: 'i3', type: 'image', mediaKey: null, imageUrl: 'https://x/y.png', caption: null, source: null },
      ],
    });
    renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));

    for (const [pin, offered] of [['image 1', true], ['note 2', false], ['image 3', false]]) {
      await openPinMenu(pin);
      await screen.findByRole('menuitem', { name: 'Remove' });
      expect(Boolean(screen.queryByRole('menuitem', { name: 'Prompt from media' }))).toBe(offered);
      await openPinMenu(pin);
    }
  });

  it.each([null, 'Keep this caption'])('persists only analysis when the caption is %j', async (caption) => {
    const item = { ...galleryImageItem, caption };
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [item] });
    const analyzedItem = {
      ...item,
      analysis: {
        prompt: 'a moody castle at dusk',
        negativePrompt: 'blurry',
        rationale: 'gothic look',
        providerId: 'openai',
        model: 'gpt-4o',
        analyzedAt: '2026-08-14T00:00:00.000Z',
      },
    };
    mockUpdateMoodBoardItem.mockResolvedValueOnce(analyzedItem);
    renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));

    await pinAction('image 1', 'Prompt from media');
    expect(screen.getByTestId('pfm-modal')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'mock-generate' }));
    await waitFor(() => {
      expect(mockUpdateMoodBoardItem).toHaveBeenCalledWith('a', 'i1', {
        analysis: {
          prompt: 'a moody castle at dusk',
          negativePrompt: 'blurry',
          rationale: 'gothic look',
          providerId: 'openai',
          model: 'gpt-4o',
        },
      }, { silent: true });
    });

    // The persisted item flows back into board state: the header counts it and
    // the modal now shows the stored analysis.
    expect(await screen.findByLabelText('Saved analysis prompt')).toHaveValue('a moody castle at dusk');
    expect(screen.getByText(/all analyzed/)).toBeInTheDocument();
    if (caption) expect(screen.getByText(caption)).toBeInTheDocument();
  });

  it('removes a stored analysis only after confirming in the modal', async () => {
    const analyzed = {
      ...galleryImageItem,
      analysis: {
        prompt: 'a moody castle at dusk', negativePrompt: null, rationale: null,
        providerId: null, model: null, analyzedAt: '2026-08-14T00:00:00.000Z',
      },
    };
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [analyzed] });
    mockUpdateMoodBoardItem.mockResolvedValueOnce({ ...galleryImageItem, analysis: null });
    renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));

    await pinAction('image 1', 'Prompt from media');
    const openConfirmation = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Remove saved analysis' }));
      return screen.getByRole('group', { name: 'Remove saved analysis?' });
    };
    fireEvent.click(within(openConfirmation()).getByRole('button', { name: 'Cancel' }));
    expect(mockUpdateMoodBoardItem).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Saved analysis prompt')).toHaveValue(analyzed.analysis.prompt);

    const confirmation = openConfirmation();
    expect(mockUpdateMoodBoardItem).not.toHaveBeenCalled();
    fireEvent.click(within(confirmation).getByRole('button', { name: 'Remove analysis' }));
    await waitFor(() => expect(screen.queryByText(/analyzed/)).toBeNull());
    expect(mockUpdateMoodBoardItem).toHaveBeenCalledExactlyOnceWith('a', 'i1', { analysis: null }, { silent: true });
    expect(screen.queryByLabelText('Saved analysis prompt')).toBeNull();
  });

  it('marks analyzed pins only while other pictures still wait for analysis', async () => {
    const analyzed = { id: 'i1', type: 'image', mediaKey: 'image:one.png', analysis: { prompt: 'Soft light' } };
    const waiting = { id: 'i2', type: 'image', mediaKey: 'image:two.png' };
    const note = { id: 'i3', type: 'text', text: 'Slow pans' };
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [analyzed, waiting, note] });
    renderPage();
    expect(await screen.findByText('3 items · 1 analyzed')).toBeInTheDocument();
    expect(screen.getAllByRole('img', { name: 'Analyzed' })).toHaveLength(1);

    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [analyzed, note] });
    await act(async () => socketHandlers.get('mood-board:changed')({ id: 'a' }));
    expect(screen.getByText('2 items · all analyzed')).toBeInTheDocument();
    expect(screen.queryByRole('img', { name: 'Analyzed' })).toBeNull();
  });

  const savesFrom = {
    prompt: { action: 'Prompt text', leave: () => fireEvent.click(screen.getByRole('button', { name: 'Done' })) },
    caption: { action: /caption$/, leave: (field) => fireEvent.blur(field) },
  };

  it.each([
    {
      name: 'analyzed prompt, leaving its caption alone',
      item: { id: 'analyzed', type: 'image', analysis: { prompt: 'Original', negativePrompt: 'blur' }, caption: 'Keep this caption' },
      editor: 'prompt', label: 'Analyzed prompt', limit: 8000,
      patch: { analysis: { prompt: 'Line one\nLine two', negativePrompt: 'blur' }, prompt: 'Line one\nLine two' },
    },
    {
      name: 'explicit prompt',
      item: { id: 'prompt', type: 'image', prompt: 'Original', caption: 'Keep this caption' },
      editor: 'prompt', label: 'Item prompt', limit: 16000,
      patch: { prompt: 'Line one\nLine two' },
    },
    {
      name: 'caption of a pin that has a prompt',
      item: { id: 'both', type: 'image', prompt: 'A long prompt', caption: 'Original' },
      editor: 'caption', label: 'Item caption', limit: 10000,
      patch: { caption: 'Line one\nLine two' },
    },
    {
      name: 'empty caption of a note',
      item: { id: 'empty', type: 'text', text: 'A note', caption: null },
      editor: 'caption', label: 'Item caption', initial: '', limit: 10000,
      patch: { caption: 'Line one\nLine two' },
    },
  ])('edits the $name and saves only a changed, allowed text', async ({ item, editor, label, initial = 'Original', limit, patch }) => {
    const { action, leave } = savesFrom[editor];
    const pin = item.type === 'text' ? 'note 1' : 'image 1';
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [item] });
    mockUpdateMoodBoardItem.mockResolvedValueOnce({ ...item, ...patch });
    renderPage();
    await pinAction(pin, action);
    let field = screen.getByRole('textbox', { name: label });
    expect(field).toHaveValue(initial);
    leave(field);
    await waitFor(() => expect(screen.queryByRole('textbox', { name: label })).toBeNull());

    await pinAction(pin, action);
    field = screen.getByRole('textbox', { name: label });
    fireEvent.change(field, { target: { value: 'x'.repeat(limit + 1) } });
    leave(field);
    expect(field).toHaveAccessibleDescription(/1 character over the limit/);
    expect(mockUpdateMoodBoardItem).not.toHaveBeenCalled();

    fireEvent.change(field, { target: { value: '  Line one\nLine two  ' } });
    leave(field);
    await waitFor(() => expect(screen.queryByRole('textbox', { name: label })).toBeNull());
    expect(mockUpdateMoodBoardItem).toHaveBeenCalledExactlyOnceWith('a', item.id, patch, { silent: true });
  });

  it.each(['caption', 'prompt'])('keeps an edited %s draft when its save fails', async (editor) => {
    const { action, leave } = savesFrom[editor];
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [{ id: 'pin', type: 'image', prompt: 'Original', caption: 'Words' }] });
    mockUpdateMoodBoardItem.mockRejectedValueOnce(new Error('This pin was removed from the board'));
    renderPage();
    await pinAction('image 1', action);
    const field = screen.getByRole('textbox', { name: `Item ${editor}` });
    fireEvent.change(field, { target: { value: 'Draft\nsecond line' } });
    leave(field);
    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith('This pin was removed from the board'));
    await act(async () => {});
    expect(field).toBeInTheDocument();
    expect(field).toHaveValue('Draft\nsecond line');
    if (editor === 'caption') return;
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(screen.queryByRole('textbox', { name: 'Item prompt' })).toBeNull();
    expect(mockUpdateMoodBoardItem).toHaveBeenCalledOnce();
  });

  it.each(['caption', 'prompt'])('keeps a %s draft through an edit on another machine and never writes back an unchanged one', async (editor) => {
    const { action, leave } = savesFrom[editor];
    const item = { id: 'pin', type: 'image', prompt: 'Original', caption: 'Words' };
    const editedElsewhere = async (words) => {
      mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [{ ...item, [editor]: words }] });
      await act(async () => socketHandlers.get('mood-board:changed')({ id: 'a' }));
    };
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [item] });
    renderPage();
    await pinAction('image 1', action);
    await editedElsewhere('From the other machine');
    leave(screen.getByRole('textbox', { name: `Item ${editor}` }));
    await waitFor(() => expect(screen.queryByRole('textbox', { name: `Item ${editor}` })).toBeNull());
    expect(mockUpdateMoodBoardItem).not.toHaveBeenCalled();

    await pinAction('image 1', action);
    const field = screen.getByRole('textbox', { name: `Item ${editor}` });
    fireEvent.change(field, { target: { value: 'My draft' } });
    await editedElsewhere('Changed again');
    expect(field).toHaveValue('My draft');
    const save = deferred();
    mockUpdateMoodBoardItem.mockReturnValueOnce(save.promise);
    leave(field);
    fireEvent.blur(field); // Leaving again while it saves.
    await act(async () => save.resolve({ ...item, [editor]: 'My draft' }));
    await waitFor(() => expect(field).not.toBeInTheDocument());
    expect(mockUpdateMoodBoardItem).toHaveBeenCalledExactlyOnceWith('a', 'pin', { [editor]: 'My draft' }, { silent: true });
  });

  it('saves a caption that is being typed when Back is pressed, and warns before a reload', async () => {
    const item = { id: 'pin', type: 'image', caption: 'Words' };
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [item] });
    mockUpdateMoodBoardItem.mockResolvedValueOnce({ ...item, caption: 'New words' });
    renderGuardedBoard();
    await pinAction('image 1', 'Edit caption');
    expect(beforeUnload()).toBe(false);
    fireEvent.change(screen.getByRole('textbox', { name: 'Item caption' }), { target: { value: 'New words' } });
    expect(beforeUnload()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'History back' }));
    expect(await screen.findByRole('heading', { name: 'Boards index' })).toBeInTheDocument();
    expect(mockUpdateMoodBoardItem).toHaveBeenCalledExactlyOnceWith('a', 'pin', { caption: 'New words' }, { silent: true });
  });

  it('asks inside the prompt editor before Back drops an unsaved prompt', async () => {
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [{ id: 'pin', type: 'image', prompt: 'Original' }] });
    renderGuardedBoard();
    await pinAction('image 1', 'Prompt text');
    const field = screen.getByRole('textbox', { name: 'Item prompt' });
    fireEvent.change(field, { target: { value: 'Unsaved words' } });
    expect(beforeUnload()).toBe(true);
    fireEvent.click(screen.getByText('History back'));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Keep editing' }));
    expect(field).toHaveValue('Unsaved words');
    fireEvent.click(screen.getByText('History back'));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Discard' }));
    expect(await screen.findByRole('heading', { name: 'Boards index' })).toBeInTheDocument();
    expect(mockUpdateMoodBoardItem).not.toHaveBeenCalled();
  });

  it('drops a caption that only repeated the old prompt when the prompt changes', async () => {
    const item = { id: 'pin', type: 'image', imageUrl: '/data/images/pin.jpg', prompt: 'Old prompt', caption: 'Old prompt' };
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [item] });
    mockUpdateMoodBoardItem.mockImplementationOnce(async (_board, _pin, patch) => ({ ...item, ...patch }));
    renderPage();
    await pinAction('image 1', 'Prompt text');
    fireEvent.change(screen.getByRole('textbox', { name: 'Item prompt' }), { target: { value: 'New prompt' } });
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(await screen.findByRole('button', { name: 'Preview image 1 (New prompt)' })).toBeInTheDocument();
    expect(screen.queryByText('Old prompt')).toBeNull();
  });

  it('opens a caption by clicking it and drops the draft on Escape', async () => {
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [{ id: 'pin', type: 'image', imageUrl: '/data/images/pin.jpg', caption: 'Blue hour' }] });
    renderPage();
    fireEvent.click(await screen.findByText('Blue hour'));
    const field = screen.getByLabelText('Item caption');
    fireEvent.change(field, { target: { value: 'Something else' } });
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(screen.queryByLabelText('Item caption')).toBeNull();
    expect(screen.getByText('Blue hour')).toBeInTheDocument();
    expect(mockUpdateMoodBoardItem).not.toHaveBeenCalled();
  });
});

describe('MoodBoardDetail layout', () => {
  it('keeps the tools closed until one is chosen, and a tool mounted once it was opened', async () => {
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [{ id: 'mbi-1', type: 'image', imageUrl: '/data/images/pic.jpg', caption: 'Pic 1' }] });
    renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));
    expect(screen.queryByRole('complementary', { name: 'Board tools' })).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();

    openTool('Generate');
    expect(screen.getByRole('complementary', { name: 'Board tools' })).toContainElement(screen.getByTestId('generate-more-panel'));
    openTool('Import');
    expect(screen.getByRole('heading', { name: 'Import from Pinterest' })).toBeInTheDocument();
    expect(screen.getByTestId('generate-more-panel')).toBeInTheDocument();
    openTool('Import');
    expect(screen.queryByRole('complementary', { name: 'Board tools' })).toBeNull();
  });

  it('keeps an unsaved board prompt through closing the tools and offers to save it from the header', async () => {
    const board = { id: 'a', name: 'Board A', description: 'Old', items: [{ id: 'n', type: 'text', text: 'Note' }] };
    mockGetMoodBoard.mockResolvedValueOnce(board);
    mockUpdateMoodBoard.mockResolvedValueOnce({ ...board, description: 'Draft' });
    renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));
    openTool('Add');
    fireEvent.click(screen.getByText('Board prompt', { selector: 'summary' }));
    fireEvent.change(screen.getByLabelText('Board prompt'), { target: { value: 'Draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Close board tools' }));
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Add' }));
    openTool('Add');
    expect(screen.getByLabelText('Board prompt')).toHaveValue('Draft');
    openTool('Add');
    fireEvent.click(screen.getByRole('button', { name: 'Save', exact: true }));
    await waitFor(() => expect(mockUpdateMoodBoard).toHaveBeenCalledWith('a', { name: 'Board A', description: 'Draft' }, { silent: true }));
  });

  it('edits the board prompt as a multi-line field in the tool panel', async () => {
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', description: 'Old prompt', items: [] });
    mockUpdateMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', description: 'New prompt\nSecond line', items: [] });
    renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));

    const tools = await screen.findByRole('complementary', { name: 'Board tools' });
    fireEvent.click(screen.getByText('Board prompt', { selector: 'summary' }));
    const field = screen.getByLabelText('Board prompt');
    expect(tools).toContainElement(field);
    expect(field.tagName).toBe('TEXTAREA');
    expect(Number(field.getAttribute('rows'))).toBeGreaterThan(1);
    expect(screen.queryByRole('button', { name: 'Save prompt' })).toBeNull();

    fireEvent.change(field, { target: { value: 'New prompt\nSecond line' } });
    expect(screen.queryByRole('button', { name: 'Save', exact: true })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save prompt' }));
    await waitFor(() => expect(mockUpdateMoodBoard).toHaveBeenCalledWith('a', { name: 'Board A', description: 'New prompt\nSecond line' }, { silent: true }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save prompt' })).toBeNull());
  });

  it('copies the composed style into the Board prompt only on request and preserves edits on cancel', async () => {
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', description: 'My direction', items: [], style: { prompt: 'Soft painted light' } });
    await act(async () => { renderPage(); });
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));
    fireEvent.click(screen.getByText('Board prompt', { selector: 'summary' }));
    const field = screen.getByLabelText('Board prompt');
    fireEvent.change(field, { target: { value: 'Unsaved direction' } });
    fireEvent.click(screen.getByRole('button', { name: 'Use style as Board prompt' }));
    expect(field).toHaveValue('Unsaved direction');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel', exact: true }));
    expect(field).toHaveValue('Unsaved direction');
    fireEvent.click(screen.getByRole('button', { name: 'Use style as Board prompt' }));
    fireEvent.click(screen.getByRole('button', { name: 'Replace prompt' }));
    expect(field).toHaveValue('Soft painted light');
    expect(mockUpdateMoodBoard).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Save prompt' })).toBeInTheDocument();
  });

  it('explains why an oversized style cannot be copied into the Board prompt', async () => {
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', description: '', items: [], style: { prompt: 'x'.repeat(5001) } });
    renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));
    await screen.findByRole('complementary', { name: 'Board tools' });
    fireEvent.click(screen.getByText('Board prompt', { selector: 'summary' }));
    expect(screen.getByRole('button', { name: 'Use style as Board prompt' })).toBeDisabled();
    expect(screen.getByText(/Shorten the Style prompt to 5,000/)).toBeInTheDocument();
    expect(screen.getByLabelText('Board prompt')).toHaveValue('');
  });
});

describe('MoodBoardDetail phone tool sheet', () => {
  const desktopWidth = window.innerWidth;
  beforeEach(() => { window.innerWidth = 390; });
  afterEach(() => { window.innerWidth = desktopWidth; });

  it('opens a tool as a sheet on its own history entry and closes it with one step back', async () => {
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [] });
    renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));
    expect(screen.queryByRole('dialog', { name: 'Board tools' })).toBeNull();

    const row = screen.getByRole('navigation', { name: 'Board tools' });
    fireEvent.click(within(row).getByRole('button', { name: 'Import' }));
    const sheet = screen.getByRole('dialog', { name: 'Board tools' });
    expect(sheet.parentElement.parentElement).toBe(document.body);
    expect(sheet).toContainElement(screen.getByRole('heading', { name: 'Import from Pinterest' }));

    // Switching tools inside the sheet keeps it open on the same entry.
    fireEvent.click(screen.getByRole('tab', { name: 'Add' }));
    expect(screen.getByRole('dialog', { name: 'Board tools' })).toContainElement(screen.getByRole('button', { name: 'Pin to board' }));

    fireEvent.click(screen.getByRole('button', { name: 'Close board tools' }));
    expect(mockNavigate).toHaveBeenCalledWith(-1);
  });

  it('does not pop the sheet open for a ?tool= link from the desktop rail', async () => {
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [] });
    renderPage(['/mood-boards/a?tool=style']);
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));
    expect(screen.queryByRole('dialog', { name: 'Board tools' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Add to board' }));
    expect(screen.getByRole('dialog', { name: 'Board tools' })).toContainElement(screen.getByRole('button', { name: 'Pin to board' }));
  });
});

describe('MoodBoardDetail note render', () => {
  it('renders a text note and swaps in the image when the render event lands', async () => {
    const note = { id: 'n1', type: 'text', text: 'Palette: violet and cyan' };
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [note] });
    mockRenderMoodBoardItem.mockResolvedValueOnce({
      jobId: 'job-1', item: { ...note, render: { status: 'queued', jobId: 'job-1', error: null } },
    });
    renderPage();
    await pinAction('note 1', 'Render as image');
    expect(mockRenderMoodBoardItem).toHaveBeenCalledWith('a', 'n1', { silent: true });
    expect(await screen.findByRole('status')).toHaveTextContent('Rendering…');
    await openPinMenu('note 1');
    expect(await screen.findByRole('menuitem', { name: 'Rendering…' })).toBeDisabled();

    mockGetMoodBoard.mockResolvedValueOnce({
      id: 'a', name: 'Board A',
      items: [{ id: 'n1', type: 'image', mediaKey: 'image:job-1.png', caption: note.text }],
    });
    await act(async () => { await socketHandlers.get('mood-board:item-render')({ boardId: 'a', itemId: 'n1', status: 'done' }); });
    expect(await screen.findByRole('button', { name: /^Preview image / })).toBeInTheDocument();
  });

  it('shows why a render failed and offers it again', async () => {
    mockGetMoodBoard.mockResolvedValueOnce({
      id: 'a', name: 'Board A',
      items: [{ id: 'n1', type: 'text', text: 'Motif', render: { status: 'failed', jobId: 'j', error: 'out of memory' } }],
    });
    renderPage();
    expect(await screen.findByText('out of memory')).toBeInTheDocument();
    await openPinMenu('note 1');
    expect(await screen.findByRole('menuitem', { name: 'Render as image' })).toBeEnabled();
  });
});


describe('MoodBoardDetail direct upload', () => {
  const image = new File(['synthetic image'], 'reference.png', { type: 'image/png' });
  const video = new File(['synthetic video'], 'motion.mp4', { type: 'video/mp4' });
  const savedImage = { filename: 'upload-image.png', path: '/data/images/upload-image.png', metadata: { prompt: 'Paper boat' } };
  const savedVideo = { id: 'upload-video', filename: 'upload-video.mp4', thumbnail: 'upload-video-thumb.jpg', prompt: 'Clouds' };
  const pick = files => fireEvent.change(screen.getByLabelText('Upload'), { target: { files } });

  it('uploads mixed files once, preserves embedded prompts, and retries a lost pin response without reuploading or duplicating the pin', async () => {
    const upload = deferred();
    const pins = new Map();
    let loseResponse = true;
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [] });
    mockUploadRequest.mockImplementation(async (path, options) => {
      if (path === '/image-gen/upload') return upload.promise;
      if (path === '/video-gen/upload') return savedVideo;
      const payload = JSON.parse(options.body);
      if (!pins.has(payload.mediaKey)) pins.set(payload.mediaKey, { ...payload, id: `pin-${pins.size}` });
      if (loseResponse) { loseResponse = false; throw new Error('Response lost'); }
      return pins.get(payload.mediaKey);
    });
    renderPage();
    await screen.findByLabelText('Upload');
    expect(screen.getByLabelText('Upload')).toHaveAttribute('multiple');
    expect(screen.getByRole('button', { name: 'Pick from gallery' })).toBeInTheDocument();
    pick([image, video]);
    pick([image, video]);
    expect(screen.getByLabelText('Upload')).toBeDisabled();
    expect(mockUploadRequest).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('list', { name: 'Import queue' })).toHaveTextContent('queued');
    await act(async () => upload.resolve(savedImage));
    await screen.findByText(/mood board assignment failed: Response lost/);
    await screen.findByText('1 of 2 imported');
    expect(screen.queryByRole('list', { name: 'Import queue' })).toBeNull();
    const retry = screen.getByRole('button', { name: 'Retry failed / cancelled' });
    await act(async () => { fireEvent.click(retry); fireEvent.click(retry); });
    await screen.findByText('2 of 2 imported');
    expect(screen.queryByRole('region', { name: 'Imports needing attention' })).toBeNull();
    expect(mockUploadRequest.mock.calls.filter(([path]) => path.endsWith('/upload'))).toHaveLength(2);
    expect([...pins.values()]).toEqual([
      expect.objectContaining({ type: 'image', mediaKey: 'image:upload-image.png', prompt: 'Paper boat' }),
      expect.objectContaining({ type: 'video', mediaKey: 'video:upload-video.mp4', imageUrl: '/data/video-thumbnails/upload-video-thumb.jpg', prompt: 'Clouds' }),
    ]);
    expect(screen.getAllByRole('button', { name: /^Actions for / })).toHaveLength(2);
  });

  it('finishes the active upload on its original board and stops queued files after navigation', async () => {
    const upload = deferred();
    mockGetMoodBoard.mockImplementation(async id => ({ id, name: `Board ${id}`, items: [] }));
    mockUploadRequest.mockImplementation(async (path, options) => {
      if (path === '/image-gen/upload') return upload.promise;
      return { id: 'pin-old', ...JSON.parse(options.body) };
    });
    const view = renderPage();
    await screen.findByLabelText('Upload');
    pick([image, video]);
    currentId = 'b';
    view.rerender(<MemoryRouter><MoodBoardDetail /></MemoryRouter>);
    await waitFor(() => expect(boardNameValue()).toBe('Board b'));
    await act(async () => upload.resolve(savedImage));
    expect(mockUploadRequest.mock.calls.map(([path]) => path)).toEqual(['/image-gen/upload', '/mood-boards/a/items']);
    expect(screen.queryByRole('button', { name: /^Actions for / })).toBeNull();
    expect(screen.queryByRole('list', { name: 'Import queue' })).toBeNull();
    expect(mockToastError).not.toHaveBeenCalled();
  });
});


it('keeps one visible item when the gallery returns an already pinned asset', async () => {
  const item = { id: 'existing-pin', type: 'image', mediaKey: 'image:pic.png', imageUrl: '/data/images/pic.png', caption: 'Legacy gallery caption' };
  mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [item] });
  mockAddMoodBoardItem.mockResolvedValue(item);
  renderPage(['/mood-boards/a?tool=add']);
  fireEvent.click(await screen.findByRole('button', { name: 'Pick from gallery' }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Choose fixture' })); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Choose fixture' })); });
  expect(screen.getAllByRole('button', { name: /^Preview image / })).toHaveLength(1);
});

it('accepts a >2048-char data:image URL without input truncation and surfaces server error messages when pinning fails', async () => {
  const longDataUrl = `data:image/webp;base64,${'A'.repeat(4000)}`;
  const validationError = new Error('Validation failed');
  validationError.context = { details: [{ path: 'imageUrl', message: 'Image data URL exceeds the 12MB limit' }] };
  mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [] });
  mockAddMoodBoardItem
    .mockRejectedValueOnce(validationError)
    .mockRejectedValueOnce(new Error('Image data URL is truncated — re-paste the full URL or upload the image'))
    .mockResolvedValueOnce({ id: 'mbi-data', type: 'image', imageUrl: '/data/images/board-1234.webp', caption: null });
  renderPage();
  const input = await screen.findByLabelText('Image URL');
  expect(input).not.toHaveAttribute('maxlength');
  fireEvent.change(input, { target: { value: longDataUrl } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Pin to board' })); });
  expect(mockAddMoodBoardItem).toHaveBeenCalledWith('a', { type: 'image', imageUrl: longDataUrl, caption: null, source: null }, { silent: true });
  expect(mockToastError).toHaveBeenCalledWith('Image data URL exceeds the 12MB limit');

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Pin to board' })); });
  expect(mockToastError).toHaveBeenCalledWith('Image data URL is truncated — re-paste the full URL or upload the image');

  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Pin to board' })); });
  expect(screen.getByRole('button', { name: /^Preview image / })).toBeInTheDocument();
  expect(input).toHaveValue('');
});


it('links a pin to its web source and never prints or links a source that is not a web address', async () => {
  const sources = ['https://x.com/example/status/123', 'frame:clip.mp4', '/data/images/local.png', 'javascript:alert(1)'];
  mockGetMoodBoard.mockResolvedValueOnce({
    id: 'a', name: 'Board A',
    items: sources.map((source, index) => ({ id: `source-${index}`, type: 'text', text: 'Reference', source })),
  });
  renderPage();
  await openPinMenu('note 1');
  const link = await screen.findByRole('menuitem', { name: 'Visit source' });
  expect(link).toHaveAttribute('href', sources[0]);
  expect(link).toHaveAttribute('target', '_blank');
  expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  for (const source of sources) expect(screen.queryByText(source)).toBeNull();
  await openPinMenu('note 1');
  for (const pin of ['note 2', 'note 3', 'note 4']) await openPinMenu(pin);
  expect(await screen.findAllByRole('menuitem', { name: 'Remove' })).toHaveLength(3);
  expect(screen.queryByRole('menuitem', { name: 'Visit source' })).toBeNull();
});
