import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useMemo, useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from '../../lib/router/index.js';
import MediaPreview from './MediaPreview';
import usePreviewRoute from '../../hooks/usePreviewRoute';
import { trimVideo, updateVideoPrompt, updateVideoPoster, listImageVariants, listMediaGalleryPage } from '../../services/apiImageVideo';

vi.mock('../../services/apiImageVideo', () => ({
  updateImagePrompt: vi.fn(),
  updateVideoPrompt: vi.fn(),
  updateVideoPoster: vi.fn(),
  trimVideo: vi.fn(),
  listImageVariants: vi.fn(),
  listMediaGalleryPage: vi.fn(),
}));

// Keep this test focused on the wrapper's save/state contract. The lightbox has
// its own interaction coverage; this stub exposes the item it receives and
// invokes the same callback the real Save prompt button uses.
vi.mock('./MediaLightbox', () => ({
  default: ({ item, annotation, onAnnotationChange, onPromptChange, onPromptAnalysis, onPosterChange, onTrimClip, onDelete, variantGroup, onSelectVariant, hasPrevious, onPrevious, hasNext, onNext, nextLoading, nextFailed, onClose }) => item ? (
    <div data-testid="lightbox">
      {hasPrevious && <button type="button" onClick={onPrevious}>Previous</button>}
      {hasNext && <button type="button" onClick={onNext}>Next</button>}
      <button type="button" onClick={onClose}>Close</button>
      {nextLoading && <span>Loading next</span>}
      {nextFailed && <span>Next failed</span>}
      {onDelete && <button type="button" onClick={() => onDelete(item)}>Delete</button>}
      {onTrimClip && <button type="button" onClick={() => onTrimClip(item, { startSec: 1.25 })}>Start clip here</button>}
      <button type="button" onClick={() => onPromptAnalysis({ videoPrompt: 'analysed prompt', assetPromptSaved: { kind: 'video', id: item.id, filename: item.filename, prompt: 'analysed prompt' } })}>Analyze prompt</button>
      <span data-testid="lightbox-poster">{item.previewUrl}</span>
      <button onClick={() => onPosterChange(item, 12.4)}>Save poster</button>
      <span data-testid="lightbox-prompt">{item.prompt}</span>
      <span data-testid="lightbox-filename">{item.filename}</span>
      <span data-testid="lightbox-rating">{annotation?.rating ?? 'unrated'}</span>
      {onAnnotationChange && <button type="button" onClick={() => onAnnotationChange({ rating: 'good' })}>Good</button>}
      <button type="button" onClick={() => onPromptChange(item, 'a saved prompt')}>
        Save prompt
      </button>
      {variantGroup && (
        <ul data-testid="variant-group">
          {variantGroup.group.map((entry) => (
            <li key={entry.item.filename}>
              <button type="button" onClick={() => onSelectVariant(entry.item)}>{entry.label}</button>
            </li>
          ))}
        </ul>
      )}
    </div>
  ) : null,
}));

const VIDEO = {
  kind: 'video',
  key: 'video:video-1',
  id: 'video-1',
  filename: 'video-1.mp4',
  prompt: '(no prompt)',
  raw: { id: 'video-1', filename: 'video-1.mp4' },
};

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="location">{location.search}</output>;
}

function PromptSaveHarness({ syncCard = true }) {
  const [items, setItems] = useState([VIDEO]);
  const [preview, setPreview] = usePreviewRoute(items);
  const handlePromptSaved = (item, prompt) => {
    setItems((current) => current.map((candidate) => candidate.key === item.key
      ? { ...candidate, prompt }
      : candidate));
  };
  return (
    <>
      <button type="button" onClick={() => setPreview(items[0])}>Open video</button>
      <p data-testid="card-prompt">{items[0].prompt}</p>
      <MediaPreview
        preview={preview}
        setPreview={setPreview}
        items={items}
        onPromptSaved={syncCard ? handlePromptSaved : undefined}
      />
      <LocationProbe />
    </>
  );
}

describe('MediaPreview prompt saving', () => {
  beforeEach(() => {
    updateVideoPrompt.mockReset();
    updateVideoPrompt.mockResolvedValue({ id: VIDEO.id, prompt: 'a saved prompt' });
  });

  it('updates the card and modal immediately without treating the URL setter as React state', async () => {
    render(
      <MemoryRouter>
        <PromptSaveHarness />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Open video' }));
    expect(screen.getByTestId('lightbox-prompt')).toHaveTextContent('(no prompt)');

    fireEvent.click(screen.getByRole('button', { name: 'Save prompt' }));

    await waitFor(() => {
      expect(updateVideoPrompt).toHaveBeenCalledWith('video-1', 'a saved prompt', { silent: true });
      expect(screen.getByTestId('card-prompt')).toHaveTextContent('a saved prompt');
      expect(screen.getByTestId('lightbox-prompt')).toHaveTextContent('a saved prompt');
    });
    expect(screen.getByTestId('location')).toHaveTextContent('preview=video%3Avideo-1');
  });

  it('repaints the exact asset from the server save without a second write', async () => {
    render(
      <MemoryRouter>
        <PromptSaveHarness />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Open video' }));
    fireEvent.click(screen.getByRole('button', { name: 'Analyze prompt' }));

    await waitFor(() => {
      expect(updateVideoPrompt).not.toHaveBeenCalled();
      expect(screen.getByTestId('card-prompt')).toHaveTextContent('analysed prompt');
      expect(screen.getByTestId('lightbox-prompt')).toHaveTextContent('analysed prompt');
    });
  });

  it('keeps the saved prompt visible when the host has no card-state callback', async () => {
    render(
      <MemoryRouter>
        <PromptSaveHarness syncCard={false} />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Open video' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save prompt' }));

    await waitFor(() => {
      expect(screen.getByTestId('lightbox-prompt')).toHaveTextContent('a saved prompt');
    });
    expect(screen.getByTestId('lightbox')).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent('preview=video%3Avideo-1');
  });
});

describe('MediaPreview variant group — list-scan fallback', () => {
  // Pinned with the lookup failing, because that is when the scan is the only
  // source: a successful fetch supersedes it.
  beforeEach(() => {
    listImageVariants.mockReset();
    listImageVariants.mockRejectedValue(new Error('offline'));
    listMediaGalleryPage.mockReset();
    listMediaGalleryPage.mockResolvedValue({ items: [] });
  });

  // A host that hydrates only the OPEN item (`useHydratedPreviewRoute`) hands
  // us a `preview` carrying `cleanedFrom` while the row it came from — still in
  // `items` — does not. The variant scan reads `cleanedFrom` off the list, so
  // the preview has to stand in for its own row or the toggle never appears on
  // exactly the pages that hydrate lazily.
  const ORIGINAL = { kind: 'image', key: 'image:shot.png', filename: 'shot.png', prompt: 'a shot' };
  const CLEANED_ROW = { kind: 'image', key: 'image:shot_clean.png', filename: 'shot_clean.png', prompt: 'a shot' };
  const CLEANED_HYDRATED = { ...CLEANED_ROW, cleanedFrom: 'shot.png', cleanLevel: 'light' };

  const renderWith = (preview) => render(
    <MemoryRouter>
      <MediaPreview preview={preview} setPreview={() => {}} items={[ORIGINAL, CLEANED_ROW]} />
    </MemoryRouter>,
  );

  it('pairs a lazily hydrated cleaned image with its original', async () => {
    renderWith(CLEANED_HYDRATED);
    await waitFor(() => expect(screen.getByTestId('variant-group').textContent).toBe('OriginalCleaned (light)'));
  });

  it('renders no toggle when nothing in the set is a cleaned copy', async () => {
    renderWith(ORIGINAL);
    await waitFor(() => expect(listImageVariants).toHaveBeenCalled());
    expect(screen.queryByTestId('variant-group')).toBeNull();
  });
});

// The original-vs-cleaned toggle. Neither source of lineage is complete on its
// own: a host list can miss a copy it never held (a deck card, a scene ref, or
// a gallery page whose 60-row window no longer reaches the other variant),
// while the fetched set misses one the user just made in this session.
const FOX = { filename: 'fox.png', prompt: 'a fox' };
const FOX_CLEANED = { filename: 'fox_clean-resize-squeeze.png', prompt: 'a fox', cleanedFrom: 'fox.png', cleanLevel: 'resize-squeeze' };
const asItem = (row) => ({ ...row, kind: 'image', key: `image:${row.filename}`, previewUrl: `/data/images/${row.filename}` });

// The host lists only what it holds, exactly as a deck card or scene does.
function VariantHarness({ hostRows = [FOX], open = FOX }) {
  const items = useMemo(() => hostRows.map(asItem), [hostRows]);
  const [preview, setPreview] = usePreviewRoute(items);
  return (
    <>
      <button type="button" onClick={() => setPreview(asItem(open))}>Open image</button>
      <MediaPreview preview={preview} setPreview={setPreview} items={items} />
    </>
  );
}

describe('MediaPreview variant toggle', () => {
  beforeEach(() => {
    listImageVariants.mockReset();
    listImageVariants.mockResolvedValue({ items: [FOX, FOX_CLEANED] });
    listMediaGalleryPage.mockReset();
    listMediaGalleryPage.mockResolvedValue({ items: [] });
  });

  it.each([
    ['the original', FOX, 'Cleaned (resize-squeeze)', FOX_CLEANED.filename],
    ['a cleaned copy', FOX_CLEANED, 'Original', FOX.filename],
  ])('offers the other variant when %s is opened from a host that lists neither', async (_label, open, otherLabel, otherFilename) => {
    render(<MemoryRouter><VariantHarness hostRows={[open]} open={open} /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Open image' }));

    await waitFor(() => expect(screen.getByRole('button', { name: otherLabel })).toBeInTheDocument());
    // No AbortSignal: the read is de-duped with `useHydratedPreviewRoute`
    // (mediaDetail.js's `fetchImageVariantGroup`, #8341), and aborting one
    // caller's copy would also cancel the other's share of it.
    expect(listImageVariants).toHaveBeenCalledWith(open.filename);

    // Selecting the other variant must OPEN it — the host cannot resolve that
    // filename from its own list, so usePreviewRoute's seeding carries it.
    fireEvent.click(screen.getByRole('button', { name: otherLabel }));
    await waitFor(() => expect(screen.getByTestId('lightbox-filename')).toHaveTextContent(otherFilename));
  });

  // The group is closed under the toggle, so the second click must not refetch
  // an identical set — which would also blank the toggle for the round trip.
  it('reuses the fetched group across toggle clicks', async () => {
    render(<MemoryRouter><VariantHarness /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Open image' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cleaned (resize-squeeze)' })).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Cleaned (resize-squeeze)' }));
    await waitFor(() => expect(screen.getByTestId('lightbox-filename')).toHaveTextContent(FOX_CLEANED.filename));
    expect(screen.getByRole('button', { name: 'Original' })).toBeInTheDocument();
    expect(listImageVariants).toHaveBeenCalledTimes(1);
  });

  // A Clean splices the new copy into the host list; the set fetched when the
  // image opened predates it. Merging is what keeps the toggle from vanishing.
  it('still offers a variant the host holds but the fetched set predates', async () => {
    listImageVariants.mockResolvedValue({ items: [FOX] });
    render(<MemoryRouter><VariantHarness hostRows={[FOX, FOX_CLEANED]} /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Open image' }));

    await waitFor(() => expect(listImageVariants).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: 'Cleaned (resize-squeeze)' })).toBeInTheDocument();
  });

  it('renders no toggle when neither source knows of another variant', async () => {
    listImageVariants.mockResolvedValue({ items: [FOX] });
    render(<MemoryRouter><VariantHarness /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Open image' }));

    await waitFor(() => expect(listImageVariants).toHaveBeenCalled());
    expect(screen.queryByRole('button', { name: 'Original' })).not.toBeInTheDocument();
  });

  it('falls back to the host list when the lookup fails', async () => {
    listImageVariants.mockRejectedValue(new Error('offline'));
    render(<MemoryRouter><VariantHarness hostRows={[FOX, FOX_CLEANED]} /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Open image' }));

    await waitFor(() => expect(listImageVariants).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: 'Cleaned (resize-squeeze)' })).toBeInTheDocument();
  });

  // Picking a variant writes its key to the URL, and prev/next nav plus the
  // annotation lookup both match on the HOST's key — a key taken from the
  // fetched record would silently disable both on a host that keys its own way.
  it('keeps the host key for a file the host lists, while taking the fetched lineage', async () => {
    const nounKeyed = { ...asItem(FOX), key: 'noun:fox.png' };
    function NounHarness() {
      const items = useMemo(() => [nounKeyed], []);
      const [preview, setPreview] = usePreviewRoute(items);
      return (
        <>
          <button type="button" onClick={() => setPreview(nounKeyed)}>Open image</button>
          <MediaPreview preview={preview} setPreview={setPreview} items={items} />
          <LocationProbe />
        </>
      );
    }
    render(<MemoryRouter><NounHarness /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Open image' }));
    // The fetched lineage is what surfaces the toggle at all here.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cleaned (resize-squeeze)' })).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Original' }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('preview=noun%3Afox.png'));
  });

  it('fetches nothing for a video preview', async () => {
    render(<MemoryRouter><PromptSaveHarness /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Open video' }));

    await waitFor(() => expect(screen.getByTestId('lightbox')).toBeInTheDocument());
    expect(listImageVariants).not.toHaveBeenCalled();
  });
});

it('applies a saved poster immediately and reports the updated history fields to the host', async () => {
  updateVideoPoster.mockResolvedValue({ id: VIDEO.id, thumbnail: 'new-poster.jpg', posterSec: 12.4 });
  const saved = vi.fn();
  render(<MediaPreview preview={VIDEO} setPreview={() => {}} items={[VIDEO]} onPosterSaved={saved} />);
  fireEvent.click(screen.getByRole('button', { name: 'Save poster' }));
  await waitFor(() => expect(screen.getByTestId('lightbox-poster')).toHaveTextContent('/data/video-thumbnails/new-poster.jpg'));
  expect(saved).toHaveBeenCalledWith(VIDEO, { id: VIDEO.id, thumbnail: 'new-poster.jpg', posterSec: 12.4 });
});

// Uniquely catches a trim that never reaches the host's gallery, or a control
// offered by a host that has nowhere to show the new clip.
it('hands the trimmed clip to the host, and offers no trim to a host that cannot list it', async () => {
  const trimmed = { id: 'video-2', filename: 'video-2.mp4', trimmedFrom: VIDEO.id };
  trimVideo.mockResolvedValue({ ok: true, video: trimmed });
  const onTrimmed = vi.fn();
  const { rerender } = render(<MediaPreview preview={VIDEO} setPreview={() => {}} items={[VIDEO]} onTrimmed={onTrimmed} />);
  fireEvent.click(screen.getByRole('button', { name: 'Start clip here' }));
  await waitFor(() => expect(onTrimmed).toHaveBeenCalledWith(trimmed, VIDEO));
  expect(trimVideo).toHaveBeenCalledWith(VIDEO.id, { startSec: 1.25 }, { silent: true });

  rerender(<MediaPreview preview={VIDEO} setPreview={() => {}} items={[VIDEO]} />);
  expect(screen.queryByRole('button', { name: 'Start clip here' })).toBeNull();
});

it('rates a /data/image-refs sheet under its image-ref: key, whatever key the page gave it', () => {
  const sheet = {
    kind: 'image',
    key: 'catalog-image:image-refs:sheet-1.png',
    previewUrl: '/data/image-refs/sheet-1.png',
    prompt: '(no prompt)',
  };
  const updateAnnotation = vi.fn();
  render(
    <MemoryRouter>
      <MediaPreview preview={sheet} setPreview={() => {}} items={[]}
        annotations={{ 'image-ref:sheet-1.png': { rating: 'bad' } }} updateAnnotation={updateAnnotation} />
    </MemoryRouter>,
  );
  expect(screen.getByTestId('lightbox-rating')).toHaveTextContent('bad');
  fireEvent.click(screen.getByRole('button', { name: 'Good' }));
  expect(updateAnnotation).toHaveBeenCalledWith('image-ref:sheet-1.png', { rating: 'good' });
});

function DeleteHarness({ remove = true }) {
  const [items, setItems] = useState([
    { ...VIDEO, key: 'video:a', id: 'a', prompt: 'first' },
    { ...VIDEO, key: 'video:b', id: 'b', prompt: 'second' },
  ]);
  const [preview, setPreview] = useState(items[0]);
  const onDelete = async (item) => {
    if (remove) setItems((current) => current.filter((candidate) => candidate.key !== item.key));
  };
  return <MediaPreview preview={preview} setPreview={setPreview} items={items} onDelete={onDelete} />;
}

describe('MediaPreview delete', () => {
  it('opens the neighboring item once the host drops the deleted one', async () => {
    render(<DeleteHarness />);
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.getByTestId('lightbox-prompt').textContent).toBe('second'));
  });

  it('stays on the item when the host keeps it (pending on a peer or failed)', async () => {
    render(<DeleteHarness remove={false} />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Delete' })); });
    expect(screen.getByTestId('lightbox-prompt').textContent).toBe('first');
  });

  it('offers no delete to a host without a delete handler', () => {
    render(<MediaPreview preview={VIDEO} setPreview={() => {}} items={[VIDEO]} />);
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  });
});

describe('MediaPreview over a list with unloaded pages', () => {
  const row = (n) => ({ ...VIDEO, key: `video:${n}`, id: String(n), prompt: `item ${n}` });
  const rows = (from, to) => Array.from({ length: to - from + 1 }, (_, i) => row(from + i));
  const STUB = { ...VIDEO, key: 'image:peer.png', id: 'peer', prompt: 'on a peer' };
  const shown = () => screen.getByTestId('lightbox-prompt').textContent;
  const press = (name) => fireEvent.click(screen.getByRole('button', { name }));

  // A host with a server list of `total` rows in pages of 10, and one row held on another machine after them.
  let host;
  function PagedHarness({ open, total = 25, stubs = [], onClosedAt }) {
    const [state, setState] = useState({ paged: rows(1, 10), loading: false, error: null });
    const [removed, setRemoved] = useState([]);
    const [preview, setPreview] = useState(row(open));
    const loadMore = useMemo(() => vi.fn(() => setState((s) => ({ ...s, loading: true }))), []);
    const retry = useMemo(() => vi.fn(() => setState((s) => ({ ...s, loading: true, error: null }))), []);
    const paged = state.paged.filter((item) => !removed.includes(item.key));
    host = {
      loadMore, retry,
      arrive: () => act(() => setState((s) => ({ paged: rows(1, Math.min(total, s.paged.length + 10)), loading: false, error: null }))),
      fail: () => act(() => setState((s) => ({ ...s, loading: false, error: 'offline' }))),
    };
    return <MediaPreview preview={preview} setPreview={setPreview} items={[...paged, ...stubs]} onClosedAt={onClosedAt}
      paging={{ hasMore: state.paged.length < total, loading: state.loading, error: state.error, loadMore, retry, lastPagedKey: paged.at(-1).key }}
      onDelete={async (item) => { setRemoved((keys) => [...keys, item.key]); }} />;
  }

  it('asks for the next page once when the end is near, and steps past every page to the true last item', () => {
    render(<PagedHarness open={4} />);
    expect(host.loadMore).not.toHaveBeenCalled();
    press('Next');
    press('Next');
    expect(shown()).toBe('item 6');
    expect(host.loadMore).toHaveBeenCalledTimes(1);
    host.arrive();
    for (let n = 7; n <= 15; n++) press('Next');
    host.arrive();
    for (let n = 16; n <= 25; n++) press('Next');
    expect(shown()).toBe('item 25');
    expect(screen.queryByRole('button', { name: 'Next' })).toBeNull();
  });

  it('waits on a slow page and steps on once, however often Next is pressed', () => {
    render(<PagedHarness open={10} />);
    press('Next');
    press('Next');
    press('Next');
    expect(shown()).toBe('item 10');
    expect(screen.getByText('Loading next')).toBeInTheDocument();
    host.arrive();
    expect(shown()).toBe('item 11');
    expect(screen.queryByText('Loading next')).toBeNull();
  });

  it('keeps Next over a failed page, retries it there, and does not step by itself after a second failure', () => {
    render(<PagedHarness open={10} />);
    host.fail();
    expect(screen.getByText('Next failed')).toBeInTheDocument();
    press('Next');
    expect(host.retry).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Next failed')).toBeNull();
    host.fail();
    expect(screen.getByText('Next failed')).toBeInTheDocument();
    host.arrive();
    expect(shown()).toBe('item 10');
    press('Next');
    expect(shown()).toBe('item 11');
  });

  it('shows the unloaded rows before the ones held on another machine', () => {
    render(<PagedHarness open={10} total={12} stubs={[STUB]} />);
    press('Next');
    expect(shown()).toBe('item 10');
    host.arrive();
    press('Next');
    expect(shown()).toBe('item 12');
    press('Next');
    expect(shown()).toBe('on a peer');
    expect(screen.queryByRole('button', { name: 'Next' })).toBeNull();
  });

  it('opens the first item of the next page after the last loaded one is deleted', async () => {
    render(<PagedHarness open={10} stubs={[STUB]} />);
    await act(async () => press('Delete'));
    expect(screen.getByText('Loading next')).toBeInTheDocument();
    host.arrive();
    expect(shown()).toBe('item 11');
  });

  it('reports the item it closed on, unless that is the one it opened with', () => {
    const onClosedAt = vi.fn();
    const { unmount } = render(<PagedHarness open={2} onClosedAt={onClosedAt} />);
    press('Next');
    press('Close');
    expect(onClosedAt).toHaveBeenCalledExactlyOnceWith('video:3');
    unmount();
    render(<PagedHarness open={2} onClosedAt={onClosedAt} />);
    press('Next');
    press('Previous');
    press('Close');
    expect(onClosedAt).toHaveBeenCalledTimes(1);
  });
});
