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

const boardNameValue = () => screen.getByLabelText('Name').value;
const openTool = (name) => fireEvent.click(screen.getByRole('tab', { name }));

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
    const name = await screen.findByLabelText('Name');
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

  it.each(['Style prompt', 'Negative prompt (optional)'])('guards dirty %s even with another tool visible', async (label) => {
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [], style: { prompt: 'Ink', negativePrompt: 'Gloss' } });
    renderGuardedBoard();
    await screen.findByLabelText('Name');
    openTool('Style');
    fireEvent.change(await screen.findByLabelText(label), { target: { value: 'Draft style' } });
    expect(beforeUnload()).toBe(true);
    openTool('Add');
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
    const name = await screen.findByLabelText('Name');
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
  it('keeps confirmation beside the trash control, before a long prompt, and removes only after confirmation', async () => {
    const prompt = 'Dreamy soft-focus reference. '.repeat(120);
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [
      { id: 'i1', type: 'image', imageUrl: '/data/images/one.png', caption: prompt },
    ] });
    mockRemoveMoodBoardItem.mockResolvedValue({ id: 'a', items: [] });
    renderPage();
    const trigger = await screen.findByRole('button', { name: /^Remove image 1/ });
    fireEvent.click(trigger);
    const confirmation = screen.getByRole('group', { name: 'Remove this mood board item?' });
    expect(trigger.parentElement.nextElementSibling).toBe(confirmation);
    expect(confirmation.nextElementSibling.textContent).toContain(prompt.trim());
    expect(document.activeElement).toBe(confirmation);
    expect(mockRemoveMoodBoardItem).not.toHaveBeenCalled();
    fireEvent.click(within(confirmation).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText('Remove this item?')).toBeNull();
    expect(mockRemoveMoodBoardItem).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    fireEvent.keyDown(screen.getByRole('group', { name: 'Remove this mood board item?' }), { key: 'Escape' });
    expect(screen.queryByText('Remove this item?')).toBeNull();
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: 'Remove', exact: true }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Remove image 1/ })).toBeNull());
    expect(mockRemoveMoodBoardItem).toHaveBeenCalledWith('a', 'i1', { silent: true });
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

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Edited A' } });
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
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Edited B' } });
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
    expect(screen.queryByLabelText('Name')).not.toBeInTheDocument();
    await act(async () => { nextLoad.reject(Object.assign(new Error('Not found'), { status: 404 })); });
    expect(screen.getByText('This mood board doesn’t exist.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Name')).not.toBeInTheDocument();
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
    expect(screen.queryByLabelText('Name')).not.toBeInTheDocument();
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
    fireEvent.click(screen.getByRole('button', { name: 'Import' }));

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
    fireEvent.click(screen.getByRole('button', { name: 'Import' }));

    await waitFor(() => expect(mockToastError).toHaveBeenCalledExactlyOnceWith(message));
    expect(screen.getByLabelText('Post URL')).toHaveValue('https://x.com/user/status/1');
  });
});

describe('MoodBoardDetail item-type tabs (#7244)', () => {
  it('keeps one tab stop on the bar and switches the add form with arrow keys', async () => {
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [] });
    renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));

    const image = screen.getByRole('tab', { name: 'Image' });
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
    expect(playButton.querySelector('img').getAttribute('src')).toBe('/data/video-thumbnails/upload-ab12cd34.jpg');
    fireEvent.click(playButton);
    await waitFor(() => {
      const video = container.querySelector('video');
      expect(video).not.toBeNull();
      expect(video.getAttribute('src')).toBe('/data/videos/upload-ab12cd34.mp4');
    });
  });

  it('uses a separate frame count and item-specific control names for each video', async () => {
    const items = [
      { id: 'video-a', type: 'video', mediaKey: 'video:coast.mp4', caption: 'Rocky coast' },
      { id: 'video-b', type: 'video', mediaKey: 'video:forest.mp4', caption: 'Forest path' },
    ];
    const board = { id: 'a', name: 'Board A', items };
    mockGetMoodBoard.mockResolvedValueOnce(board);
    mockExtractMoodBoardItemFrames.mockResolvedValue({ board, added: 0 });
    renderPage();

    const coast = await screen.findByRole('spinbutton', { name: 'Frames to extract from video 1 (Rocky coast)' });
    const forest = screen.getByRole('spinbutton', { name: 'Frames to extract from video 2 (Forest path)' });
    fireEvent.change(coast, { target: { value: '7' } });
    fireEvent.blur(coast);
    expect(coast).toHaveValue(7);
    expect(forest).toHaveValue(4);
    expect(screen.getByRole('button', { name: 'Pick frames from video 2 (Forest path)' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Remove video 1 (Rocky coast)' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Extract frames to board from video 1 (Rocky coast)' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Extract frames to board from video 1 (Rocky coast)' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Extract frames to board from video 2 (Forest path)' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Extract frames to board from video 2 (Forest path)' })).toBeEnabled());
    expect(mockExtractMoodBoardItemFrames.mock.calls).toEqual([
      ['a', 'video-a', 7, { silent: true }],
      ['a', 'video-b', 4, { silent: true }],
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
    fireEvent.click(screen.getByRole('button', { name: /^Prompt from media for / }));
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

    // One analyzable item → exactly one analyze button; the text item and the
    // external-URL pin get none.
    expect(screen.getAllByRole('button', { name: /^Prompt from media for / })).toHaveLength(1);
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

    fireEvent.click(screen.getByRole('button', { name: /^Prompt from media for / }));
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

    // The persisted item flows back into board state: the card badge flips and
    // the modal now shows the stored analysis.
    await screen.findByRole('button', { name: /^View prompt from media for / });
    expect(screen.getByLabelText('Saved analysis prompt')).toHaveValue('a moody castle at dusk');
    if (caption) {
      expect(screen.getByTitle(`Caption: ${caption}`)).toBeInTheDocument();
      expect(screen.queryByText('Default caption')).not.toBeInTheDocument();
    } else {
      expect(screen.getByText('Default caption')).toBeInTheDocument();
    }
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

    fireEvent.click(screen.getByRole('button', { name: /^View prompt from media for / }));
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
    await screen.findByRole('button', { name: /^Prompt from media for / });
    expect(mockUpdateMoodBoardItem).toHaveBeenCalledExactlyOnceWith('a', 'i1', { analysis: null }, { silent: true });
    expect(screen.queryByLabelText('Saved analysis prompt')).toBeNull();
  });

  it('displays the analyzed prompt indicator and value over the default caption', async () => {
    const analyzedItem = {
      id: 'i1',
      type: 'image',
      mediaKey: 'image:pic.png',
      caption: 'default caption from pin',
      analysis: {
        prompt: 'detailed analyzed prompt',
      },
    };
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [analyzedItem] });
    mockUpdateMoodBoardItem.mockResolvedValueOnce({
      ...analyzedItem,
      analysis: { prompt: 'updated analyzed prompt' },
    });
    renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));

    expect(screen.getByTestId('item-indicator-analyzed')).toBeInTheDocument();
    expect(screen.getByText('Analyzed prompt')).toBeInTheDocument();
    expect(screen.getByText('default caption from pin')).toBeInTheDocument();

    const input = screen.getByLabelText('Analyzed prompt');
    expect(input).toHaveValue('detailed analyzed prompt');

    fireEvent.change(input, { target: { value: 'updated analyzed prompt' } });
    fireEvent.blur(input);

    await waitFor(() => {
      expect(mockUpdateMoodBoardItem).toHaveBeenCalledWith('a', 'i1', {
        analysis: {
          prompt: 'updated analyzed prompt',
        },
        prompt: 'updated analyzed prompt',
      }, { silent: true });
    });
  });

  it('displays the prompt indicator and value for items with prompt but no analysis', async () => {
    const itemWithPrompt = {
      id: 'i2',
      type: 'image',
      mediaKey: 'image:pic2.png',
      prompt: 'explicit prompt text',
      caption: 'default caption',
    };
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [itemWithPrompt] });
    renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));

    expect(screen.getByTestId('item-indicator-prompt')).toBeInTheDocument();
    expect(screen.getByTestId('item-indicator-prompt')).toHaveTextContent('Prompt');
    const input = screen.getByLabelText('Item prompt');
    expect(input).toHaveValue('explicit prompt text');
    expect(input).not.toHaveAttribute('maxlength');
  });

  it('displays only default caption with no indicator when item has not been analyzed or given a prompt', async () => {
    const pinItem = {
      id: 'i3',
      type: 'image',
      imageUrl: '/data/images/pin.jpg',
      caption: 'simple pin description',
    };
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [pinItem] });
    renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));

    expect(screen.queryByTestId('item-indicator-analyzed')).not.toBeInTheDocument();
    expect(screen.queryByTestId('item-indicator-prompt')).not.toBeInTheDocument();
    expect(screen.getByText('Caption')).toBeInTheDocument();
    const input = screen.getByLabelText('Item caption');
    expect(input).toHaveValue('simple pin description');
  });

  it.each([
    {
      name: 'analyzed prompt',
      item: { id: 'analyzed', type: 'image', analysis: { prompt: 'Original', negativePrompt: 'blur' }, caption: 'Original' },
      label: 'Analyzed prompt',
      limit: 8000,
      patch: { analysis: { prompt: 'Updated line one\nUpdated line two', negativePrompt: 'blur' }, prompt: 'Updated line one\nUpdated line two' },
    },
    {
      name: 'explicit prompt with a separate caption',
      item: { id: 'prompt', type: 'image', prompt: 'Original', caption: 'Keep this caption' },
      label: 'Item prompt',
      limit: 16000,
      patch: { prompt: 'Updated line one\nUpdated line two' },
    },
    {
      name: 'gallery caption used as a prompt',
      item: { id: 'gallery', type: 'image', mediaKey: 'image:example.png', caption: 'Original' },
      label: 'Item prompt',
      limit: 10000,
      patch: { caption: 'Updated line one\nUpdated line two' },
    },
    {
      name: 'caption',
      item: { id: 'caption', type: 'text', text: 'A note', caption: 'Original' },
      label: 'Item caption',
      limit: 10000,
      patch: { caption: 'Updated line one\nUpdated line two' },
    },
    {
      name: 'empty caption',
      item: { id: 'empty', type: 'text', text: 'A note', caption: null },
      label: 'Item caption',
      initial: '',
      limit: 10000,
      patch: { caption: 'Updated line one\nUpdated line two' },
    },
  ])('edits the $name as multiline text and saves only on a changed blur', async ({ item, label, initial = 'Original', limit, patch }) => {
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [item] });
    mockUpdateMoodBoardItem.mockResolvedValueOnce({ ...item, ...patch });
    renderPage();
    const field = await screen.findByLabelText(label);

    expect(field.tagName).toBe('TEXTAREA');
    expect(field).not.toHaveAttribute('maxlength');
    expect(field).toHaveValue(initial);
    fireEvent.blur(field);
    expect(mockUpdateMoodBoardItem).not.toHaveBeenCalled();

    const overLimit = 'x'.repeat(limit + 1);
    fireEvent.change(field, { target: { value: overLimit } });
    fireEvent.blur(field);
    expect(field).toHaveValue(overLimit);
    expect(field).toHaveAccessibleDescription(/1 character over the limit/);
    expect(mockUpdateMoodBoardItem).not.toHaveBeenCalled();

    fireEvent.change(field, { target: { value: '  Updated line one\nUpdated line two  ' } });
    expect(field).toHaveValue('  Updated line one\nUpdated line two  ');
    expect(mockUpdateMoodBoardItem).not.toHaveBeenCalled();
    fireEvent.blur(field);
    await waitFor(() => expect(mockUpdateMoodBoardItem).toHaveBeenCalledWith('a', item.id, patch, { silent: true }));
  });

  it('keeps an edited card draft when the board rerenders or its save fails', async () => {
    const item = { id: 'prompt', type: 'image', prompt: 'Original' };
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [item] });
    mockUpdateMoodBoardItem.mockRejectedValueOnce(new Error('This pin was removed from the board'));
    renderPage();
    const field = await screen.findByLabelText('Item prompt');

    fireEvent.change(field, { target: { value: 'Draft\nsecond line' } });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Renamed board' } });
    expect(field).toHaveValue('Draft\nsecond line');
    fireEvent.blur(field);
    await waitFor(() => expect(mockToastError).toHaveBeenCalledWith('This pin was removed from the board'));
    expect(field).toHaveValue('Draft\nsecond line');
  });
});

describe('MoodBoardDetail layout', () => {
  it('shows pins first with every board tool one tap away in the side rail', async () => {
    mockGetMoodBoard.mockResolvedValueOnce({
      id: 'a',
      name: 'Board A',
      items: [{ id: 'mbi-1', type: 'image', imageUrl: '/data/images/pic.jpg', caption: 'Pic 1' }],
    });
    renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));
    // The "Used by" row loads after the board does; let it settle inside act.
    await act(async () => {});

    const itemsSection = screen.getByRole('region', { name: 'Mood board items' });
    const tools = screen.getByRole('complementary', { name: 'Board tools' });
    expect(itemsSection.parentElement).toBe(tools.parentElement);
    expect(itemsSection.compareDocumentPosition(tools) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(itemsSection.parentElement.className).toContain('@4xl/board:grid-cols-[minmax(0,1fr)_24rem]');

    // Add is the default tool; other tools mount on first visit and stay mounted when hidden.
    expect(tools).toContainElement(screen.getByRole('button', { name: 'Pin to board' }));
    expect(screen.queryByRole('button', { name: 'Import pins' })).toBeNull();
    expect(screen.queryByTestId('generate-more-panel')).toBeNull();
    openTool('Generate');
    expect(screen.getByTestId('generate-more-panel')).toBeInTheDocument();
    openTool('Import');
    expect(screen.getByRole('heading', { name: 'Import from Pinterest' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Import from an X post' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pin to board' })).toBeNull();
    expect(screen.getByTestId('generate-more-panel')).toBeInTheDocument();
  });

  it('edits the board prompt as a multi-line field in the tool panel', async () => {
    mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', description: 'Old prompt', items: [] });
    mockUpdateMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', description: 'New prompt\nSecond line', items: [] });
    renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));

    const tools = screen.getByRole('complementary', { name: 'Board tools' });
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
    fireEvent.click(screen.getByText('Board prompt', { selector: 'summary' }));
    expect(screen.getByRole('button', { name: 'Use style as Board prompt' })).toBeDisabled();
    expect(screen.getByText(/Shorten the Style prompt to 5,000/)).toBeInTheDocument();
    expect(screen.getByLabelText('Board prompt')).toHaveValue('');
  });

  it('remembers the last tool used for the next board', async () => {
    mockGetMoodBoard.mockResolvedValue({ id: 'a', name: 'Board A', items: [] });
    const { unmount } = renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));
    openTool('Import');
    unmount();
    renderPage();
    await waitFor(() => expect(boardNameValue()).toBe('Board A'));
    expect(screen.getByRole('tab', { name: 'Import' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('button', { name: 'Import pins' })).toBeInTheDocument();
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
    expect(screen.getByRole('navigation', { name: 'Board tools' })).toBeInTheDocument();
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
    fireEvent.click(await screen.findByRole('button', { name: 'Render' }));
    expect(mockRenderMoodBoardItem).toHaveBeenCalledWith('a', 'n1', { silent: true });
    expect(await screen.findByRole('button', { name: 'Rendering…' })).toBeDisabled();
    expect(screen.getByTestId('item-rendering')).toBeInTheDocument();

    mockGetMoodBoard.mockResolvedValueOnce({
      id: 'a', name: 'Board A',
      items: [{ id: 'n1', type: 'image', mediaKey: 'image:job-1.png', caption: note.text }],
    });
    await act(async () => { await socketHandlers.get('mood-board:item-render')({ boardId: 'a', itemId: 'n1', status: 'done' }); });
    expect(await screen.findByRole('button', { name: /^Preview image / })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Render/ })).toBeNull();
  });

  it('shows why a render failed and offers it again', async () => {
    mockGetMoodBoard.mockResolvedValueOnce({
      id: 'a', name: 'Board A',
      items: [{ id: 'n1', type: 'text', text: 'Motif', render: { status: 'failed', jobId: 'j', error: 'out of memory' } }],
    });
    renderPage();
    expect(await screen.findByText('Render failed: out of memory')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Render' })).toBeEnabled();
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
    expect(screen.getAllByLabelText('Item prompt')).toHaveLength(2);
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
    expect(screen.queryByLabelText('Item prompt')).toBeNull();
    expect(screen.queryByRole('list', { name: 'Import queue' })).toBeNull();
    expect(mockToastError).not.toHaveBeenCalled();
  });
});


it('keeps one visible item when the gallery returns an already pinned asset', async () => {
  const item = { id: 'existing-pin', type: 'image', mediaKey: 'image:pic.png', imageUrl: '/data/images/pic.png', caption: 'Legacy gallery caption' };
  mockGetMoodBoard.mockResolvedValueOnce({ id: 'a', name: 'Board A', items: [item] });
  mockAddMoodBoardItem.mockResolvedValue(item);
  renderPage();
  fireEvent.click(await screen.findByRole('button', { name: 'Pick from gallery' }));
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Choose fixture' })); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Choose fixture' })); });
  expect(screen.getAllByRole('button', { name: /^Preview image / })).toHaveLength(1);
  expect(screen.getByLabelText('Item prompt')).not.toHaveAttribute('maxlength');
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


it('offers source navigation for web URLs while leaving non-web provenance as text', async () => {
  const sources = ['https://x.com/example/status/123', 'https://www.pinterest.com/pin/123/', 'https://www.youtube.com/watch?v=123'];
  mockGetMoodBoard.mockResolvedValueOnce({
    id: 'a', name: 'Board A',
    items: [...sources, null, 'frame:clip.mp4', 'javascript:alert(1)'].map((source, index) => ({
      id: `source-${index}`, type: 'text', text: 'Reference', source,
    })),
  });
  renderPage();
  await waitFor(() => expect(boardNameValue()).toBe('Board A'));
  const links = screen.getAllByRole('link', { name: 'Visit source' });
  expect(links.map(link => link.getAttribute('href'))).toEqual(sources);
  for (const link of links) {
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  }
  expect(screen.getByText('frame:clip.mp4')).toBeInTheDocument();
  expect(screen.getByText('javascript:alert(1)')).toBeInTheDocument();
});
