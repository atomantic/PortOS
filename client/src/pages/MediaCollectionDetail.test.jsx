const batchApi = vi.hoisted(() => ({ importGalleryFile: vi.fn(), assignImportedMedia: vi.fn() }));
vi.mock('../services/apiMediaCollectionAnalysis.js', () => ({ getCollectionPromptAnalysis: vi.fn(async () => null), startCollectionPromptAnalysis: vi.fn(), cancelCollectionPromptAnalysis: vi.fn() }));
vi.mock('../services/apiMedia', () => ({
  ...batchApi,
  lookupMediaUsages: vi.fn().mockResolvedValue({ items: {} }),
  verifyImageNow: (...args) => mockVerifyImageNow(...args),
}));
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, MemoryRouter, Route, RouterProvider, Routes, useNavigate } from '../lib/router/index.js';

// ── Mocks must be declared before any imports that use them ──────────────────

const mockVerifyImageNow = vi.fn();
const mockPullMissingMetadata = vi.fn();
const mockListImageGallery = vi.fn();
const mockListVideoHistory = vi.fn();
const mockListMediaCollectionSummaries = vi.fn();
const mockGetMediaCollection = vi.fn();
const mockAddMediaCollectionItem = vi.fn();
const mockBulkUpdateMediaCollectionItems = vi.fn();
const mockRemoveMediaCollectionItem = vi.fn();
const mockLocalizeMediaCollection = vi.fn();
const mockCancelImagePendingDelete = vi.fn();
const mockDeleteImage = vi.fn();
const mockGetMediaCollectionPrimary = vi.fn();
const mockSetMediaCollectionPrimary = vi.fn();

vi.mock('../services/apiPeerSync.js', () => ({
  pullMissingMetadata: (...args) => mockPullMissingMetadata(...args),
}));

vi.mock('../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn() } }));
vi.mock('../services/apiInstances.js', () => ({ getInstances: vi.fn().mockResolvedValue({ peers: [] }) }));

vi.mock('../services/apiImageVideo', () => ({
  listMediaGalleryPage: async ({ collectionId, kind, summary, limit, offset }) => {
    const [images, videos, collections, collection] = await Promise.all([
      mockListImageGallery(), mockListVideoHistory(), mockListMediaCollectionSummaries(), mockGetMediaCollection(),
    ]);
    const refs = collectionId === 'unsorted' ? collections.flatMap(c => c.items) : collection.items;
    const members = [...images.map(data => ({ kind: 'image', data })), ...videos.map(data => ({ kind: 'video', data }))].filter(row => {
      const found = refs.some(ref => ref.kind === row.kind && ref.ref === (row.kind === 'image' ? row.data.filename : row.data.id));
      return collectionId === 'unsorted' ? !found : found;
    });
    const items = members.filter(row => kind === 'all' || row.kind === kind);
    const video = members.filter(row => row.kind === 'video').length;
    return {
      items: items.slice(offset, offset + limit), total: items.length, offset, limit,
      ...(summary && { counts: { all: members.length, image: members.length - video, video } }),
    };
  },
  listVideoHistory: (...args) => mockListVideoHistory(...args),
  listMediaCollectionSummaries: (...args) => mockListMediaCollectionSummaries(...args),
  getMediaCollection: (...args) => mockGetMediaCollection(...args),
  updateMediaCollection: vi.fn(),
  getMediaCollectionPrimary: (...args) => mockGetMediaCollectionPrimary(...args),
  setMediaCollectionPrimary: (...args) => mockSetMediaCollectionPrimary(...args),
  addMediaCollectionItem: (...args) => mockAddMediaCollectionItem(...args),
  bulkUpdateMediaCollectionItems: (...args) => mockBulkUpdateMediaCollectionItems(...args),
  removeMediaCollectionItem: (...args) => mockRemoveMediaCollectionItem(...args),
  deleteImage: (...args) => mockDeleteImage(...args),
  cancelImagePendingDelete: (...args) => mockCancelImagePendingDelete(...args),
  deleteVideoHistoryItem: vi.fn(),
  localizeMediaCollection: (...args) => mockLocalizeMediaCollection(...args),
}));

vi.mock('../components/ui/Toast');


const mockUpdateAnnotation = vi.fn();
const mockUpdateAnnotationsBulk = vi.fn();

vi.mock('../hooks/useMediaAnnotations', () => ({
  useMediaAnnotations: () => ({
    annotations: {},
    toggleStar: vi.fn(),
    updateAnnotation: (...args) => mockUpdateAnnotation(...args),
    updateAnnotationsBulk: (...args) => mockUpdateAnnotationsBulk(...args),
    getCardProps: () => ({}),
  }),
}));

vi.mock('../hooks/useMediaPreviewActions', () => ({
  default: ({ onCleanComplete }) => ({
    handleRemix: vi.fn(),
    handleSendToVideo: vi.fn(),
    handleSendTo3d: vi.fn(),
    handleContinue: vi.fn(),
    handleClean: vi.fn(),
    handleFilmLookComplete: variant => onCleanComplete(variant),
  }),
}));

vi.mock('../hooks/usePreviewRoute', () => ({
  default: () => [null, vi.fn()],
}));

vi.mock('../components/media/MediaCard', () => ({
  default: ({ item, onClick, onDelete, onCancelPendingDelete, pendingPeerName, onAnalyzePrompt, canAnalyzePrompt, ...props }) => (
    <>
      <button type="button" data-testid="media-card" data-actions={Object.keys(props).filter(name => /^on[A-Z]/.test(name) && props[name]).sort().join(' ')}
        onClick={() => onClick?.(item)}>{item.filename || item.key}</button>
      {onDelete && !item.pendingDelete && <button type="button" onClick={() => onDelete(item)}>Delete {item.filename || item.key}</button>}
      {onAnalyzePrompt && canAnalyzePrompt && <button type="button" onClick={() => onAnalyzePrompt(item)}>Analyze {item.filename}</button>}
      {item.pendingDelete && (
        <>
          <span>Delete pending on {pendingPeerName}</span>
          <button type="button" onClick={() => onCancelPendingDelete(item)}>Cancel pending delete</button>
        </>
      )}
    </>
  ),
}));

vi.mock('../components/media/MediaPreview', () => ({
  default: ({ onFilmLookComplete, items, paging }) => <>
    <button type="button" onClick={() => onFilmLookComplete({ filename: 'a_look.png', filmLookFrom: 'a.png' })}>Bake film look</button>
    <output data-testid="viewer-paging">{`${items.at(-1)?.key} ${paging.lastPagedKey} ${paging.hasMore}`}</output>
  </>,
}));
vi.mock('../components/media/PromptFromMedia', () => ({
  PromptFromMediaModal: ({ item, open, onClose }) => open && <div role="dialog" aria-label="Analyze source media">
    <span>{item.filename}</span><button type="button" onClick={onClose}>Close analysis</button>
  </div>,
}));
vi.mock('../components/media/VideoUpscaleDrawer', () => ({ default: () => null }));
vi.mock('../components/media/MediaJobsQueue', () => ({ default: ({ kind }) => <div data-testid="queue">{kind}</div> }));
// The page logic under test, not the row window (MediaLibraryGrid.test covers it).
vi.mock('../components/media/MediaHistoryGrid', () => ({ default: ({ items, children }) => <div>{items.map(children)}</div> }));

// Stands in for the popover's collection rows: one clickable destination so a
// test can drive bulkMoveOrCopy end to end.
vi.mock('../components/media/BulkTargetPicker', () => ({
  default: ({ onPick }) => (
    <button type="button" onClick={() => onPick('col-target', 'Target Collection')}>
      pick target
    </button>
  ),
}));

vi.mock('../components/sharing/ShareToButton', () => ({
  default: () => null,
}));

vi.mock('../components/media/normalize', async (importOriginal) => {
  const actual = await importOriginal();
  const normalizeImage = (i) => ({
    kind: 'image',
    key: `image:${i.filename}`,
    filename: i.filename,
    ref: i.filename,
    // The real normalizer fills this display placeholder for a prompt-less image.
    prompt: i.prompt || '(no prompt)',
    pendingDelete: i.pendingDelete,
  });
  const normalizeVideo = (v) => ({
    kind: 'video',
    key: `video:${v.id}`,
    id: v.id,
    ref: v.id,
  });
  return {
    ...actual,
    normalizeImage,
    normalizeVideo,
    normalizeMediaRow: (row) => (row.kind === 'image' ? normalizeImage(row.data) : normalizeVideo(row.data)),
  };
});

import toast from '../components/ui/Toast';
import socket from '../services/socket';
import { updateMediaCollection } from '../services/apiImageVideo';
import MediaCollectionDetail from './MediaCollectionDetail';
import { UNSORTED_ID } from '../lib/unsorted';

// ── Fixtures ─────────────────────────────────────────────────────────────────

const IMAGE_A = { filename: 'a.png', createdAt: '2024-01-02' };
const IMAGE_B = { filename: 'b.png', createdAt: '2024-01-01' };
const VIDEO_C = { id: 'vid-c', createdAt: '2024-01-03' };

// A collection that contains IMAGE_A (so IMAGE_B and VIDEO_C are "unsorted").
const REAL_COLLECTION = {
  id: 'col-real',
  name: 'My Collection',
  items: [{ kind: 'image', ref: IMAGE_A.filename, addedAt: '2024-01-02' }],
};

function renderUnsorted() {
  return render(
    <MemoryRouter initialEntries={[`/media/collections/${UNSORTED_ID}`]}>
      <Routes>
        <Route path="/media/collections/:id" element={<MediaCollectionDetail />} />
      </Routes>
    </MemoryRouter>,
  );
}

function renderReal() {
  return render(
    <MemoryRouter initialEntries={['/media/collections/col-real']}>
      <Routes>
        <Route path="/media/collections/:id" element={<MediaCollectionDetail />} />
      </Routes>
    </MemoryRouter>,
  );
}

// ── Setup default mock return values ─────────────────────────────────────────

beforeEach(() => {
  vi.clearAllMocks();
  // Default: all three images + video; one real collection that contains IMAGE_A
  mockListImageGallery.mockResolvedValue([IMAGE_A, IMAGE_B]);
  mockListVideoHistory.mockResolvedValue([VIDEO_C]);
  mockListMediaCollectionSummaries.mockResolvedValue([REAL_COLLECTION]);
  mockGetMediaCollection.mockResolvedValue(REAL_COLLECTION);
  mockGetMediaCollectionPrimary.mockResolvedValue({
    instanceId: null, machines: [{ instanceId: 'inst-a', name: 'Studio' }], run: null,
  });
  mockPullMissingMetadata.mockResolvedValue({ attempted: 1, recovered: 1 });
  mockUpdateAnnotation.mockResolvedValue({ ok: true, entry: null });
  mockUpdateAnnotationsBulk.mockImplementation(async (keys) => ({
    ok: true, entries: {}, updatedCount: keys.length, failedCount: 0,
  }));
  mockAddMediaCollectionItem.mockResolvedValue({ id: 'col-target', name: 'Target Collection', items: [] });
  mockBulkUpdateMediaCollectionItems.mockImplementation(async (id, { add, remove }) => ({
    collection: id === 'col-target' ? { id: 'col-target', name: 'Target Collection', items: [] } : REAL_COLLECTION,
    added: add?.length ?? 0,
    removed: remove?.length ?? 0,
  }));
  mockRemoveMediaCollectionItem.mockResolvedValue(REAL_COLLECTION);
});

// ── Unsorted view tests ───────────────────────────────────────────────────────

describe('MediaCollectionDetail — collection list loading', () => {
  it('loads the summary form for the bulk picker and never the full collection list', async () => {
    renderReal();
    await waitFor(() => expect(mockListMediaCollectionSummaries).toHaveBeenCalledWith({}, { silent: true }));
  });
});

describe('MediaCollectionDetail — Unsorted view', () => {
  it('links its Search to the Unsorted filter of Media History', async () => {
    renderUnsorted();
    await screen.findByText('b.png');
    expect(screen.getByRole('link', { name: 'Search' })).toHaveAttribute('href', '/media/history?collection=unsorted');
  });

  it('keeps Storage closed until the menu opens it', async () => {
    const user = userEvent.setup();
    renderUnsorted();
    await user.click(await screen.findByRole('button', { name: 'Collection actions' }));
    expect(screen.queryByRole('combobox', { name: 'Primary machine' })).toBeNull();
    await user.click(screen.getByRole('menuitemcheckbox', { name: 'Storage' }));
    expect(await screen.findByRole('combobox', { name: 'Primary machine' })).toBeInTheDocument();
  });

  it('shows Storage by itself while a consolidation runs', async () => {
    mockGetMediaCollectionPrimary.mockResolvedValueOnce({
      instanceId: 'inst-a', machines: [{ instanceId: 'inst-a', name: 'Studio' }],
      run: { running: true, cancelling: false, completed: 0, total: 3, released: 0, pending: 0, kept: 0, failed: 0, details: [] },
    });
    renderUnsorted();
    expect(await screen.findByRole('combobox', { name: 'Primary machine' })).toBeInTheDocument();
  });

  it('confirms a one-time Unsorted consolidation against the selected machine', async () => {
    mockSetMediaCollectionPrimary.mockImplementationOnce(async () => {
      mockGetMediaCollectionPrimary.mockResolvedValueOnce({
        instanceId: null,
        machines: [{ instanceId: 'inst-a', name: 'Studio' }],
        run: { running: false, completed: 2, total: 2, released: 1, pending: 0, kept: 0, failed: 0, details: [] },
      });
    });
    const user = userEvent.setup();
    renderUnsorted();
    await user.click(await screen.findByRole('button', { name: 'Collection actions' }));
    await user.click(screen.getByRole('menuitemcheckbox', { name: 'Storage' }));
    const machine = await screen.findByRole('option', { name: 'Studio' });
    await user.selectOptions(screen.getByLabelText('Primary machine'), machine);
    expect(screen.getByText(/outside the current page or filters/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Consolidate Unsorted' }));
    expect(screen.getByText(/Consolidate Unsorted on Studio.*Trash/)).toBeInTheDocument();
    expect(mockSetMediaCollectionPrimary).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mockSetMediaCollectionPrimary).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Consolidate Unsorted' }));
    await user.click(screen.getByRole('button', { name: 'Confirm consolidation' }));
    expect(mockSetMediaCollectionPrimary).toHaveBeenCalledWith(UNSORTED_ID, 'inst-a', { silent: true });
    expect(await screen.findByText(/2 of 2 files verified/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Consolidate Unsorted' })).toBeDisabled();
  });

  it('renders "Pull missing prompts" button on the unsorted view', async () => {
    renderUnsorted();
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /pull missing prompts/i })).toBeInTheDocument();
    });
  });

  it('button is disabled when there are no unsorted images', async () => {
    // Make every image belong to the real collection so nothing is unsorted.
    mockListMediaCollectionSummaries.mockResolvedValue([
      {
        ...REAL_COLLECTION,
        items: [
          { kind: 'image', ref: IMAGE_A.filename, addedAt: '2024-01-02' },
          { kind: 'image', ref: IMAGE_B.filename, addedAt: '2024-01-01' },
          { kind: 'video', ref: VIDEO_C.id, addedAt: '2024-01-03' },
        ],
      },
    ]);
    renderUnsorted();
    await waitFor(() => {
      const btn = screen.getByRole('button', { name: /pull missing prompts/i });
      expect(btn).toBeDisabled();
    });
  });

  it('calls pullMissingMetadata with only image filenames (not video ids)', async () => {
    const user = userEvent.setup();
    renderUnsorted();
    await waitFor(() => screen.getByRole('button', { name: /pull missing prompts/i }));

    await user.click(screen.getByRole('button', { name: /pull missing prompts/i }));

    await waitFor(() => expect(mockPullMissingMetadata).toHaveBeenCalledOnce());
    // IMAGE_B is unsorted (IMAGE_A is in col-real); VIDEO_C should not appear.
    const [filenames] = mockPullMissingMetadata.mock.calls[0];
    expect(filenames).toContain(IMAGE_B.filename);
    expect(filenames).not.toContain(IMAGE_A.filename);
    expect(filenames).not.toContain(VIDEO_C.id);
  });

  it('toasts success when prompts are recovered', async () => {
    mockPullMissingMetadata.mockResolvedValue({ attempted: 1, recovered: 1 });
    const user = userEvent.setup();
    renderUnsorted();
    await waitFor(() => screen.getByRole('button', { name: /pull missing prompts/i }));

    await user.click(screen.getByRole('button', { name: /pull missing prompts/i }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(
      expect.stringMatching(/recovered prompts for 1\/1/i),
    ));
  });

  it('toasts neutral message when no prompts are found', async () => {
    mockPullMissingMetadata.mockResolvedValue({ attempted: 1, recovered: 0 });
    const user = userEvent.setup();
    renderUnsorted();
    await waitFor(() => screen.getByRole('button', { name: /pull missing prompts/i }));

    await user.click(screen.getByRole('button', { name: /pull missing prompts/i }));

    await waitFor(() => expect(toast).toHaveBeenCalledWith(
      expect.stringMatching(/no missing prompts found/i),
    ));
  });

  it('refreshes the image list after a successful pull', async () => {
    // First load: IMAGE_B unsorted. After pull: IMAGE_B is now in a collection.
    const updatedCollection = {
      ...REAL_COLLECTION,
      items: [
        ...REAL_COLLECTION.items,
        { kind: 'image', ref: IMAGE_B.filename, addedAt: '2024-01-01' },
      ],
    };
    mockPullMissingMetadata.mockResolvedValue({ attempted: 1, recovered: 1 });
    mockListMediaCollectionSummaries
      .mockResolvedValueOnce([REAL_COLLECTION])   // initial load
      .mockResolvedValue([updatedCollection]);     // refresh after pull

    const user = userEvent.setup();
    renderUnsorted();
    await waitFor(() => screen.getByRole('button', { name: /pull missing prompts/i }));
    await user.click(screen.getByRole('button', { name: /pull missing prompts/i }));

    // listMediaCollectionSummaries should be called a second time (the refresh).
    await waitFor(() => {
      expect(mockListMediaCollectionSummaries.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
  });
});

// ── Non-unsorted view: button must NOT appear ─────────────────────────────────

describe('MediaCollectionDetail — regular collection view', () => {
  const socketHandler = (name) => socket.on.mock.calls.findLast(([event]) => event === name)[1];

  it('rereads for its own collection event only, and keeps the cards mounted', async () => {
    renderReal();
    const card = await screen.findByText('a.png');
    const reads = mockGetMediaCollection.mock.calls.length;

    await act(async () => socketHandler('media-collection:changed')({ id: 'col-other' }));
    expect(mockGetMediaCollection).toHaveBeenCalledTimes(reads);

    mockGetMediaCollection.mockResolvedValue({ ...REAL_COLLECTION, items: [...REAL_COLLECTION.items, { kind: 'image', ref: IMAGE_B.filename }] });
    await act(async () => socketHandler('media-collection:changed')({ id: REAL_COLLECTION.id }));
    expect(await screen.findByText('b.png')).toBeInTheDocument();
    expect(screen.getByText('a.png')).toBe(card);
  });

  it('shows upscale and erase jobs above the items', async () => {
    renderReal();
    const card = await screen.findByText('a.png');
    const queues = screen.getAllByTestId('queue');
    expect(queues.map((queue) => queue.textContent)).toEqual(['video-upscale', 'video-erase']);
    for (const queue of queues) expect(queue.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('starts a rename from the current name after a rename elsewhere', async () => {
    renderReal();
    await screen.findByRole('button', { name: 'My Collection' });
    mockGetMediaCollection.mockResolvedValue({ ...REAL_COLLECTION, name: 'Renamed Collection' });
    await act(async () => socketHandler('media-collection:changed')({ id: REAL_COLLECTION.id }));
    fireEvent.click(await screen.findByRole('button', { name: 'Renamed Collection' }));
    expect(screen.getByRole('textbox', { name: 'Collection name' })).toHaveValue('Renamed Collection');
  });

  it('removes the card of an image deleted elsewhere', async () => {
    renderReal();
    await screen.findByText('a.png');

    mockListImageGallery.mockResolvedValue([IMAGE_B]);
    await act(async () => socketHandler('media:history:changed')({ kind: 'image', op: 'delete', ids: [IMAGE_A.filename] }));
    await waitFor(() => expect(screen.queryByText('a.png')).toBeNull());
  });

  it('refreshes the Copy locally action when a hosted video history row arrives', async () => {
    const item = { kind: 'video', ref: VIDEO_C.id, location: 'missing' };
    mockGetMediaCollection.mockResolvedValue({ ...REAL_COLLECTION, items: [item] });
    renderReal();
    await screen.findByText('My Collection');
    expect(screen.queryByRole('button', { name: 'Copy 1 to this machine' })).toBeNull();

    mockGetMediaCollection.mockResolvedValue({ ...REAL_COLLECTION, items: [{ ...item, location: 'remote' }] });
    const [, onHistoryChanged] = socket.on.mock.calls.find(([event]) => event === 'media:history:changed');
    act(() => onHistoryChanged({ kind: 'video', op: 'upsert', ids: [VIDEO_C.id] }));
    expect(await screen.findByRole('button', { name: 'Copy 1 to this machine' })).toBeInTheDocument();
  });

  it('assigns the chosen primary and reports copies left queued or kept', async () => {
    mockSetMediaCollectionPrimary.mockImplementationOnce(async () => {
      mockGetMediaCollectionPrimary.mockResolvedValueOnce({
        instanceId: 'inst-a',
        machines: [{ instanceId: 'inst-a', name: 'Studio' }],
        run: { running: false, completed: 1, total: 1, released: 1, pending: 1, kept: 1, failed: 0, details: [] },
      });
    });
    const user = userEvent.setup();
    renderReal();
    await user.click(await screen.findByRole('button', { name: 'Collection actions' }));
    await user.click(screen.getByRole('menuitemcheckbox', { name: 'Storage' }));
    const machine = await screen.findByRole('option', { name: 'Studio' });
    await user.selectOptions(screen.getByLabelText('Primary machine'), machine);
    await user.click(screen.getByRole('button', { name: 'Set primary and consolidate' }));

    expect(mockSetMediaCollectionPrimary).toHaveBeenCalledWith(REAL_COLLECTION.id, 'inst-a', { silent: true });
    expect(await screen.findByText(/1 release queued at finish.*1 copy kept/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Consolidate again' })).toBeEnabled();
  });
  it('does NOT render "Pull missing prompts" on a real collection', async () => {
    renderReal();
    await waitFor(() => screen.getByText('My Collection'));
    expect(screen.queryByRole('button', { name: /pull missing prompts/i })).toBeNull();
  });

  it('links Search to Media History filtered to this collection', async () => {
    renderReal();
    const link = await screen.findByRole('link', { name: 'Search' });
    expect(link.getAttribute('href')).toBe('/media/history?collection=col-real');
  });
});

describe('MediaCollectionDetail — kind filter', () => {
  const MIXED = { ...REAL_COLLECTION, items: [
    { kind: 'image', ref: IMAGE_A.filename },
    { kind: 'image', ref: 'hosted.png', location: 'remote' },
    { kind: 'video', ref: VIDEO_C.id },
  ] };
  const pill = (name) => screen.getByRole('button', { name });
  beforeEach(() => mockGetMediaCollection.mockResolvedValue(MIXED));

  it('shows one kind at a time and counts peer-hosted images', async () => {
    const user = userEvent.setup();
    renderReal();
    await screen.findByText('a.png');
    expect(pill(/^All\s*3$/)).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('video:vid-c')).toBeInTheDocument();

    const videos = pill(/^Videos\s*1$/);
    await user.click(videos);
    // The filter and the title stay mounted while the videos load.
    expect(pill(/^Videos\s*1$/)).toBe(videos);
    await waitFor(() => expect(screen.getByText('video:vid-c')).toBeInTheDocument());
    expect(screen.queryByText('a.png')).toBeNull();
    expect(screen.queryByText('hosted.png')).toBeNull();
    expect(screen.getByRole('link', { name: 'Search' })).toHaveAttribute('href', '/media/history?collection=col-real&kind=video');

    await user.click(pill(/^Images\s*2$/));
    expect(await screen.findByText('a.png')).toBeInTheDocument();
    expect(screen.getByText('hosted.png')).toBeInTheDocument();
    expect(screen.queryByText('video:vid-c')).toBeNull();

    await user.click(pill(/^All\s*3$/));
    expect(await screen.findByText('video:vid-c')).toBeInTheDocument();
  });

  it('opens on the kind in the URL and names an empty one', async () => {
    mockListVideoHistory.mockResolvedValue([]);
    render(
      <MemoryRouter initialEntries={['/media/collections/col-real?kind=video']}>
        <Routes><Route path="/media/collections/:id" element={<MediaCollectionDetail />} /></Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('No videos in this collection.')).toBeInTheDocument();
    fireEvent.click(pill(/^All\s*2$/));
    expect(await screen.findByText('a.png')).toBeInTheDocument();
  });

  it('drops selected items that the filter hides', async () => {
    const user = userEvent.setup();
    renderReal();
    await user.click(await screen.findByRole('button', { name: 'Select' }));
    await user.click(screen.getByText('a.png'));
    await user.click(screen.getByText('video:vid-c'));
    await user.click(pill(/^Videos\s*1$/));
    await screen.findByText('video:vid-c');
    await user.click(screen.getByRole('button', { name: 'Remove' }));
    expect(screen.getByText('Remove 1 selected?')).toBeInTheDocument();
  });

  it('drops them when Back changes the filter', async () => {
    const user = userEvent.setup();
    const path = '/media/collections/col-real';
    const router = createMemoryRouter([{ path: '/media/collections/:id', element: <MediaCollectionDetail /> }],
      { initialEntries: [`${path}?kind=video`, path] });
    render(<RouterProvider router={router} />);
    await user.click(await screen.findByRole('button', { name: 'Select' }));
    await user.click(screen.getByText('a.png'));
    await user.click(screen.getByText('video:vid-c'));
    await act(async () => { await router.navigate(-1); });
    await waitFor(() => expect(pill(/^Videos\s*1$/)).toHaveAttribute('aria-pressed', 'true'));
    await user.click(screen.getByRole('button', { name: 'Remove' }));
    expect(screen.getByText('Remove 1 selected?')).toBeInTheDocument();
  });

  it('keeps hidden items out of a retry when the filter changed during a failed removal', async () => {
    const user = userEvent.setup();
    let fail;
    mockBulkUpdateMediaCollectionItems.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    renderReal();
    await user.click(await screen.findByRole('button', { name: 'Select' }));
    await user.click(screen.getByText('a.png'));
    await user.click(screen.getByText('video:vid-c'));
    const confirmRemove = async () => {
      await user.click(screen.getByRole('button', { name: 'Remove' }));
      await user.click(screen.getByRole('button', { name: /Remove/ }));
    };
    await confirmRemove();
    await user.click(pill(/^Videos\s*1$/));
    await act(async () => fail(new Error('Example failure')));
    await confirmRemove();
    await waitFor(() => expect(mockBulkUpdateMediaCollectionItems).toHaveBeenCalledTimes(2));
    expect(mockBulkUpdateMediaCollectionItems.mock.calls[1][1]).toEqual({ remove: ['video:vid-c'] });
  });
});

describe('MediaCollectionDetail — a read that fails', () => {
  const failure = (status, message = 'Example failure') => Object.assign(new Error(message), { status });
  const EMPTY = /This collection is empty/;

  it('says that the items did not load, never that there are none, and Retry brings them back', async () => {
    mockListImageGallery.mockRejectedValue(failure(500));
    renderReal();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the items — Example failure');
    expect(screen.getByRole('heading', { level: 1, name: 'My Collection' })).toBeInTheDocument();
    expect(screen.queryByText(EMPTY)).toBeNull();
    mockListImageGallery.mockResolvedValue([IMAGE_A, IMAGE_B]);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('a.png')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps the failure of the collection itself on the page, and Retry opens it', async () => {
    mockGetMediaCollection.mockImplementation((id) => (id ? Promise.reject(failure(500)) : Promise.resolve(REAL_COLLECTION)));
    renderReal();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the collection');
    mockGetMediaCollection.mockResolvedValue(REAL_COLLECTION);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('a.png')).toBeInTheDocument();
  });

  it('says that a deleted collection is gone, without Retry', async () => {
    mockGetMediaCollection.mockRejectedValue(failure(404, 'Collection not found'));
    renderReal();
    expect(await screen.findByRole('alert')).toHaveTextContent('This collection no longer exists.');
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(screen.getByRole('link', { name: /Back to collections/ })).toHaveAttribute('href', '/media/collections');
  });

  it('keeps the loaded items when a later read of them fails', async () => {
    renderReal();
    await screen.findByText('a.png');
    mockListImageGallery.mockRejectedValue(failure(500));
    const [, onHistoryChanged] = socket.on.mock.calls.findLast(([event]) => event === 'media:history:changed');
    await act(async () => onHistoryChanged({ kind: 'image', op: 'upsert', ids: ['other.png'] }));
    expect(screen.getByText('a.png')).toBeInTheDocument();
  });
});

describe('MediaCollectionDetail — switching collections', () => {
  it('keeps the newer collection when the previous one answers late', async () => {
    const COL_A = { id: 'col-a', name: 'Alpha Collection', items: [] };
    const COL_B = { id: 'col-b', name: 'Beta Collection', items: [] };
    let resolveA;
    const slowA = new Promise((resolve) => { resolveA = resolve; });
    mockGetMediaCollection.mockImplementation((collectionId) => {
      if (collectionId === 'col-a') return slowA;
      if (collectionId === 'col-b') return Promise.resolve(COL_B);
      return Promise.resolve({ items: [] });
    });
    let navigateTo;
    function NavigateCapture() {
      navigateTo = useNavigate();
      return null;
    }
    render(
      <MemoryRouter initialEntries={['/media/collections/col-a']}>
        <NavigateCapture />
        <Routes>
          <Route path="/media/collections/:id" element={<MediaCollectionDetail />} />
        </Routes>
      </MemoryRouter>,
    );
    act(() => navigateTo('/media/collections/col-b'));
    await waitFor(() => screen.getByText('Beta Collection'));
    await act(async () => { resolveA(COL_A); await slowA; });
    expect(screen.getByText('Beta Collection')).toBeInTheDocument();
    expect(screen.queryByText('Alpha Collection')).toBeNull();
  });
});

it('the Back arrow returns to the collections list with its search', async () => {
  mockGetMediaCollection.mockResolvedValue(REAL_COLLECTION);
  const router = createMemoryRouter([
    { path: '/media/collections', element: null },
    { path: '/media/collections/:id', element: <MediaCollectionDetail /> },
  ], { initialEntries: ['/media/collections?q=fox&sort=name'] });
  render(<RouterProvider router={router} />);
  act(() => { router.navigate('/media/collections/col-real'); });
  fireEvent.click(await screen.findByRole('link', { name: 'Back' }));
  expect(router.state.location).toMatchObject({ pathname: '/media/collections', search: '?q=fox&sort=name' });
});

// ── bulkStar (#6018): must not report false success when items fail ──────────

describe('MediaCollectionDetail — bulkStar', () => {
  const THREE_ITEM_COLLECTION = {
    ...REAL_COLLECTION,
    items: [
      { kind: 'image', ref: IMAGE_A.filename, addedAt: '2024-01-02' },
      { kind: 'image', ref: IMAGE_B.filename, addedAt: '2024-01-01' },
      { kind: 'video', ref: VIDEO_C.id, addedAt: '2024-01-03' },
    ],
  };

  beforeEach(() => {
    mockGetMediaCollection.mockResolvedValue(THREE_ITEM_COLLECTION);
  });

  async function enterSelectModeAndSelectAll(user) {
    await waitFor(() => screen.getByRole('button', { name: /^select$/i }));
    await user.click(screen.getByRole('button', { name: /^select$/i }));
    await user.click(screen.getByRole('button', { name: /select all/i }));
  }

  it('toasts a single success message when every item succeeds', async () => {
    mockUpdateAnnotationsBulk.mockResolvedValue({ ok: true, entries: {}, updatedCount: 3, failedCount: 0 });
    const user = userEvent.setup();
    renderReal();
    await enterSelectModeAndSelectAll(user);

    await user.click(screen.getByRole('button', { name: /^star$/i }));

    await waitFor(() => expect(mockUpdateAnnotationsBulk).toHaveBeenCalledTimes(1));
    expect(mockUpdateAnnotationsBulk).toHaveBeenCalledWith(
      expect.arrayContaining([`image:${IMAGE_A.filename}`, `image:${IMAGE_B.filename}`, `video:${VIDEO_C.id}`]),
      { starred: true },
      { silent: true },
    );
    expect(mockUpdateAnnotation).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith('Favorited 3 items');
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('toasts a single failure message with no success toast when every item fails', async () => {
    mockUpdateAnnotationsBulk.mockResolvedValue({ ok: false, entries: {}, updatedCount: 0, failedCount: 3 });
    const user = userEvent.setup();
    renderReal();
    await enterSelectModeAndSelectAll(user);

    await user.click(screen.getByRole('button', { name: /^star$/i }));

    await waitFor(() => expect(mockUpdateAnnotationsBulk).toHaveBeenCalledTimes(1));
    expect(toast.error).toHaveBeenCalledWith('Failed to favorite items');
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('toasts a single consolidated message on partial failure (no contradictory success toast)', async () => {
    mockUpdateAnnotationsBulk.mockResolvedValue({ ok: false, entries: {}, updatedCount: 2, failedCount: 1 });
    const user = userEvent.setup();
    renderReal();
    await enterSelectModeAndSelectAll(user);

    await user.click(screen.getByRole('button', { name: /^star$/i }));

    await waitFor(() => expect(mockUpdateAnnotationsBulk).toHaveBeenCalledTimes(1));
    expect(toast.error).toHaveBeenCalledWith('Favorited 2 items; 1 failed');
    expect(toast.success).not.toHaveBeenCalled();
  });
});

// ── bulkMoveOrCopy (#6017): a move whose removal half fails is NOT a success ──

describe('MediaCollectionDetail — bulkMoveOrCopy move/remove failures', () => {
  const THREE_ITEM_COLLECTION = {
    ...REAL_COLLECTION,
    items: [
      { kind: 'image', ref: IMAGE_A.filename, addedAt: '2024-01-02' },
      { kind: 'image', ref: IMAGE_B.filename, addedAt: '2024-01-01' },
      { kind: 'video', ref: VIDEO_C.id, addedAt: '2024-01-03' },
    ],
  };

  beforeEach(() => {
    mockGetMediaCollection.mockResolvedValue(THREE_ITEM_COLLECTION);
  });

  async function selectAllAndMove(user) {
    await selectAll(user);
    await user.click(screen.getByRole('button', { name: /move…/i }));
    await user.click(screen.getByRole('button', { name: /pick target/i }));
  }

  async function selectAll(user) {
    await user.click(await screen.findByRole('button', { name: /^select$/i }));
    await user.click(screen.getByRole('button', { name: /select all/i }));
  }

  it('exposes the editable name as a level-one heading', async () => {
    const user = userEvent.setup();
    renderReal();
    const heading = await screen.findByRole('heading', { level: 1, name: 'My Collection' });
    await user.click(within(heading).getByRole('button', { name: 'My Collection' }));
    expect(screen.getByRole('textbox', { name: 'Collection name' })).toBeInTheDocument();
  });

  it('requires confirmation for the current selection before removing collection members', async () => {
    const user = userEvent.setup();
    renderReal();
    await selectAll(user);
    const removeButton = () => screen.getByRole('button', { name: 'Remove' });
    await user.click(removeButton());
    expect(screen.getByRole('group', { name: 'Remove 3 selected?' })).toBeInTheDocument();
    expect(mockBulkUpdateMediaCollectionItems).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mockBulkUpdateMediaCollectionItems).not.toHaveBeenCalled();
    await user.click(removeButton());
    await user.click(screen.getByRole('button', { name: 'Clear' }));
    expect(screen.queryByRole('group', { name: 'Remove 3 selected?' })).toBeNull();
    await user.click(screen.getByRole('button', { name: /select all/i }));
    expect(mockBulkUpdateMediaCollectionItems).not.toHaveBeenCalled();
    await user.click(removeButton());
    await user.click(removeButton());

    await waitFor(() => expect(mockBulkUpdateMediaCollectionItems).toHaveBeenCalledTimes(1));
    expect(mockRemoveMediaCollectionItem).not.toHaveBeenCalled();
    expect(toast.success).toHaveBeenCalledWith('Removed 3 items from "My Collection"');
    expect(screen.getByRole('region', { name: 'Media collection' })).toHaveFocus();
  });

  it('reports failed image verification only in the batch summary', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockVerifyImageNow.mockResolvedValueOnce({ verdict: 'pass' }).mockRejectedValueOnce(new Error('Verification failed'));
    const user = userEvent.setup();
    renderReal();
    await selectAll(user);
    await user.click(screen.getByRole('button', { name: 'Verify' }));

    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(
      'Batch verification: 1 passed, 0 defect(s) flagged, 1 could not be verified.',
    ));
    expect(toast.warning).toHaveBeenCalledOnce();
    expect(toast.error).not.toHaveBeenCalled();
    // No prompt is sent: the server reads the full sidecar prompt, never the card's placeholder.
    expect(mockVerifyImageNow.mock.calls.map(([data]) => data)).toStrictEqual(
      [IMAGE_A, IMAGE_B].map(({ filename }) => ({ filename, profileId: 'strict_anatomy', reviewer: undefined })),
    );
    for (const [, options] of mockVerifyImageNow.mock.calls) {
      expect(options).toEqual({ signal: expect.any(AbortSignal), silent: true });
    }
    expect(screen.queryByRole('button', { name: 'Cancel verification' })).toBeNull();
    log.mockRestore();
  });

  it.each(['cancel', 'unmount'])('stops the verification batch on %s', async (exit) => {
    const first = Promise.withResolvers();
    mockVerifyImageNow.mockReturnValueOnce(first.promise);
    const user = userEvent.setup();
    const { unmount } = renderReal();
    await selectAll(user);
    await user.click(screen.getByRole('button', { name: 'Verify' }));
    expect(screen.getByRole('button', { name: 'Verify' })).toBeDisabled();
    expect(screen.getByText('1 of 2')).toBeInTheDocument();
    const { signal } = mockVerifyImageNow.mock.lastCall[1];
    expect(signal.aborted).toBe(false);

    if (exit === 'unmount') unmount();
    else {
      await user.click(screen.getByRole('button', { name: 'Cancel verification' }));
      expect(screen.getByRole('button', { name: 'Verify' })).toBeEnabled();
      expect(screen.getByText(/of 3 selected/)).toBeInTheDocument();
    }
    expect(signal.aborted).toBe(true);

    await act(async () => first.resolve({ verdict: 'pass' }));
    expect(mockVerifyImageNow).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('shows landed verdicts and keeps focus on the page when a batch is canceled partway', async () => {
    const second = Promise.withResolvers();
    mockVerifyImageNow.mockResolvedValueOnce({ verdict: 'pass' }).mockReturnValueOnce(second.promise);
    const user = userEvent.setup();
    renderReal();
    await selectAll(user);
    await user.click(screen.getByRole('button', { name: /^remove$/i }));
    mockListImageGallery.mockClear();
    await user.click(screen.getByRole('button', { name: 'Verify' }));
    expect(screen.queryByRole('group', { name: 'Remove 3 selected?' })).toBeNull();
    await screen.findByText('2 of 2');
    expect(mockListImageGallery).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Cancel verification' }));

    await waitFor(() => expect(mockListImageGallery).toHaveBeenCalled());
    expect(screen.getByRole('region', { name: 'Media collection' })).toHaveFocus();
    await act(async () => second.resolve({ verdict: 'pass' }));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('toasts a plain success and exits select mode when every removal succeeds', async () => {
    const user = userEvent.setup();
    renderReal();
    await selectAllAndMove(user);

    await waitFor(() => expect(mockBulkUpdateMediaCollectionItems).toHaveBeenCalledTimes(2));
    expect(toast.success).toHaveBeenCalledWith('Moved 3 to "Target Collection"');
    expect(toast.error).not.toHaveBeenCalled();
    expect(screen.queryByText(/of 3 selected/)).toBeNull();
  });

  it('keeps a usable page focus target while a destination action disables and removes its opener', async () => {
    let finishAdd;
    mockBulkUpdateMediaCollectionItems.mockImplementationOnce(() => new Promise(resolve => { finishAdd = resolve; }));
    const user = userEvent.setup();
    renderReal();
    await selectAllAndMove(user);
    const region = screen.getByRole('region', { name: 'Media collection' });
    expect(screen.getByRole('button', { name: /move…/i })).toBeDisabled();
    expect(document.activeElement).toBe(region);
    await act(async () => finishAdd({ collection: REAL_COLLECTION, added: 3, removed: 0 }));
    await waitFor(() => expect(screen.queryByText(/of 3 selected/)).toBeNull());
    expect(document.activeElement).toBe(region);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Back' }));
  });

  it('reports the removal failure instead of a false success when every removal fails', async () => {
    mockBulkUpdateMediaCollectionItems.mockImplementation(async (id, { add }) => {
      if (add) return { collection: { id, name: 'Target Collection', items: [] }, added: add.length, removed: 0 };
      throw new Error('boom');
    });
    const user = userEvent.setup();
    renderReal();
    await selectAllAndMove(user);

    await waitFor(() => expect(mockBulkUpdateMediaCollectionItems).toHaveBeenCalledTimes(2));
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      'Copied 3 to "Target Collection", but 3 could not be removed from "My Collection": boom',
    );
    // Nothing left the source collection, and the half-moved items stay
    // selected so the user can retry.
    await waitFor(() => expect(within(screen.getByRole('group', { name: 'Selection' })).getByText('3')).toBeInTheDocument());
    expect(screen.getByText(/of 3 selected/)).toBeInTheDocument();
  });

  it('retries a failed move whose selected record is beyond the first page', async () => {
    const images = Array.from({ length: 62 }, (_, index) => ({ ...IMAGE_A, filename: `paged-${index}.png` }));
    let current = { ...REAL_COLLECTION, items: images.map(image => ({ kind: 'image', ref: image.filename })) };
    mockListImageGallery.mockResolvedValue(images);
    mockListVideoHistory.mockResolvedValue([]);
    mockGetMediaCollection.mockImplementation(async () => current);
    let failedOnce = false;
    mockBulkUpdateMediaCollectionItems.mockImplementation(async (id, { add, remove }) => {
      if (add) return { collection: { id, name: 'Target Collection', items: [] }, added: add.length, removed: 0 };
      if (!failedOnce) { failedOnce = true; throw new Error('retry'); }
      const removeSet = new Set(remove);
      current = { ...current, items: current.items.filter(item => !removeSet.has(`image:${item.ref}`)) };
      return { collection: current, added: 0, removed: remove.length };
    });
    const user = userEvent.setup();
    renderReal();
    await user.click(await screen.findByRole('button', { name: /show more/i }));
    await screen.findByText('paged-61.png');
    await user.click(screen.getByRole('button', { name: /^select$/i }));
    await user.click(screen.getByText('paged-60.png'));
    await user.click(screen.getByText('paged-61.png'));
    await user.click(screen.getByRole('button', { name: /move…/i }));
    await user.click(screen.getByRole('button', { name: /pick target/i }));
    await waitFor(() => expect(mockBulkUpdateMediaCollectionItems).toHaveBeenCalledTimes(2));
    // Both items stayed selected after the failed removal, still visible past the first page.
    expect(screen.getByText('paged-61.png')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^remove$/i }));
    const confirmation = screen.getByRole('group', { name: 'Remove 2 selected?' });
    await user.click(within(confirmation).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(mockBulkUpdateMediaCollectionItems).toHaveBeenCalledTimes(3));
    expect(mockBulkUpdateMediaCollectionItems.mock.calls[2][1]).toEqual({
      remove: ['image:paged-60.png', 'image:paged-61.png'],
    });
    await waitFor(() => expect(screen.queryByText('paged-61.png')).toBeNull());
  });

  it('reports add failure without removing anything from the source collection', async () => {
    mockBulkUpdateMediaCollectionItems.mockRejectedValueOnce(new Error('add failed'));
    const user = userEvent.setup();
    renderReal();
    await selectAllAndMove(user);

    await waitFor(() => expect(mockBulkUpdateMediaCollectionItems).toHaveBeenCalledTimes(1));
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(
      'Moved 0 to "Target Collection"; 3 failed: add failed',
    );
    expect(screen.getByText(IMAGE_A.filename)).toBeInTheDocument();
    expect(screen.getByText(IMAGE_B.filename)).toBeInTheDocument();
  });
  it('renders a peer-hosted image the gallery index cannot see, badges it, and copies it locally', async () => {
    mockListImageGallery.mockResolvedValue([IMAGE_A]);
    mockListVideoHistory.mockResolvedValue([]);
    mockGetMediaCollection.mockResolvedValue({
      ...REAL_COLLECTION,
      items: [
        { kind: 'image', ref: IMAGE_A.filename, location: 'local' },
        { kind: 'image', ref: 'hosted-on-peer.png', location: 'remote', hostPeerId: 'peer-1', hostPeerName: 'Studio Mac' },
      ],
    });
    mockLocalizeMediaCollection.mockResolvedValue({ requested: 1, started: 1 });
    const user = userEvent.setup();
    renderReal();
    // The stub row exists only because the collection annotates it as remote.
    expect(await screen.findByText('hosted-on-peer.png')).toBeInTheDocument();
    expect(screen.getByTitle(/Hosted by Studio Mac/)).toBeInTheDocument();
    // A rename answers without the locations.
    updateMediaCollection.mockResolvedValue({ ...REAL_COLLECTION, name: 'Renamed', items: [{ kind: 'image', ref: IMAGE_A.filename }, { kind: 'image', ref: 'hosted-on-peer.png' }] });
    await user.click(screen.getByRole('button', { name: REAL_COLLECTION.name }));
    await user.clear(screen.getByRole('textbox', { name: 'Collection name' }));
    await user.type(screen.getByRole('textbox', { name: 'Collection name' }), 'Renamed{Enter}');
    expect(await screen.findByRole('button', { name: 'Renamed' })).toBeInTheDocument();
    expect(screen.getByText('hosted-on-peer.png')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /copy 1 to this machine/i }));
    await waitFor(() => expect(mockLocalizeMediaCollection).toHaveBeenCalledWith(REAL_COLLECTION.id, ['image:hosted-on-peer.png'], { silent: true }));
  });

  it('shows a delete-pending badge on a hosted image whose delete waits on its host', async () => {
    mockListImageGallery.mockResolvedValue([]);
    mockListVideoHistory.mockResolvedValue([]);
    mockGetMediaCollection.mockResolvedValue({
      ...REAL_COLLECTION,
      items: [{
        kind: 'image', ref: 'hosted-on-peer.png', location: 'remote', hostPeerId: 'peer-1', hostPeerName: 'Studio Mac',
        pendingDelete: { peerId: 'peer-1', queuedAt: '2026-05-01T00:00:00.000Z' },
      }],
    });
    renderReal();
    expect(await screen.findByText('hosted-on-peer.png')).toBeInTheDocument();
    expect(screen.getByTitle(/Delete pending until Studio Mac is reachable/)).toBeInTheDocument();
    expect(screen.queryByTitle(/Hosted by Studio Mac/)).toBeNull();

    expect(screen.getByText('Delete pending on Studio Mac')).toBeInTheDocument();
    mockCancelImagePendingDelete.mockResolvedValueOnce({});
    await userEvent.setup().click(screen.getByRole('button', { name: 'Cancel pending delete' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Cancel pending delete' })).toBeNull());
    expect(mockCancelImagePendingDelete).toHaveBeenCalledWith('hosted-on-peer.png', { silent: true });
    expect(screen.getByTitle(/Hosted by Studio Mac/)).toBeInTheDocument();
    expect(screen.getByText('hosted-on-peer.png')).toBeInTheDocument();
  });

  it('keeps the pending-delete status and cancel on a Gallery tile', async () => {
    localStorage.setItem('portos:mediaCollectionGalleryView', '1');
    mockListImageGallery.mockResolvedValue([]);
    mockListVideoHistory.mockResolvedValue([]);
    mockGetMediaCollection.mockResolvedValue({
      ...REAL_COLLECTION,
      items: [{
        kind: 'image', ref: 'hosted-on-peer.png', location: 'remote', hostPeerId: 'peer-1', hostPeerName: 'Studio Mac',
        pendingDelete: { peerId: 'peer-1', queuedAt: '2026-05-01T00:00:00.000Z' },
      }],
    });
    mockCancelImagePendingDelete.mockResolvedValueOnce({});
    try {
      renderReal();
      expect((await screen.findByText('Delete pending on Studio Mac')).closest('[role="status"]')).not.toBeNull();
      expect(screen.getByRole('button', { name: 'Gallery', pressed: true })).toBeInTheDocument();
      await userEvent.setup().click(screen.getByRole('button', { name: 'Cancel pending delete' }));
      await waitFor(() => expect(screen.queryByText(/^Delete pending on/)).toBeNull());
      expect(mockCancelImagePendingDelete).toHaveBeenCalledWith('hosted-on-peer.png', { silent: true });
      expect(screen.getByRole('button', { name: 'Gallery', pressed: true })).toBeInTheDocument();
    } finally {
      localStorage.removeItem('portos:mediaCollectionGalleryView');
    }
  });

  it('removes a hosted image stub after the peer confirms deletion', async () => {
    mockListImageGallery.mockResolvedValue([]);
    mockListVideoHistory.mockResolvedValue([]);
    mockGetMediaCollection.mockResolvedValue({
      ...REAL_COLLECTION,
      items: [{ kind: 'image', ref: 'hosted-on-peer.png', location: 'remote' }],
    });
    mockDeleteImage.mockResolvedValueOnce({ status: 'deleted' });
    renderReal();

    await userEvent.setup().click(await screen.findByRole('button', { name: 'Delete hosted-on-peer.png' }));

    expect(mockDeleteImage).toHaveBeenCalledWith('hosted-on-peer.png', { silent: true, force: false });
    await waitFor(() => expect(screen.queryByText('hosted-on-peer.png')).not.toBeInTheDocument());
  });
});

it('uploads image and video files into the selected collection without replacing existing membership', async () => {
  let collection = { ...REAL_COLLECTION, items: [...REAL_COLLECTION.items] };
  const uploaded = [
    { kind: 'image', ref: 'new.png', data: { filename: 'new.png', prompt: 'Imported image' } },
    { kind: 'video', ref: 'new-video', data: { id: 'new-video', filename: 'new.mp4', prompt: 'Imported video' } },
  ];
  batchApi.importGalleryFile.mockReset().mockResolvedValueOnce(uploaded[0]).mockResolvedValueOnce(uploaded[1]);
  batchApi.assignImportedMedia.mockReset().mockImplementation(async (_id, item) => {
    collection = { ...collection, items: [...collection.items, { kind: item.kind, ref: item.ref }] };
    return { collection };
  });
  mockGetMediaCollection.mockImplementation(async () => collection);
  mockListImageGallery.mockResolvedValue([IMAGE_A, uploaded[0].data]);
  mockListVideoHistory.mockResolvedValue([uploaded[1].data]);
  renderReal();
  const input = await screen.findByLabelText('Upload / import');
  expect(input.multiple).toBe(true);
  fireEvent.change(input, { target: { files: [new File(['png'], 'new.png'), new File(['mp4'], 'new.mp4')] } });
  expect(await screen.findByText('2 of 2 imported')).toHaveClass('sr-only');
  expect(screen.queryByRole('list', { name: 'Import queue' })).not.toBeInTheDocument();
  expect(batchApi.assignImportedMedia.mock.calls.map(call => call[0])).toEqual(['col-real', 'col-real']);
  expect(collection.items).toEqual([REAL_COLLECTION.items[0], { kind: 'image', ref: 'new.png' }, { kind: 'video', ref: 'new-video' }]);
});

it('preserves peer-only image locations when assigning an uploaded file', async () => {
  const remote = { kind: 'image', ref: 'remote.png', location: 'remote', hostPeerId: 'peer-example', hostPeerName: 'Example Peer' };
  const imported = { kind: 'image', ref: 'local-upload.png', data: { filename: 'local-upload.png' } };
  mockGetMediaCollection.mockResolvedValue({ ...REAL_COLLECTION, items: [remote] });
  mockListImageGallery.mockResolvedValue([]);
  mockListVideoHistory.mockResolvedValue([]);
  batchApi.importGalleryFile.mockReset().mockResolvedValue(imported);
  batchApi.assignImportedMedia.mockReset().mockResolvedValue({ collection: { ...REAL_COLLECTION, items: [
    { kind: 'image', ref: remote.ref }, { kind: 'image', ref: imported.ref },
  ] } });
  renderReal();
  await screen.findByText('remote.png');
  fireEvent.change(screen.getByLabelText('Upload / import'), { target: { files: [new File(['png'], 'local-upload.png')] } });
  await screen.findByText('1 of 1 imported');
  expect(screen.getByText('remote.png')).toBeInTheDocument();
  expect(screen.getByTitle('Hosted by Example Peer — streamed on demand, not stored on this machine')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /Copy 1 to this machine/ })).toBeInTheDocument();
});

it('offers the History card actions on collection cards', async () => {
  renderReal();
  const card = await screen.findByText('a.png');
  expect(card.dataset.actions.split(' ')).toEqual(expect.arrayContaining(['onMakeVertical', 'onSendTo3d', 'onToggleHidden', 'onUpscale']));
});

it('shows a film-look copy the server filed into this collection without a reload', async () => {
  const look = { filename: 'a_look.png', filmLookFrom: 'a.png', createdAt: '2024-01-04' };
  renderReal();
  await screen.findByText('a.png');
  const filed = { ...REAL_COLLECTION, items: [...REAL_COLLECTION.items, { kind: 'image', ref: look.filename }] };
  // The bake already filed the copy, so the explicit add is a duplicate.
  mockAddMediaCollectionItem.mockRejectedValueOnce(Object.assign(new Error('Already in collection'), { code: 'ERR_DUPLICATE' }));
  mockGetMediaCollection.mockResolvedValue(filed);
  mockListImageGallery.mockResolvedValue([look, IMAGE_A, IMAGE_B]);
  fireEvent.click(screen.getByRole('button', { name: 'Bake film look' }));
  expect(await screen.findByText('a_look.png')).toBeInTheDocument();
  expect(mockAddMediaCollectionItem).toHaveBeenCalledWith('col-real', { kind: 'image', ref: 'a_look.png' }, { silent: true });
  expect(screen.queryByText('b.png')).toBeNull();
});

it('tells the viewer where the loaded rows end, before the ones held on another machine', async () => {
  const images = Array.from({ length: 70 }, (_, n) => ({ filename: `img-${n}.png` }));
  mockListImageGallery.mockResolvedValue(images);
  mockListVideoHistory.mockResolvedValue([]);
  mockGetMediaCollection.mockResolvedValue({ ...REAL_COLLECTION, items: [
    ...images.map(({ filename }) => ({ kind: 'image', ref: filename })),
    { kind: 'image', ref: 'peer.png', location: 'remote', hostPeerName: 'Studio' },
  ] });
  renderReal();
  await waitFor(() => expect(screen.getByTestId('viewer-paging')).toHaveTextContent('image:peer.png image:img-59.png true'));
});

it('keeps the keyboard at the selection bar in Select mode, and at Select after it', async () => {
  const user = userEvent.setup();
  renderReal();
  const select = await screen.findByRole('button', { name: 'Select' });
  act(() => select.focus());
  await user.keyboard('{Enter}');
  expect(screen.getByRole('group', { name: 'Selection' })).toHaveFocus();
  act(() => screen.getByRole('button', { name: 'Exit select mode' }).focus());
  await user.keyboard('{Enter}');
  expect(screen.getByRole('button', { name: 'Select' })).toHaveFocus();
});

it('opens the analysis modal directly from a collection thumbnail action', async () => {
  renderReal();
  fireEvent.click(await screen.findByRole('button', { name: 'Analyze a.png' }));
  expect(await screen.findByRole('dialog', { name: 'Analyze source media' })).toHaveTextContent('a.png');
  fireEvent.click(screen.getByRole('button', { name: 'Close analysis' }));
  expect(screen.queryByRole('dialog', { name: 'Analyze source media' })).not.toBeInTheDocument();
});
