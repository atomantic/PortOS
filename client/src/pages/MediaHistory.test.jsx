vi.mock('../services/apiProviders.js', () => ({ getProviders: async () => ({
  providers: [{ id: 'moonshot', name: 'Moonshot', type: 'api', imageReview: true, models: ['kimi-k2.5'] }],
}) }));
vi.mock('../services/apiLocalLlm', () => ({ getVisionModels: async () => ({ models: [] }) }));
const jobsApi = vi.hoisted(() => ({ getMediaJob: vi.fn() }));
vi.mock('../services/apiMediaJobs', () => jobsApi);
const verifierApi = vi.hoisted(() => ({ verifyImageNow: vi.fn() }));
vi.mock('../services/apiMedia', () => ({
  ...verifierApi,
  ...batchApi,
  lookupMediaUsages: vi.fn(async () => ({ items: {} })),
  ...unusedApi,
}));
const unusedApi = vi.hoisted(() => ({ getUnusedMediaSummary: vi.fn(), deleteUnusedMedia: vi.fn() }));
const batchApi = vi.hoisted(() => ({ importGalleryFile: vi.fn(), assignImportedMedia: vi.fn() }));
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, useLocation, useNavigate } from '../lib/router/index.js';

const { fetchPage, deleteImage, saveAnnotation, getGalleryImages, getVideoHistoryItem, listImageVariants, setImageHidden, stitchVideos, uploadGalleryImage, toast, socketHandlers } = vi.hoisted(() => ({ setImageHidden: vi.fn(), stitchVideos: vi.fn(), uploadGalleryImage: vi.fn(), toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), dismiss: vi.fn() }), socketHandlers: new Map(), fetchPage: vi.fn(), deleteImage: vi.fn(), saveAnnotation: vi.fn(), getGalleryImages: vi.fn(), getVideoHistoryItem: vi.fn(), listImageVariants: vi.fn() }));
const primaryApi = vi.hoisted(() => ({ listMediaCollectionSummaries: vi.fn(), getMediaCollectionPrimary: vi.fn(), setMediaCollectionPrimary: vi.fn() }));
const deleteApi = vi.hoisted(() => ({ deleteVideoHistoryItem: vi.fn(), cancelVideoPendingDelete: vi.fn(), cancelImagePendingDelete: vi.fn(), getInstances: vi.fn() }));
const bulkApi = vi.hoisted(() => ({ annotations: {}, filterRevision: 0, useMediaAnnotations: vi.fn(), updateAnnotationsBulk: vi.fn(), bulkUpdateMediaCollectionItems: vi.fn(), exportToShareBucket: vi.fn() }));
vi.mock('../services/apiSharing.js', () => ({
  listShareBuckets: async () => ({ buckets: [{ id: 'b1', name: 'Friends', mode: 'inbox', path: '/example' }] }),
  exportToShareBucket: bulkApi.exportToShareBucket,
}));
vi.mock('../services/apiImageVideo', () => ({
  bulkUpdateMediaCollectionItems: bulkApi.bulkUpdateMediaCollectionItems,
  createMediaCollection: vi.fn(),
  listMediaGalleryPage: fetchPage,
  listMediaCollectionSummaries: primaryApi.listMediaCollectionSummaries,
  getGalleryImages,
  getVideoHistoryItem,
  listImageVariants,
  deleteImage,
  setImageHidden,
  stitchVideos,
  uploadGalleryImage,
  deleteVideoHistoryItem: deleteApi.deleteVideoHistoryItem,
  cancelVideoPendingDelete: deleteApi.cancelVideoPendingDelete,
  cancelImagePendingDelete: deleteApi.cancelImagePendingDelete,
  getMediaCollectionPrimary: primaryApi.getMediaCollectionPrimary,
  setMediaCollectionPrimary: primaryApi.setMediaCollectionPrimary,
}));
vi.mock('../services/apiInstances.js', () => ({ getInstances: deleteApi.getInstances }));
vi.mock('../services/socket', () => ({ default: {
  on: (event, fn) => socketHandlers.set(event, [...(socketHandlers.get(event) ?? []), fn]),
  off: (event, fn) => socketHandlers.set(event, socketHandlers.get(event).filter((handler) => handler !== fn)),
} }));
const emit = (event, payload) => act(async () => socketHandlers.get(event).forEach((handler) => handler(payload)));
vi.mock('../components/ui/Toast', () => ({ default: toast }));
vi.mock('../hooks/useMediaCompletionRefresh', () => ({ useMediaCompletionRefresh: () => {} }));
vi.mock('../hooks/useMediaAnnotations', () => ({ useMediaAnnotations: (...args) => { bulkApi.useMediaAnnotations(...args); return { annotations: bulkApi.annotations, filterRevision: bulkApi.filterRevision, updateAnnotation: saveAnnotation, updateAnnotationsBulk: bulkApi.updateAnnotationsBulk, getCardProps: () => ({}) }; } }));
vi.mock('../hooks/useMediaPreviewActions', () => ({ default: () => ({}) }));
vi.mock('../components/media/VideoUpscaleDrawer', () => ({ default: () => null }));
vi.mock('../components/media/MediaJobsQueue', () => ({ default: ({ kind, hideWhenEmpty, allowClearFailed }) => <div data-testid="queue">{JSON.stringify({ kind, hideWhenEmpty, allowClearFailed })}</div> }));
vi.mock('../components/media/MediaPreview', () => ({ default: ({ preview, setPreview, onDelete }) => preview ? <div role="dialog">{preview.prompt}{preview.detailError && ' [details unavailable]'}<button type="button" onClick={() => onDelete(preview)}>Delete from preview</button><button type="button" onClick={() => setPreview(null)}>Close preview</button></div> : null }));
vi.mock('../components/media/MediaCard', () => ({ default: ({ item, onDelete, onToggleHidden, onToggleStar, onPreview, onClick, onAnnotate, onCancelPendingDelete, pendingPeerName }) => <div>{onClick && <button type="button" onClick={() => onClick(item)}>Pick {item.filename}</button>}<button type="button" onClick={() => onPreview(item)}>{item.prompt}</button><button type="button" onClick={() => onToggleStar(item)}>Favorite {item.filename}</button><button type="button" onClick={() => onDelete(item)}>Delete {item.filename}</button><button type="button" onClick={() => onToggleHidden?.(item)}>Hide or unhide {item.filename}</button><button type="button" onClick={() => onAnnotate?.(item)}>Annotate {item.filename}</button>{item.pendingDelete && <button type="button" onClick={() => onCancelPendingDelete(item)}>Cancel {item.filename} pending on {pendingPeerName}</button>}</div> }));
vi.mock('../components/media/MediaHistoryGrid', () => ({ default: ({ items, gap, estimateExtra, children }) => <div data-testid="grid" data-gap={gap} data-estimate-extra={estimateExtra}>{items.map(children)}</div> }));
import MediaHistory from './MediaHistory';
import useBusyControlFocus from '../hooks/useBusyControlFocus.js';

let rows;
beforeEach(() => {
  vi.resetAllMocks();
  bulkApi.filterRevision = 0;
  jobsApi.getMediaJob.mockResolvedValue({ status: 'queued' });
  primaryApi.listMediaCollectionSummaries.mockResolvedValue([{ id: 'col-1', name: 'Test Collection' }]);
  localStorage.clear();
  saveAnnotation.mockResolvedValue({ ok: true });
  rows = Array.from({ length: 61 }, (_, n) => ({ kind: 'image', data: { filename: `${n}.png`, prompt: `Picture ${n}`, createdAt: '2026-01-01' } }));
  fetchPage.mockImplementation(async ({ limit = 60, offset = 0, q = '', filename }) => {
    const matches = rows.filter(row => (!filename || row.data.filename === filename) && row.data.prompt.includes(q));
    return { items: matches.slice(offset, offset + limit), total: matches.length, offset, limit, counts: { all: matches.length, image: matches.length, video: 0 } };
  });
  getGalleryImages.mockImplementation(async filenames => rows.filter(row => filenames.includes(row.data.filename)).map(row => row.data));
  // Hydration tries the variants group first (mediaDetail.js's
  // `fetchImageVariantGroup`, #8341); resolving "not indexed" by default
  // falls back to `getGalleryImages` so the existing hydration tests below
  // exercise that fallback exactly as before.
  listImageVariants.mockImplementation(async () => ({ items: [] }));
  deleteImage.mockImplementation(async filename => { rows = rows.filter(row => row.data.filename !== filename); return { ok: true }; });
});
function LocationControls() {
  const location = useLocation();
  const navigate = useNavigate();
  return <>
    <output data-testid="location">{location.pathname}{location.search}</output>
    <button type="button" onClick={() => navigate('/media/image')}>Leave history</button>
    <button type="button" onClick={() => navigate(-1)}>Browser back</button>
    <button type="button" onClick={() => navigate(1)}>Browser forward</button>
  </>;
}

const open = (url = '/media/history', props = {}) => render(<MemoryRouter initialEntries={[url]}><MediaHistory {...props} /></MemoryRouter>);
const openTracked = (url, props = {}) => render(<MemoryRouter initialEntries={[url]}><MediaHistory {...props} /><LocationControls /></MemoryRouter>);
const currentLocation = () => new URL(screen.getByTestId('location').textContent, 'https://example.test');

it('opens Annotate with the way back to this search', async () => {
  openTracked('/media/history?q=Picture');
  fireEvent.click((await screen.findAllByRole('button', { name: /^Annotate / }))[0]);
  expect(currentLocation().pathname).toMatch(/^\/media\/annotate\//);
  expect(currentLocation().searchParams.get('returnTo')).toBe('/media/history?q=Picture');
});

describe('unused media cleanup', () => {
  const summary = { replaced: { count: 61, bytes: 6100 }, unlinked: { count: 2, bytes: 0 }, projects: [{ id: 'music-video:mv-1', label: 'Music video', title: 'Example Song', count: 63 }] };
  beforeEach(() => {
    unusedApi.getUnusedMediaSummary.mockResolvedValue(summary);
    unusedApi.deleteUnusedMedia.mockImplementation(async (keys) => {
      const gone = keys.filter((key) => key !== 'image:7.png');
      rows = rows.filter((row) => !gone.includes(`image:${row.data.filename}`));
      return { items: gone.map((key) => ({ key, status: 'deleted', gone: true })), skipped: keys.filter((key) => key === 'image:7.png') };
    });
  });

  it('lists one project from its link and sends the filter to the server', async () => {
    openTracked('/media/history?use=replaced&project=music-video%3Amv-1');
    expect(await screen.findByRole('button', { name: /^Other takes 61/ })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('combobox', { name: 'Project' })).toHaveDisplayValue('Music video: Example Song (63)');
    expect(fetchPage).toHaveBeenLastCalledWith(expect.objectContaining({ use: 'replaced', project: 'music-video:mv-1' }), { silent: true });
    fireEvent.click(screen.getByRole('button', { name: 'Unused' }));
    expect(currentLocation().search).toBe('');
    await screen.findByRole('button', { name: 'Picture 0' });
    expect(screen.queryByRole('region', { name: 'Unused media' })).not.toBeInTheDocument();
  });

  it('deletes only the picked files, after a confirm', async () => {
    open('/media/history?use=unused');
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Pick 3.png for deletion' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete 1' }));
    expect(unusedApi.deleteUnusedMedia).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Moved 1 file to the Trash. Empty it to free the space.'));
    expect(unusedApi.deleteUnusedMedia).toHaveBeenCalledExactlyOnceWith(['image:3.png'], { silent: true });
    expect(screen.queryByRole('checkbox', { name: 'Pick 3.png for deletion' })).not.toBeInTheDocument();
  });

  it('selects every match, past the loaded ones, deletes in batches and says what was kept', async () => {
    open('/media/history?use=unused');
    await screen.findByRole('checkbox', { name: 'Pick 0.png for deletion' });
    fireEvent.click(screen.getByRole('button', { name: 'Select all' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete 61' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Moved 60 files to the Trash. Empty it to free the space.'));
    expect(unusedApi.deleteUnusedMedia.mock.calls.map(([keys]) => keys.length)).toEqual([50, 11]);
    expect(toast).toHaveBeenCalledWith('1 file kept because something uses it now.');
  });

  it('says when another machine owns a file', async () => {
    unusedApi.deleteUnusedMedia.mockResolvedValue({ items: [{ key: 'image:3.png', status: 'elsewhere', gone: false }], skipped: [] });
    open('/media/history?use=unused');
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Pick 3.png for deletion' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('1 file kept because another machine owns it. Clean up there.'));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('holds deletion while a saved version of a film is still syncing', async () => {
    unusedApi.getUnusedMediaSummary.mockResolvedValue({ ...summary, unread: ['Late Film'] });
    open('/media/history?use=unused');
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Pick 3.png for deletion' }));
    expect(await screen.findByText(/“Late Film” is still syncing/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete 1' })).toBeDisabled();
  });
});

describe('URL-backed media filters', () => {
  it('shows all media when the collection in the address was deleted, as the select says', async () => {
    openTracked('/media/history?collection=gone');
    expect(await screen.findByRole('combobox', { name: 'Filter by collection' })).toHaveDisplayValue('All media');
    await waitFor(() => expect(fetchPage.mock.lastCall[0].collectionId).toBeUndefined());
  });

  it.each([
    ['/media/history', false, 'history'],
    ['/media/history?view=gallery', true, 'gallery'],
  ])('stores filters on %s and restores them through navigation and remount', async (path, galleryView, label) => {
    const { unmount } = openTracked(path);
    await screen.findByRole('button', { name: galleryView ? 'Preview image: Picture 0' : 'Picture 0' });
    fireEvent.change(screen.getByRole('searchbox', { name: `Search media ${label}` }), { target: { value: 'Picture 6' } });
    fireEvent.change(await screen.findByRole('combobox', { name: 'Filter by collection' }), { target: { value: 'col-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Favorites' }));
    fireEvent.click(screen.getByRole('button', { name: 'On this machine' }));
    fireEvent.click(screen.getByRole('button', { name: 'Good' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Video file size' }), { target: { value: String(100 * 1024 ** 2) } });
    const location = currentLocation();
    expect(Object.fromEntries(location.searchParams)).toEqual({
      ...(galleryView ? { view: 'gallery' } : {}),
      q: 'Picture 6', collection: 'col-1', fav: '1', local: '1',
      rating: 'good', minBytes: String(100 * 1024 ** 2), kind: 'video',
    });
    fireEvent.click(screen.getByRole('button', { name: 'Leave history' }));
    expect(currentLocation().pathname).toBe('/media/image');
    fireEvent.click(screen.getByRole('button', { name: 'Browser back' }));
    expect(currentLocation().href).toBe(location.href);
    fireEvent.click(screen.getByRole('button', { name: 'Browser forward' }));
    expect(currentLocation().pathname).toBe('/media/image');
    unmount();
    openTracked(location.pathname + location.search);
    const search = screen.getByRole('searchbox', { name: `Search media ${label}` });
    expect(search).toHaveValue('Picture 6');
    expect(screen.getByRole('button', { name: 'Good' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Favorites' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'On this machine' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('combobox', { name: 'Video file size' })).toHaveValue(String(100 * 1024 ** 2));
    expect(await screen.findByRole('combobox', { name: 'Filter by collection' })).toHaveValue('col-1');
    await waitFor(() => expect(fetchPage).toHaveBeenLastCalledWith(expect.objectContaining({
      q: 'Picture 6', collectionId: 'col-1', starred: true, localOnly: true, rating: 'good',
      kind: 'video', videoSizeOverBytes: 100 * 1024 ** 2,
    }), { silent: true }));
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /^Images / })));
    expect(currentLocation().searchParams.has('minBytes')).toBe(false);
    await act(async () => fireEvent.click(screen.getByRole('button', { name: `Clear Search media ${label}` })));
    expect(search).toHaveValue('');
    expect(currentLocation().searchParams.has('q')).toBe(false);
  });

  it.each(['preview', 'item'])('clears every filter without deleting the %s deep link', async (param) => {
    openTracked(`/media/history?q=missing&kind=video&collection=col-1&fav=1&local=1&rating=bad&minBytes=104857600&${param}=image%3A0.png`);
    await screen.findByRole('button', { name: 'Clear filters' });
    expect(await screen.findByRole('dialog')).toHaveTextContent('Picture 0');
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(Object.fromEntries(currentLocation().searchParams)).toEqual({ [param]: 'image:0.png' });
    expect(screen.getByRole('searchbox')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Favorites' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: 'Bad' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('combobox', { name: 'Video file size' })).toHaveValue('');
    expect(await screen.findByRole('dialog')).toHaveTextContent('Picture 0');
  });
});

describe('Made on or before (#26668)', () => {
  const field = () => screen.getByLabelText('Made on or before');
  const lastFilters = () => fetchPage.mock.lastCall[0];

  it('asks for what was made before the next local midnight, keeps the day in the address, and survives a remount and closing the viewer', async () => {
    const { unmount } = openTracked('/media/history?q=Picture&kind=image&collection=col-1&fav=1');
    await screen.findByRole('button', { name: 'Picture 0' });
    fireEvent.change(field(), { target: { value: '2025-11-02' } });
    expect(currentLocation().searchParams.get('until')).toBe('2025-11-02');
    // The day the clocks go back in New York has 25 hours.
    const before = new Date(2025, 10, 3).toISOString();
    expect(new Date(2025, 10, 2, 23, 30).toISOString() < before).toBe(true);
    await waitFor(() => expect(lastFilters()).toMatchObject({ before, q: 'Picture', kind: 'image', collectionId: 'col-1', starred: true }));
    fireEvent.click(await screen.findByRole('button', { name: 'Picture 0' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Close preview' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    const address = `${currentLocation().pathname}${currentLocation().search}`;
    unmount();
    openTracked(address);
    expect(field()).toHaveValue('2025-11-02');
    await waitFor(() => expect(lastFilters()).toMatchObject({ before }));
  });

  it('takes a typed date when it is complete', async () => {
    openTracked('/media/history?until=2025-11-02');
    await screen.findByRole('button', { name: 'Picture 0' });
    fireEvent.change(field(), { target: { value: '0002-11-20' } });
    expect(field()).toHaveValue('0002-11-20');
    expect(currentLocation().searchParams.get('until')).toBe('2025-11-02');
    fireEvent.change(field(), { target: { value: '2026-11-20' } });
    expect(currentLocation().searchParams.get('until')).toBe('2026-11-20');
    await waitFor(() => expect(lastFilters()).toMatchObject({ before: new Date(2026, 10, 21).toISOString() }));
  });

  it.each(['2026-02-31', 'yesterday', '0202-01-01x'])('ignores %s, which is no day', async (until) => {
    open(`/media/history?until=${until}`);
    await screen.findByRole('button', { name: 'Picture 0' });
    expect(lastFilters().before).toBeUndefined();
  });

  it.each([
    ['', 'Nothing was made on or before Jan 2, 2020.'],
    ['&fav=1', 'Nothing that matches was made on or before Jan 2, 2020.'],
    ['&q=fox', 'No matches for "fox" were made on or before Jan 2, 2020.'],
  ])('says so when nothing is that old%s, and Clear filters shows everything again', async (other, message) => {
    fetchPage.mockImplementation(async ({ before }) => ({ items: before ? [] : rows.slice(0, 1), total: before ? 0 : 1, offset: 0, limit: 60, counts: {} }));
    openTracked(`/media/history?until=2020-01-02${other}`);
    const clear = await screen.findByRole('button', { name: 'Clear filters' });
    expect(clear.parentElement).toHaveTextContent(message);
    fireEvent.click(clear);
    expect(currentLocation().search).toBe('');
    expect(field()).toHaveValue('');
    await screen.findByRole('button', { name: 'Picture 0' });
  });

  it('does not put an upload, which is made now, into an older day', async () => {
    uploadGalleryImage.mockResolvedValue({ filename: 'uploaded.png', path: '/data/images/uploaded.png' });
    const { container } = open('/media/history?view=gallery&until=2025-11-02');
    await screen.findByRole('button', { name: 'Preview image: Picture 0' });
    fireEvent.change(container.querySelector('input[type="file"]'), { target: { files: [new File(['x'], 'a.png', { type: 'image/png' })] } });
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Uploaded image to gallery'));
    expect(container.querySelector('[src*="uploaded"]')).toBeNull();
  });

  it('selects only the unused files of that day and before', async () => {
    unusedApi.getUnusedMediaSummary.mockResolvedValue({ replaced: { count: 61, bytes: 0 }, unlinked: { count: 0, bytes: 0 }, projects: [] });
    open('/media/history?use=unused&until=2025-11-02');
    await screen.findByRole('checkbox', { name: 'Pick 0.png for deletion' });
    fireEvent.click(screen.getByRole('button', { name: 'Select all' }));
    await waitFor(() => expect(lastFilters()).toMatchObject({ limit: 200, before: new Date(2025, 10, 3).toISOString() }));
  });
});

describe('an empty list', () => {
  it.each([['Clear filters', '?until=2020-01-02'], ['Show hidden (2)', '?q=fox']])('keeps the keyboard on the page when %s goes away with it', async (name, search) => {
    fetchPage.mockImplementation(async ({ before, q, hidden }) => {
      const none = before || (q && !hidden);
      return { items: none ? [] : rows.slice(0, 2), total: none ? 0 : 2, hiddenTotal: q ? 2 : 0, offset: 0, limit: 60, counts: {} };
    });
    // `App` mounts `useBusyControlFocus` for every page.
    const Page = () => { useBusyControlFocus(); return <main><MediaHistory /></main>; };
    render(<MemoryRouter initialEntries={[`/media/history${search}`]}><Page /></MemoryRouter>);
    (await screen.findByRole('button', { name })).focus();
    await userEvent.keyboard('{Enter}');
    await screen.findByRole('button', { name: 'Picture 0' });
    expect(document.activeElement).not.toBe(document.body);
    expect(screen.getByRole('main')).toContainElement(document.activeElement);
  });
});

it('counts the filters that a phone folds away on the button that opens them', async () => {
  open('/media/history?until=2025-11-02&fav=1&q=Picture');
  await screen.findByRole('button', { name: 'Picture 0' });
  const button = screen.getByRole('button', { name: 'Filters & tools (2)' });
  fireEvent.click(screen.getByRole('button', { name: 'Favorites' }));
  expect(button).toHaveTextContent('Filters & tools (1)');
  fireEvent.change(screen.getByLabelText('Made on or before'), { target: { value: '' } });
  expect(button).toHaveTextContent(/^Filters & tools$/);
  await act(async () => {});
});

// The list grows as its end comes into view, so nothing below it can be reached (#26300).
it.each([['/media/history', false], ['/media/gallery', true]])('shows upscale and erase jobs above the list on %s', async (path, galleryRoute) => {
  open(path, { galleryRoute });
  const grid = await screen.findByTestId('grid');
  const queues = screen.getAllByTestId('queue');
  expect(queues.map((queue) => JSON.parse(queue.textContent))).toEqual(
    ['video-upscale', 'video-erase'].map((kind) => ({ kind, hideWhenEmpty: true, allowClearFailed: true })),
  );
  for (const queue of queues) expect(queue.compareDocumentPosition(grid) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

describe('a link to one item', () => {
  const GONE = 'This item is no longer in the media library.';

  it('says that the item is gone, and Dismiss takes it out of the address', async () => {
    openTracked('/media/history?kind=image&preview=image%3Agone.png');
    expect(await screen.findByText(GONE)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText(GONE)).not.toBeInTheDocument();
    expect(Object.fromEntries(currentLocation().searchParams)).toEqual({ kind: 'image' });
  });

  it('opens an item beyond the first page, and says nothing when the lookup failed', async () => {
    const { unmount } = open('/media/history?preview=image%3A60.png');
    expect(await screen.findByRole('dialog')).toHaveTextContent('Picture 60');
    expect(screen.queryByText(GONE)).not.toBeInTheDocument();
    unmount();

    const lookup = Promise.reject(new Error('Example failure'));
    const list = fetchPage.getMockImplementation();
    fetchPage.mockImplementation((params) => (params.filename ? lookup : list(params)));
    open('/media/history?preview=image%3Agone.png');
    await screen.findByRole('button', { name: 'Picture 0' });
    await act(async () => {});
    expect(screen.queryByText(GONE)).not.toBeInTheDocument();
  });
});

describe('hidden media (#26846)', () => {
  beforeEach(() => {
    rows = rows.slice(0, 4);
    rows[2].data.hidden = true;
    fetchPage.mockImplementation(async ({ offset = 0, q = '', hidden }) => {
      const matches = rows.filter(row => row.data.prompt.includes(q));
      const listed = matches.filter(row => Boolean(row.data.hidden) === hidden);
      return { items: listed, total: listed.length, hiddenTotal: matches.filter(row => row.data.hidden).length, offset, counts: { all: listed.length, image: listed.length, video: 0 } };
    });
    setImageHidden.mockImplementation(async (filename, hidden) => {
      rows = rows.map(row => row.data.filename === filename ? { ...row, data: { ...row.data, hidden } } : row);
      return { ok: true, hidden };
    });
  });
  const filterChip = () => screen.queryByRole('button', { name: /^Hidden \(/ });
  const undo = async () => {
    const message = render(toast.mock.lastCall[0]({ id: 't' }));
    await act(async () => fireEvent.click(message.getByRole('button', { name: 'Undo' })));
    message.unmount();
  };

  it('hides a card with Undo, which puts it back, and counts it', async () => {
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Hide or unhide 1.png' }));
    await waitFor(() => expect(filterChip()).toHaveTextContent('Hidden (2)'));
    expect(screen.queryByRole('button', { name: 'Picture 1' })).toBeNull();
    await undo();
    expect(await screen.findByRole('button', { name: 'Picture 1' })).toBeInTheDocument();
    expect(filterChip()).toHaveTextContent('Hidden (1)');
  });

  it('opens the hidden items from the address, and Unhide takes one off the list', async () => {
    openTracked('/media/history?hidden=1&q=Picture');
    expect(await screen.findByRole('button', { name: 'Picture 2' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Picture 1' })).toBeNull();
    expect(filterChip()).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Hide or unhide 2.png' }));
    expect(await screen.findByRole('button', { name: 'Clear filters' })).toBeInTheDocument();
    expect(filterChip()).toHaveTextContent('Hidden (0)');
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(currentLocation().search).toBe('');
    expect(await screen.findByRole('button', { name: 'Picture 2' })).toBeInTheDocument();
    await waitFor(() => expect(filterChip()).toBeNull());
  });

  it('says that only hidden items match a search, and shows them', async () => {
    openTracked('/media/history?q=Picture+2');
    expect(await screen.findByText('Everything that matches is hidden.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show hidden (1)' }));
    expect(await screen.findByRole('button', { name: 'Picture 2' })).toBeInTheDocument();
    expect(currentLocation().searchParams.get('q')).toBe('Picture 2');
  });

  it('counts within the search, and is not offered in the Unused list', async () => {
    openTracked('/media/history?q=Picture+1&hidden=1');
    await waitFor(() => expect(filterChip()).toHaveTextContent('Hidden (0)'));
    unusedApi.getUnusedMediaSummary.mockResolvedValue({ replaced: { count: 0, bytes: 0 }, unlinked: { count: 0, bytes: 0 }, projects: [] });
    fireEvent.click(screen.getByRole('button', { name: 'Unused' }));
    expect(filterChip()).toBeNull();
    expect(currentLocation().searchParams.get('hidden')).toBeNull();
    expect(await screen.findByRole('button', { name: 'Picture 1' })).toBeInTheDocument();
  });
});

describe('batch image verification', () => {
  it('sends the selected provider and model to every image in the batch', async () => {
    rows = rows.slice(0, 2);
    verifierApi.verifyImageNow.mockResolvedValue({ verdict: 'pass' });
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Verify Images', pressed: false }));
    await screen.findByRole('option', { name: 'Moonshot' });
    fireEvent.change(screen.getByRole('combobox', { name: 'Vision reviewer provider' }), { target: { value: 'moonshot' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Vision reviewer model' }), { target: { value: 'kimi-k2.5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Select All (2)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Verify Selected (2)' }));

    await waitFor(() => expect(verifierApi.verifyImageNow).toHaveBeenCalledTimes(2));
    expect(verifierApi.verifyImageNow.mock.calls.map(([data]) => data)).toEqual(
      ['0.png', '1.png'].map((filename) => ({
        filename, profileId: 'strict_anatomy', reviewer: { providerId: 'moonshot', model: 'kimi-k2.5' },
      })),
    );
  });

  it.each(['toolbar', 'batch bar', 'stitch mode', 'unmount'])('stops a batch on %s cancellation', async (exit) => {
    rows = rows.slice(0, 2);
    const first = Promise.withResolvers();
    verifierApi.verifyImageNow.mockReturnValueOnce(first.promise);
    const { unmount } = open();
    const verify = await screen.findByRole('button', { name: 'Verify Images', pressed: false });
    const stitch = screen.getByRole('button', { name: 'Stitch', pressed: false });
    expect(verify.parentElement).toHaveClass('flex-wrap');
    for (const action of verify.parentElement.children) {
      expect(action).toHaveClass('min-h-[44px]', 'pointer-fine:sm:min-h-0');
    }

    fireEvent.click(verify);
    await screen.findByRole('button', { name: 'Pick 0.png' });
    expect(verify).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Select All (2)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Verify Selected (2)' }));
    expect(verifierApi.verifyImageNow).toHaveBeenCalledExactlyOnceWith({
      filename: '0.png', profileId: 'strict_anatomy', reviewer: undefined,
    }, { signal: expect.any(AbortSignal), silent: true });
    const { signal } = verifierApi.verifyImageNow.mock.lastCall[1];
    expect(signal.aborted).toBe(false);

    if (exit === 'unmount') unmount();
    else {
      if (exit === 'toolbar') fireEvent.click(screen.getByRole('button', { name: 'Cancel Verify (2)', pressed: true }));
      if (exit === 'batch bar') fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      if (exit === 'stitch mode') {
        fireEvent.click(stitch);
        expect(stitch).toHaveAttribute('aria-pressed', 'true');
      }
      expect(verify).toHaveAttribute('aria-pressed', 'false');
      expect(screen.queryByRole('region', { name: 'Batch verification toolbar' })).toBeNull();
    }
    expect(signal.aborted).toBe(true);
    await act(async () => first.resolve({ verdict: 'pass' }));
    expect(verifierApi.verifyImageNow).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('lets a new batch finish after the previous batch is canceled', async () => {
    rows = rows.slice(0, 2);
    const first = Promise.withResolvers();
    verifierApi.verifyImageNow.mockReturnValueOnce(first.promise).mockResolvedValue({ verdict: 'pass' });
    open();
    await screen.findByText('Picture 0');
    const runBatch = () => {
      fireEvent.click(screen.getByRole('button', { name: 'Verify Images' }));
      fireEvent.click(screen.getByRole('button', { name: 'Select All (2)' }));
      fireEvent.click(screen.getByRole('button', { name: 'Verify Selected (2)' }));
    };
    runBatch();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    runBatch();
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Batch verification complete: 2 passed, 0 defect(s) flagged.'));
    await act(async () => first.reject(new DOMException('Canceled', 'AbortError')));
    expect(verifierApi.verifyImageNow.mock.calls.map(([{ filename }]) => filename)).toEqual(['0.png', '0.png', '1.png']);
    expect(toast.success).toHaveBeenCalledTimes(1);
  });
});

describe('bounded media history', () => {
  it('toggles the secondary toolbar without clearing its filters', async () => {
    open();
    await screen.findByText('Picture 0');
    const disclosure = screen.getByRole('button', { name: 'Filters & tools' });
    expect(disclosure).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(disclosure);
    expect(disclosure).toHaveAttribute('aria-expanded', 'true');
    const localOnly = screen.getByRole('button', { name: 'On this machine' });
    expect(localOnly.closest('[id]').id).toBe(disclosure.getAttribute('aria-controls'));
    fireEvent.click(localOnly);
    fireEvent.click(disclosure);
    fireEvent.click(disclosure);
    expect(localOnly).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(fetchPage).toHaveBeenCalledWith(expect.objectContaining({ localOnly: true }), { silent: true }));
  });

  it('shows unknown counts while loading and after failure, then real zeros after Retry', async () => {
    rows = [];
    fetchPage.mockRejectedValueOnce(new Error('Page unavailable'));
    open();
    expect(screen.getByRole('button', { name: 'All —' })).toBeInTheDocument();
    expect(screen.queryByText(/Nothing here yet/)).toBeNull();
    await screen.findByText(/Could not load media history/);
    expect(screen.getByRole('button', { name: 'All —' })).toBeInTheDocument();
    expect(screen.queryByText(/Nothing here yet/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(/Nothing here yet/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'All 0' })).toBeInTheDocument();
  });

  it('loads the next server page, retries it without losing existing cards, and searches on the server', async () => {
    open();
    await screen.findByText('Picture 0');
    expect(screen.queryByText('Picture 60')).toBeNull();
    expect(fetchPage).toHaveBeenCalledWith(expect.objectContaining({ limit: 60, offset: 0, summary: true, hidden: false, compact: true }), { silent: true });
    fetchPage.mockRejectedValueOnce(new Error('Page unavailable'));
    fireEvent.click(screen.getByRole('button', { name: /Show more/ }));
    await screen.findByRole('alert');
    expect(screen.getByText('Picture 0')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading' }));
    await screen.findByText('Picture 60');
    expect(fetchPage).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 60 }), { silent: true });
    fireEvent.change(screen.getByLabelText('Search media history'), { target: { value: 'Picture 60' } });
    await waitFor(() => expect(fetchPage).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 0, q: 'Picture 60' }), { silent: true }));
    await waitFor(() => expect(screen.queryByText('Picture 0')).toBeNull());
    expect(await screen.findByText('Picture 60')).toBeInTheDocument();
  });

  it('hosts every shared file on one machine from the Hosting panel after confirmation', async () => {
    primaryApi.getMediaCollectionPrimary.mockResolvedValue({ instanceId: null, machines: [{ instanceId: 'inst-a', name: 'Studio' }], run: null });
    primaryApi.setMediaCollectionPrimary.mockResolvedValue({ instanceId: 'inst-a', run: { running: true } });
    open();
    await screen.findByText('Picture 0');
    expect(primaryApi.getMediaCollectionPrimary).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Hosting' }));
    fireEvent.change(screen.getByLabelText('Host shared media on'), { target: { value: (await screen.findByRole('option', { name: 'Studio' })).value } });
    expect(screen.getByText(/more than one machine holds/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Consolidate shared media' }));
    expect(primaryApi.setMediaCollectionPrimary).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm consolidation' }));
    await waitFor(() => expect(primaryApi.setMediaCollectionPrimary).toHaveBeenCalledWith('shared-media', 'inst-a', { silent: true }));
  });

  it('stars the card item by media key', async () => {
    open();
    await screen.findByText('Picture 0');
    fireEvent.click(screen.getByRole('button', { name: 'Favorite 0.png' }));
    await waitFor(() => expect(saveAnnotation).toHaveBeenCalledWith('image:0.png', { starred: true }));
  });

  it('filters the whole history to this machine and restores all media when toggled off', async () => {
    const listAll = fetchPage.getMockImplementation();
    fetchPage.mockImplementation(async filters => {
      if (!filters.localOnly) return listAll(filters);
      return { items: [rows[60]], total: 1, limit: 60, offset: filters.offset, counts: { all: 1, image: 1, video: 0 } };
    });
    open();
    await screen.findByText('Picture 0');
    const toggle = screen.getByRole('button', { name: 'On this machine' });
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(toggle);
    expect(await screen.findByText('Picture 60')).toBeInTheDocument();
    expect(fetchPage).toHaveBeenLastCalledWith(expect.objectContaining({ localOnly: true, offset: 0 }), { silent: true });
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Images 1' })).toBeInTheDocument();
    expect(screen.queryByText('Picture 0')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Show more/ })).not.toBeInTheDocument();
    fireEvent.click(toggle);
    expect(await screen.findByText('Picture 0')).toBeInTheDocument();
    expect(toggle).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: 'Images 61' })).toBeInTheDocument();
  });

  it('exposes the selected media type filter as pressed', async () => {
    open();
    await screen.findByText('Picture 0');
    const all = screen.getByRole('button', { name: 'All 61' });
    const images = screen.getByRole('button', { name: 'Images 61' });
    const videos = screen.getByRole('button', { name: 'Videos 0' });
    expect(all).toHaveAttribute('aria-pressed', 'true');
    expect(images).toHaveAttribute('aria-pressed', 'false');
    expect(videos).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(images);

    await waitFor(() => expect(fetchPage).toHaveBeenLastCalledWith(
      expect.objectContaining({ kind: 'image', offset: 0 }), { silent: true }));
    expect(all).toHaveAttribute('aria-pressed', 'false');
    expect(images).toHaveAttribute('aria-pressed', 'true');
    expect(videos).toHaveAttribute('aria-pressed', 'false');
  });

  it('requests size thresholds from the server and clears them when switching to Images', async () => {
    const listAll = fetchPage.getMockImplementation();
    fetchPage.mockImplementation(async filters => {
      if (!filters.videoSizeOverBytes) return listAll(filters);
      return { items: [], total: 0, limit: 60, offset: 0, counts: { all: 0, image: 0, video: 0 } };
    });
    open();
    await screen.findByText('Picture 0');
    const size = screen.getByRole('combobox', { name: 'Video file size' });
    for (const [label, bytes] of [['Over 100 MB', 100 * 1024 ** 2], ['Over 1 GB', 1024 ** 3]]) {
      fireEvent.change(size, { target: { value: screen.getByRole('option', { name: label }).value } });
      await waitFor(() => expect(fetchPage).toHaveBeenLastCalledWith(
        expect.objectContaining({ kind: 'video', videoSizeOverBytes: bytes, offset: 0 }), { silent: true }));
    }
    expect(await screen.findByText('No videos on this machine match this size filter.')).toBeInTheDocument();
    expect(screen.queryByText('Picture 0')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Images 0' }));
    await screen.findByText('Picture 0');
    expect(size).toHaveValue('');
    expect(fetchPage.mock.lastCall[0]).not.toHaveProperty('videoSizeOverBytes');
  });

  it('keeps the previously unseen last item reachable after deletion shifts offsets', async () => {
    open();
    await screen.findByText('Picture 0');
    fireEvent.click(screen.getByRole('button', { name: 'Delete 0.png' }));
    await screen.findByText('Picture 60');
    expect(screen.queryByText('Picture 0')).toBeNull();
    expect(screen.queryByRole('button', { name: /Show more/ })).toBeNull();
  });

  it('opens a compact card by hydrating only that record, and never shows the preview as its prompt', async () => {
    const full = 'Picture 0 ' + 'with a long stored prompt '.repeat(30);
    rows[0].data.prompt = full;
    fetchPage.mockImplementation(async ({ offset = 0 }) => ({
      items: rows.slice(offset, offset + 60).map(row => ({ kind: row.kind, data: { ...row.data, compact: true, prompt: row.data.prompt.slice(0, 12) + '…' } })),
      total: rows.length, offset, limit: 60, counts: { all: rows.length, image: rows.length, video: 0 },
    }));
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Picture 0 wi…' }));
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent(full.trim()));
    expect(getGalleryImages).toHaveBeenCalledTimes(1);
    expect(getGalleryImages).toHaveBeenCalledWith(['0.png'], { silent: true });
  });

  // #8341: opening an image used to cost two full-record reads (this
  // hydration's `gallery/lookup` PLUS the lightbox's own `variants` read for
  // the original-vs-cleaned toggle). The variants group always carries the
  // opened filename's own record, so hydration takes it from there and never
  // falls back to `getGalleryImages`.
  it('hydrates an opened image from the variants group without a separate gallery lookup', async () => {
    const full = 'Picture 0 ' + 'with a long stored prompt '.repeat(30);
    rows[0].data.prompt = full;
    fetchPage.mockImplementation(async ({ offset = 0 }) => ({
      items: rows.slice(offset, offset + 60).map(row => ({ kind: row.kind, data: { ...row.data, compact: true, prompt: row.data.prompt.slice(0, 12) + '…' } })),
      total: rows.length, offset, limit: 60, counts: { all: rows.length, image: rows.length, video: 0 },
    }));
    listImageVariants.mockImplementation(async filename => ({
      items: filename === '0.png' ? [rows[0].data] : [],
    }));
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Picture 0 wi…' }));
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent(full.trim()));
    expect(listImageVariants).toHaveBeenCalledWith('0.png');
    expect(getGalleryImages).not.toHaveBeenCalled();
  });

  it('marks a compact record whose detail read fails instead of passing its preview off as complete', async () => {
    fetchPage.mockImplementation(async ({ offset = 0 }) => ({
      items: rows.slice(offset, offset + 60).map(row => ({ kind: row.kind, data: { ...row.data, compact: true } })),
      total: rows.length, offset, limit: 60, counts: { all: rows.length, image: rows.length, video: 0 },
    }));
    getGalleryImages.mockRejectedValue(new Error('offline'));
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Picture 3' }));
    await waitFor(() => expect(screen.getByRole('dialog')).toHaveTextContent('Picture 3 [details unavailable]'));
  });

  it('resolves an older deep-linked preview with a one-item request outside the loaded page', async () => {
    open('/media/history?preview=image:60.png');
    expect(await screen.findByRole('dialog')).toHaveTextContent('Picture 60');
    expect(fetchPage).toHaveBeenCalledWith({ limit: 1, kind: 'image', filename: '60.png' }, { silent: true });
  });
});

it('imports a mixed batch from History and inserts both returned records', async () => {
  batchApi.importGalleryFile.mockImplementation(async file => {
    const row = file.name.endsWith('.png')
      ? { kind: 'image', ref: 'new.png', data: { filename: 'new.png', prompt: 'Imported image prompt' } }
      : { kind: 'video', ref: 'new-video', data: { id: 'new-video', filename: 'new.mp4', prompt: 'Imported video prompt' } };
    rows.unshift(row);
    return row;
  });
  open();
  await screen.findByText('Picture 0');
  const input = screen.getByLabelText('Upload / import');
  expect(input.multiple).toBe(true);
  fireEvent.change(input, { target: { files: [new File(['png'], 'new.png'), new File(['mp4'], 'new.mp4')] } });
  expect(await screen.findByText('2 of 2 imported')).toHaveClass('sr-only');
  expect(screen.queryByRole('list', { name: 'Import queue' })).not.toBeInTheDocument();
  expect(await screen.findByText('Imported image prompt')).toBeInTheDocument();
  expect(await screen.findByText('Imported video prompt')).toBeInTheDocument();
  expect(batchApi.assignImportedMedia).not.toHaveBeenCalled();
});

describe('stitch job', () => {
  it('keeps the count, Stitch and Cancel in a bar that stays at the top', async () => {
    rows = ['a', 'b'].map(id => ({ kind: 'video', data: { id, filename: `${id}.mp4`, prompt: `Clip ${id}`, createdAt: '2026-01-01' } }));
    open();
    await screen.findByText('Clip a');
    fireEvent.click(screen.getByRole('button', { name: 'Stitch' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Pick a.mp4' }));
    fireEvent.click(screen.getByRole('button', { name: 'Pick b.mp4' }));
    const bar = screen.getByText('2 selected').parentElement;
    expect(bar).toHaveClass('sticky', 'top-0');
    expect(within(bar).getByRole('button', { name: 'Stitch 2' })).toBeTruthy();
    // A filter used to find the next clip keeps the picks, as search does.
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'On this machine' })); });
    expect(within(bar).getByRole('button', { name: 'Stitch 2' })).toBeTruthy();
    fireEvent.click(within(bar).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText('2 selected')).toBeNull();
    expect(screen.getByRole('button', { name: 'Stitch', pressed: false })).toHaveFocus();
  });

  it('recovers a terminal result that arrived before enqueue acknowledgement and settles only once', async () => {
    rows = ['a', 'b'].map(id => ({ kind: 'video', data: { id, filename: `${id}.mp4`, prompt: `Clip ${id}`, createdAt: '2026-01-01' } }));
    let acknowledge;
    stitchVideos.mockImplementationOnce(() => new Promise(resolve => { acknowledge = resolve; }));
    jobsApi.getMediaJob.mockResolvedValueOnce({ status: 'completed' });
    open();
    await screen.findByText('Clip a');
    fireEvent.click(screen.getByRole('button', { name: 'Stitch' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Pick a.mp4' }));
    fireEvent.click(screen.getByRole('button', { name: 'Pick b.mp4' }));
    fireEvent.click(screen.getByRole('button', { name: 'Stitch 2' }));
    await emit('video-gen:completed', { generationId: 'fast-job' });
    expect(toast.success).not.toHaveBeenCalled();
    await act(async () => { acknowledge({ job: { jobId: 'fast-job', status: 'queued' } }); });
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    await emit('video-gen:completed', { generationId: 'fast-job' });
    expect(toast.success).toHaveBeenCalledTimes(1);

    stitchVideos.mockResolvedValueOnce({ job: { jobId: 'unknown-job', status: 'queued' } });
    jobsApi.getMediaJob.mockRejectedValueOnce(new Error('Status unavailable'));
    fireEvent.click(screen.getByRole('button', { name: 'Stitch' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Pick a.mp4' }));
    fireEvent.click(screen.getByRole('button', { name: 'Pick b.mp4' }));
    fireEvent.click(screen.getByRole('button', { name: 'Stitch 2' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Stitch status unknown — check media history'));
    await emit('video-gen:completed', { generationId: 'unknown-job' });
    expect(toast.success).toHaveBeenCalledTimes(2);
    await emit('video-gen:completed', { generationId: 'unknown-job' });
    expect(toast.success).toHaveBeenCalledTimes(2);
  });

  it('toasts success only when the job settles, and surfaces an enqueue failure', async () => {
    rows = ['a', 'b'].map(id => ({ kind: 'video', data: { id, filename: `${id}.mp4`, prompt: `Clip ${id}`, createdAt: '2026-01-01' } }));
    stitchVideos.mockResolvedValueOnce({ ok: true, job: { jobId: 'job-1', status: 'queued' } });
    jobsApi.getMediaJob.mockRejectedValueOnce(new Error('Status unavailable'));
    openTracked('/media/history');
    await screen.findByText('Clip a');
    fireEvent.click(screen.getByRole('button', { name: 'Stitch' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Pick a.mp4' }));
    fireEvent.click(screen.getByRole('button', { name: 'Pick b.mp4' }));
    fireEvent.click(screen.getByRole('button', { name: 'Stitch 2' }));
    await waitFor(() => expect(stitchVideos).toHaveBeenCalledWith(['a', 'b'], { silent: true }));
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(toast).toHaveBeenCalledWith('Stitch status unknown — check media history');
    expect(toast.success).not.toHaveBeenCalled();
    await emit('video-gen:completed', { generationId: 'unrelated-job' });
    expect(toast.success).not.toHaveBeenCalled();
    await emit('video-gen:failed');
    expect(toast.error).not.toHaveBeenCalled();
    jobsApi.getMediaJob.mockResolvedValueOnce({ status: 'completed' });
    await emit('connect');
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    await emit('video-gen:completed', { generationId: 'job-1' });
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
    render(toast.success.mock.calls[0][0]({ id: 'stitched' }));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Open' })); });
    expect(screen.getByTestId('location')).toHaveTextContent('/media/history?preview=video%3Ajob-1');

    stitchVideos.mockRejectedValueOnce(new Error('Queue full'));
    fireEvent.click(screen.getByRole('button', { name: 'Stitch' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Pick a.mp4' }));
    fireEvent.click(screen.getByRole('button', { name: 'Pick b.mp4' }));
    fireEvent.click(screen.getByRole('button', { name: 'Stitch 2' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Queue full'));
    expect(toast.success).toHaveBeenCalledTimes(1);
  });
});

describe('remote video delete', () => {
  beforeEach(() => {
    rows = [{ kind: 'video', data: { id: 'v1', filename: 'v1.mp4', prompt: 'Clip one', createdAt: '2026-01-01' } }];
    deleteApi.getInstances.mockResolvedValue({ peers: [{ id: 'rec-peer', name: 'Example Peer' }] });
  });

  it('keeps a row whose owner is offline, names the peer, and cancels the pending delete', async () => {
    deleteApi.deleteVideoHistoryItem.mockResolvedValue({ ok: true, status: 'pending', pendingDelete: { peerId: 'rec-peer', queuedAt: '2026-01-02T00:00:00.000Z' }, peerName: 'Example Peer' });
    deleteApi.cancelVideoPendingDelete.mockResolvedValue({ ok: true, cancelled: true });
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete v1.mp4' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel v1.mp4 pending on Example Peer' }));
    expect(screen.getByText('Clip one')).toBeInTheDocument();
    expect(toast).toHaveBeenCalledWith('Delete pending until Example Peer is reachable');
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Cancel v1\.mp4/ })).toBeNull());
    expect(deleteApi.cancelVideoPendingDelete).toHaveBeenCalledWith('v1', { silent: true });
    expect(screen.getByText('Clip one')).toBeInTheDocument();
  });

  it('keeps the pending-delete status and cancel on a Gallery tile', async () => {
    rows[0].data.pendingDelete = { peerId: 'rec-peer', queuedAt: '2026-01-02T00:00:00.000Z' };
    deleteApi.cancelVideoPendingDelete.mockResolvedValue({ ok: true, cancelled: true });
    localStorage.setItem('portos:mediaHistoryGalleryView', '1');
    try {
      open();
      expect((await screen.findByText('Delete pending on Example Peer')).closest('[role="status"]')).not.toBeNull();
      // The tile, not the (mocked) card, carries the notice.
      expect(screen.queryByRole('button', { name: 'Delete v1.mp4' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Cancel pending delete' }));
      await waitFor(() => expect(screen.queryByText(/^Delete pending on/)).toBeNull());
      expect(deleteApi.cancelVideoPendingDelete).toHaveBeenCalledWith('v1', { silent: true });
      expect(screen.getByRole('button', { name: 'Preview video: Clip one' })).toBeInTheDocument();
    } finally {
      localStorage.removeItem('portos:mediaHistoryGalleryView');
    }
  });

  it('drops a row a holder already deleted while its origin is still pending', async () => {
    deleteApi.deleteVideoHistoryItem.mockResolvedValue({
      ok: true, status: 'pending', pendingDelete: { peerId: 'rec-peer', queuedAt: '2026-01-02T00:00:00.000Z' },
      peerName: 'Example Peer', deletedOn: 'Example Holder', removedHere: true,
    });
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete v1.mp4' }));
    await waitFor(() => expect(screen.queryByText('Clip one')).toBeNull());
    expect(toast).toHaveBeenCalledWith('Deleted on Example Holder; still pending on Example Peer until it is reachable');
  });

  it('resolves a pending row\'s peer name from the registry when the page loads', async () => {
    rows[0].data.pendingDelete = { peerId: 'rec-peer', queuedAt: '2026-01-02T00:00:00.000Z' };
    open();
    expect(await screen.findByRole('button', { name: 'Cancel v1.mp4 pending on Example Peer' })).toBeInTheDocument();
    expect(deleteApi.getInstances).toHaveBeenCalledTimes(1);
  });

  it('removes an owner-unknown row with a notice that nothing was deleted', async () => {
    deleteApi.deleteVideoHistoryItem.mockResolvedValue({ ok: true, status: 'owner-unknown' });
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete v1.mp4' }));
    await waitFor(() => expect(screen.queryByText('Clip one')).toBeNull());
    expect(toast).toHaveBeenCalledWith('Owner unknown: hidden on this machine only, nothing was deleted');
  });

  it('keeps a row the owner deleted when the copy here was not removed, and says so', async () => {
    deleteApi.deleteVideoHistoryItem.mockResolvedValue({ ok: true, status: 'deleted-remote', hiddenHere: false, peerName: 'Example Peer' });
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete v1.mp4' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Deleted on Example Peer; the copy on this machine remains'));
    expect(screen.getByText('Clip one')).toBeInTheDocument();
  });

  it('drops a row the owner deleted whose copy here was hidden', async () => {
    deleteApi.deleteVideoHistoryItem.mockResolvedValue({ ok: true, status: 'deleted-remote', hiddenHere: true, peerName: 'Example Peer' });
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete v1.mp4' }));
    await waitFor(() => expect(screen.queryByText('Clip one')).toBeNull());
    expect(toast).toHaveBeenCalledWith('Deleted on Example Peer; the copy on this machine was only hidden');
  });

  it('surfaces an owner refusal and keeps the row', async () => {
    deleteApi.deleteVideoHistoryItem.mockRejectedValue(new Error('Example Peer refused the delete'));
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete v1.mp4' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Example Peer refused the delete'));
    expect(screen.getByText('Clip one')).toBeInTheDocument();
  });
});

describe('remote image delete', () => {
  beforeEach(() => {
    rows = [
      { kind: 'image', data: { filename: 'theirs.png', prompt: 'Their fox', createdAt: '2026-01-02' } },
      { kind: 'image', data: { filename: 'other.png', prompt: 'Other cat', createdAt: '2026-01-01' } },
    ];
    deleteApi.getInstances.mockResolvedValue({ peers: [{ id: 'rec-peer', name: 'Example Peer' }] });
  });

  it("keeps a peer's image while its delete is pending and cancels it through the image API", async () => {
    deleteImage.mockResolvedValue({ ok: true, status: 'pending', pendingDelete: { peerId: 'rec-peer', queuedAt: '2026-01-03T00:00:00.000Z' }, peerName: 'Example Peer' });
    deleteApi.cancelImagePendingDelete.mockResolvedValue({ ok: true, cancelled: true });
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete theirs.png' }));
    const cancel = await screen.findByRole('button', { name: 'Cancel theirs.png pending on Example Peer' });
    expect(toast).toHaveBeenCalledWith('Delete pending until Example Peer is reachable');
    expect(screen.getByText('Their fox')).toBeInTheDocument();
    // Only the image asked about is pending.
    expect(screen.queryByRole('button', { name: /^Cancel other\.png/ })).toBeNull();
    fireEvent.click(cancel);
    await waitFor(() => expect(screen.queryByRole('button', { name: /^Cancel theirs\.png/ })).toBeNull());
    expect(deleteApi.cancelImagePendingDelete).toHaveBeenCalledWith('theirs.png', { silent: true });
    expect(deleteApi.cancelVideoPendingDelete).not.toHaveBeenCalled();
  });

  it('removes an owner-unknown image with a notice that nothing was deleted', async () => {
    deleteImage.mockResolvedValue({ ok: true, status: 'owner-unknown' });
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Delete theirs.png' }));
    await waitFor(() => expect(screen.queryByText('Their fox')).toBeNull());
    expect(toast).toHaveBeenCalledWith('Owner unknown: hidden on this machine only, nothing was deleted');
    expect(screen.getByText('Other cat')).toBeInTheDocument();
  });
});

describe('Library Grid and Cards views', () => {
  const GALLERY_VIEW_URL = '/media/history?view=gallery';

  it('opens in a full-bleed tile grid on /media/history?view=gallery without Cards-only tools, and tiles open the preview', async () => {
    rows = rows.slice(0, 2);
    open(GALLERY_VIEW_URL);
    const tile = await screen.findByRole('button', { name: 'Preview image: Picture 0' });
    expect(screen.getByTestId('grid')).toHaveAttribute('data-estimate-extra', '0');
    for (const name of ['Stitch', 'Verify Images', 'Hosting']) expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.queryByText(/import/i)).toBeNull();
    expect(screen.getByRole('button', { name: 'Grid', pressed: true })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cards', pressed: false })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'On this machine' })).toBeInTheDocument();
    fireEvent.click(tile);
    expect(await screen.findByRole('dialog')).toHaveTextContent('Picture 0');
  });

  it('defaults to Cards view on /media/history with Cards tools', async () => {
    rows = rows.slice(0, 2);
    open();
    await screen.findByRole('button', { name: 'Picture 0' });
    expect(screen.getByRole('button', { name: 'Cards', pressed: true })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Grid', pressed: false })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /^(Image|Video)$/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Stitch' })).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Grid density' })).toBeNull();
  });

  it('opens Cards from an old ?view=timeline link, over the stored Grid', async () => {
    localStorage.setItem('portos:mediaHistoryGalleryView', '1');
    open('/media/history?view=timeline');
    expect(await screen.findByRole('button', { name: 'Cards', pressed: true })).toBeInTheDocument();
  });

  it('restores the stored Grid view preference on /media/history and hides Cards-only tools', async () => {
    rows = rows.slice(0, 2);
    localStorage.setItem('portos:mediaHistoryGalleryView', '1');
    open();
    await screen.findByRole('button', { name: 'Preview image: Picture 0' });
    expect(screen.getByRole('button', { name: 'Grid', pressed: true })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Grid density' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Stitch' })).toBeNull();
  });

  it('persists toggling between Cards and Grid in localStorage', async () => {
    rows = rows.slice(0, 2);
    open();
    await screen.findByRole('button', { name: 'Picture 0' });
    fireEvent.click(screen.getByRole('button', { name: 'Grid', pressed: false }));
    await screen.findByRole('button', { name: 'Preview image: Picture 0' });
    expect(localStorage.getItem('portos:mediaHistoryGalleryView')).toBe('1');
    fireEvent.click(screen.getByRole('button', { name: 'Cards', pressed: false }));
    await screen.findByRole('button', { name: 'Picture 0' });
    expect(localStorage.getItem('portos:mediaHistoryGalleryView')).toBe('0');
  });

  it('queues a peer delete from the Grid-view preview, shows it on the tile and cancels it', async () => {
    rows = [{ kind: 'image', data: { filename: 'a.png', prompt: 'Picture A', createdAt: '2026-01-01' } }];
    deleteApi.getInstances.mockResolvedValue({ peers: [{ id: 'rec-peer', name: 'Example Peer' }] });
    deleteImage.mockResolvedValue({ ok: true, status: 'pending', pendingDelete: { peerId: 'rec-peer', queuedAt: '2026-01-03T00:00:00.000Z' }, peerName: 'Example Peer' });
    deleteApi.cancelImagePendingDelete.mockResolvedValue({ ok: true, cancelled: true });
    open(GALLERY_VIEW_URL);
    fireEvent.click(await screen.findByRole('button', { name: 'Preview image: Picture A' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Delete from preview' }));
    expect((await screen.findByText('Delete pending on Example Peer')).closest('[role="status"]')).not.toBeNull();
    expect(deleteImage).toHaveBeenCalledWith('a.png', { silent: true, force: false });
    expect(toast).toHaveBeenCalledWith('Delete pending until Example Peer is reachable');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel pending delete' }));
    await waitFor(() => expect(screen.queryByText(/^Delete pending on/)).toBeNull());
    expect(deleteApi.cancelImagePendingDelete).toHaveBeenCalledWith('a.png', { silent: true });
  });

  it('rereads the collection filter when a collection changes elsewhere', async () => {
    rows = rows.slice(0, 2);
    open();
    await screen.findByRole('option', { name: 'Test Collection' });
    primaryApi.listMediaCollectionSummaries.mockResolvedValue([{ id: 'col-1', name: 'Test Collection' }, { id: 'col-2', name: 'Added Elsewhere' }]);
    await emit('media-collection:changed', { id: 'col-2' });
    expect(await screen.findByRole('option', { name: 'Added Elsewhere' })).toBeInTheDocument();
  });

  it('offers density and the collection filter in Grid view, and persists density', async () => {
    rows = rows.slice(0, 2);
    open();
    await screen.findByRole('button', { name: 'Picture 0' });
    fireEvent.click(screen.getByRole('button', { name: 'Grid', pressed: false }));
    fireEvent.click(await screen.findByRole('button', { name: 'S' }));
    expect(screen.getByRole('button', { name: 'S' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('grid')).toHaveAttribute('data-gap', '6');
    expect(localStorage.getItem('portos:mediaGalleryDensity')).toBe('compact');

    fireEvent.change(await screen.findByRole('combobox', { name: 'Filter by collection' }), { target: { value: 'col-1' } });
    await waitFor(() => expect(fetchPage).toHaveBeenCalledWith(expect.objectContaining({ collectionId: 'col-1' }), expect.any(Object)));
  });

  it('uploads images to the gallery from the Grid view toolbar', async () => {
    rows = rows.slice(0, 1);
    uploadGalleryImage.mockResolvedValue({ filename: 'uploaded-char.png', path: '/data/images/uploaded-char.png' });
    const { container } = open(GALLERY_VIEW_URL);
    await screen.findByRole('button', { name: 'Preview image: Picture 0' });
    const input = container.querySelector('input[type="file"]');
    const file = new File(['png'], 'hero.png', { type: 'image/png' });
    fireEvent.change(input, { target: { files: [file] } });
    await waitFor(() => expect(uploadGalleryImage).toHaveBeenCalledWith(file, { silent: true, keepAnimation: true }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Uploaded image to gallery'));
  });
});

describe('compare two generations', () => {
  const pick = name => fireEvent.click(screen.getByRole('button', { name: `Pick ${name}` }));

  it('offers Compare only for exactly two items of one kind', async () => {
    rows = [
      { kind: 'image', data: { filename: 'a.png', prompt: 'Picture a', createdAt: '2026-01-01' } },
      { kind: 'image', data: { filename: 'b.png', prompt: 'Picture b', createdAt: '2026-01-01' } },
      { kind: 'image', data: { filename: 'c.png', prompt: 'Picture c', createdAt: '2026-01-01' } },
      { kind: 'video', data: { id: 'v1', filename: 'v1.mp4', prompt: 'Clip v1', createdAt: '2026-01-01' } },
    ];
    open();
    await screen.findByText('Picture a');
    fireEvent.click(screen.getByRole('button', { name: 'Select to compare' }));
    pick('a.png');
    expect(screen.queryByRole('button', { name: 'Compare' })).toBeNull();
    pick('b.png');
    expect(screen.getByRole('button', { name: 'Compare' })).toBeTruthy();
    pick('c.png');
    expect(screen.queryByRole('button', { name: 'Compare' })).toBeNull();
    pick('c.png');
    pick('b.png');
    pick('v1.mp4');
    expect(screen.queryByRole('button', { name: 'Compare' })).toBeNull();
  });

  it('keeps a pick that the search has filtered off screen, so the second pick still pairs with it', async () => {
    rows = [
      { kind: 'image', data: { filename: 'a.png', prompt: 'Picture a', createdAt: '2026-01-01' } },
      { kind: 'image', data: { filename: 'b.png', prompt: 'Picture b', createdAt: '2026-01-01' } },
    ];
    open();
    await screen.findByText('Picture a');
    fireEvent.click(screen.getByRole('button', { name: 'Select to compare' }));
    pick('a.png');
    fireEvent.change(screen.getByLabelText('Search media history'), { target: { value: 'Picture b' } });
    await waitFor(() => expect(fetchPage).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'Picture b' }), { silent: true }));
    expect(await screen.findByText('Picture b')).toBeInTheDocument();
    expect(screen.queryByText('Picture a')).toBeNull();
    expect(screen.getByRole('button', { name: 'Cancel Compare (1)' })).toBeTruthy();
    pick('b.png');
    expect(screen.getByRole('button', { name: 'Cancel Compare (2)' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    expect(await screen.findByRole('region', { name: 'Item A' })).toBeTruthy();
  });

  it('drops a picked item when it is deleted, and keeps it when the delete fails', async () => {
    rows = [
      { kind: 'image', data: { filename: 'a.png', prompt: 'Picture a', createdAt: '2026-01-01' } },
      { kind: 'image', data: { filename: 'b.png', prompt: 'Picture b', createdAt: '2026-01-01' } },
      { kind: 'image', data: { filename: 'c.png', prompt: 'Picture c', createdAt: '2026-01-01' } },
    ];
    open();
    // Card actions are hidden while comparing, so the item is deleted from its preview opened before picking.
    const first = await screen.findByRole('button', { name: 'Picture a' });
    await act(async () => {});
    fireEvent.click(first);
    fireEvent.click(screen.getByRole('button', { name: 'Select to compare' }));
    pick('a.png');
    pick('b.png');
    deleteImage.mockRejectedValueOnce(new Error('Delete refused'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete from preview' })); });
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Delete refused'));
    expect(screen.getByRole('button', { name: 'Cancel Compare (2)' })).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete from preview' })); });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel Compare (1)' })).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Compare' })).toBeNull();
    pick('c.png');
    expect(screen.getByRole('button', { name: 'Compare' })).toBeTruthy();
  });

  it('compares two images with only the differing settings, then shows all', async () => {
    rows = [
      { kind: 'image', data: { filename: 'a.png', prompt: 'a red fox', seed: 1, steps: 20, modelId: 'flux', createdAt: '2026-01-01' } },
      { kind: 'image', data: { filename: 'b.png', prompt: 'a blue fox', seed: 2, steps: 20, modelId: 'flux', createdAt: '2026-01-01' } },
    ];
    open();
    await screen.findByText('a red fox');
    fireEvent.click(screen.getByRole('button', { name: 'Select to compare' }));
    pick('a.png');
    pick('b.png');
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    const diff = await screen.findByRole('region', { name: 'Settings diff' });
    expect(diff.textContent).toContain('Seed');
    expect(diff.textContent).not.toContain('Steps');
    fireEvent.click(screen.getByRole('button', { name: 'Show all' }));
    expect(diff.textContent).toContain('Steps');
    expect(diff.textContent).toContain('Model');
    fireEvent.click(within(screen.getByRole('region', { name: 'Item A' })).getByRole('button', { name: 'Favorite' }));
    await waitFor(() => expect(saveAnnotation).toHaveBeenCalledWith('image:a.png', { starred: true }));

    // Opening one of them keeps the pair, so the comparison is one click away again.
    fireEvent.click(within(screen.getByRole('region', { name: 'Item A' })).getByRole('button', { name: 'Open' }));
    expect(screen.queryByRole('region', { name: 'Item A' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    expect(await screen.findByRole('region', { name: 'Item B' })).toBeTruthy();
  });
});

describe('select many (#26670)', () => {
  const pick = name => fireEvent.click(screen.getByRole('button', { name: `Pick ${name}` }));
  const search = async (q, found) => {
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: q } });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Pick 0.png' })).toBeNull());
    await screen.findByRole('button', { name: `Pick ${found}` });
  };
  const start = async (url) => {
    const view = openTracked(url);
    await screen.findByRole('button', { name: 'Picture 0' });
    fireEvent.click(screen.getByRole('button', { name: 'Select' }));
    return view;
  };
  const addTo = async (name) => {
    fireEvent.click(screen.getByRole('button', { name: 'Add to…' }));
    await act(async () => fireEvent.click(await screen.findByRole('button', { name: new RegExp(name) })));
  };

  it('adds what was picked over two searches to a collection in one step', async () => {
    bulkApi.bulkUpdateMediaCollectionItems.mockResolvedValue({ collection: { id: 'col-1' }, added: 5 });
    await start('/media/history');
    expect(screen.queryByRole('button', { name: /Move|Remove/ })).toBeNull();
    pick('0.png'); pick('1.png'); pick('2.png');
    await search('Picture 4', '44.png');
    pick('44.png'); pick('45.png');
    expect(screen.getByText('5').parentElement).toHaveTextContent('5 selected');
    await addTo('Test Collection');
    expect(bulkApi.bulkUpdateMediaCollectionItems).toHaveBeenCalledExactlyOnceWith('col-1', {
      add: ['0.png', '1.png', '2.png', '44.png', '45.png'].map(ref => ({ kind: 'image', ref })),
    }, { silent: true });
    expect(toast.success).toHaveBeenCalledWith('Added 5 to "Test Collection"');
    expect(screen.getByRole('button', { name: 'Select' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('selects the range up to a Shift-click, and to a Shift-press on the keyboard', async () => {
    const user = userEvent.setup();
    openTracked('/media/history?view=gallery');
    await screen.findByRole('button', { name: 'Preview image: Picture 0' });
    await user.click(screen.getByRole('button', { name: 'Select' }));
    const tile = (n) => screen.getByRole('button', { name: `Select image: Picture ${n}` });
    await user.click(tile(0));
    await user.keyboard('{Shift>}');
    await user.click(tile(7));
    await user.keyboard('{/Shift}');
    expect(screen.getByRole('button', { name: 'Cancel Select (8)' })).toBeInTheDocument();
    act(() => tile(9).focus());
    await user.keyboard('{Shift>}{Enter}{/Shift}');
    expect(screen.getByRole('button', { name: 'Cancel Select (10)' })).toBeInTheDocument();
  });

  it('adds the loaded items to a selection from another search', async () => {
    await start('/media/history');
    pick('0.png');
    await search('Picture 44', '44.png');
    fireEvent.click(screen.getByRole('button', { name: 'Select all' }));
    expect(screen.getByRole('button', { name: 'Cancel Select (2)' })).toBeInTheDocument();
  });

  it('keeps what failed selected for another try', async () => {
    bulkApi.bulkUpdateMediaCollectionItems.mockRejectedValueOnce(new Error('disk full')).mockResolvedValueOnce({ collection: { id: 'col-1' }, added: 1 });
    await start('/media/history');
    pick('0.png');
    await addTo('Test Collection');
    expect(toast.error).toHaveBeenCalledWith('Added 0 to "Test Collection"; 1 failed: disk full');
    expect(screen.getByRole('button', { name: 'Cancel Select (1)' })).toBeInTheDocument();
    await addTo('Test Collection');
    expect(toast.success).toHaveBeenCalledWith('Added 1 to "Test Collection"');
  });

  it('takes filed items out of the Unsorted list', async () => {
    bulkApi.bulkUpdateMediaCollectionItems.mockImplementation(async () => {
      rows = rows.filter(row => row.data.filename !== '0.png');
      return { collection: { id: 'col-1' }, added: 1 };
    });
    await start('/media/history?collection=unsorted');
    const filter = screen.getByRole('combobox', { name: 'Filter by collection' });
    expect(filter).toHaveDisplayValue('Unsorted');
    expect([...filter.options].map(option => option.text)).toEqual(['All media', 'Unsorted', 'Test Collection']);
    pick('0.png');
    await addTo('Test Collection');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Picture 0' })).toBeNull());
    // An item filed from its own menu, or on another machine, reaches the page as an event for the other collection.
    rows = rows.filter(row => row.data.filename !== '1.png');
    await emit('media-collection:changed', { id: 'col-1' });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Picture 1' })).toBeNull());
  });

  it('unstars the selection, and reads the Favorites list again only when that is saved', async () => {
    let saved;
    bulkApi.updateAnnotationsBulk.mockReturnValue(new Promise(resolve => { saved = resolve; }));
    await start('/media/history?fav=1');
    pick('0.png'); pick('1.png');
    const reads = fetchPage.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Unstar' }));
    expect(bulkApi.updateAnnotationsBulk).toHaveBeenCalledWith(['image:0.png', 'image:1.png'], { starred: false }, { silent: true });
    expect(fetchPage).toHaveBeenCalledTimes(reads);
    rows = rows.slice(2);
    await act(async () => saved({ updatedCount: 2, failedCount: 0 }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Picture 0' })).toBeNull());
    expect(toast.success).toHaveBeenCalledWith('Unfavorited 2 items');
    expect(bulkApi.useMediaAnnotations).toHaveBeenCalledWith({ kinds: ['image', 'video'] });
  });

  it('refreshes the Favorites list when filterRevision increments without rescanning annotations', async () => {
    const view = open('/media/history?fav=1');
    await screen.findByRole('button', { name: 'Picture 0' });
    const readsBefore = fetchPage.mock.calls.length;
    bulkApi.filterRevision = 1;
    view.rerender(<MemoryRouter initialEntries={['/media/history?fav=1']}><MediaHistory /></MemoryRouter>);
    await waitFor(() => expect(fetchPage.mock.calls.length).toBeGreaterThan(readsBefore));
  });

  it('shares the files of the selection', async () => {
    rows.unshift({ kind: 'video', data: { id: 'v1', filename: 'v1.mp4', prompt: 'Clip', createdAt: '2026-01-01' } });
    bulkApi.exportToShareBucket.mockResolvedValue({ exports: [] });
    await start('/media/history');
    pick('v1.mp4'); pick('0.png');
    fireEvent.click(screen.getByRole('button', { name: 'Share…' }));
    fireEvent.click(await screen.findByRole('button', { name: /Friends/ }));
    await waitFor(() => expect(bulkApi.exportToShareBucket).toHaveBeenCalledWith('b1', {
      kind: 'media', items: [{ kind: 'video', ref: 'v1.mp4' }, { kind: 'image', ref: '0.png' }],
    }, { silent: true }));
  });

  it('replaces the other modes, is replaced by them, and stays through a change of view', async () => {
    await start('/media/history');
    pick('0.png');
    fireEvent.click(screen.getByRole('button', { name: 'Grid' }));
    expect(screen.getByRole('button', { name: 'Cancel Select (1)' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Select image: Picture 1' }));
    expect(screen.getByRole('button', { name: 'Select image: Picture 1' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Cards' }));
    for (const [enter, leave] of [['Stitch', /^Cancel \(0/], ['Select to compare', /^Cancel Compare/], ['Verify Images', /^Cancel Verify/]]) {
      fireEvent.click(screen.getByRole('button', { name: enter }));
      expect(screen.queryByRole('button', { name: 'Exit select mode' })).toBeNull();
      expect(screen.getByRole('button', { name: leave })).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Select' }));
      expect(screen.queryByRole('button', { name: leave })).toBeNull();
      expect(screen.getByRole('button', { name: 'Cancel Select (0)' })).toBeInTheDocument();
    }
  });
});
