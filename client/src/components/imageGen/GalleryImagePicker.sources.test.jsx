import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import GalleryImagePicker from './GalleryImagePicker';

const listImageGalleryPage = vi.fn();
vi.mock('../../services/apiImageVideo', () => ({
  uploadGalleryImage: vi.fn(),
  listImageGalleryPage: (...a) => listImageGalleryPage(...a),
  listImageGalleryFacets: async () => ({ universes: [], categories: [], kinds: [], collections: [] }),
}));
vi.mock('../../services/apiUniverseBuilder', () => ({
  listUniverseNames: async () => [],
  WORLD_CATEGORIES: [],
  WORLD_CATEGORY_KEY_MAX: 64,
}));
const listCatalogIngredients = vi.fn();
const getCatalogIngredientDetails = vi.fn();
vi.mock('../../services/apiCatalogTypes', () => ({ listCatalogTypes: vi.fn(async () => ({ types: [] })) }));
vi.mock('../../services/apiCatalog', () => ({
  listCatalogIngredients: (...a) => listCatalogIngredients(...a),
  getCatalogIngredientDetails: (...a) => getCatalogIngredientDetails(...a),
}));
const listMoodBoardNames = vi.fn();
const getMoodBoard = vi.fn();
vi.mock('../../services/apiMoodBoard', () => ({
  listMoodBoardNames: (...a) => listMoodBoardNames(...a),
  getMoodBoard: (...a) => getMoodBoard(...a),
}));
vi.mock('../ui/Toast');

const BICYCLE = { id: 'object-1', type: 'object', name: 'Example bicycle', payload: { primaryImageRef: 'canon.png', imageRefs: ['canon.png'] } };
const BOARD = {
  id: 'mb-1', name: 'Neon alley', posterImageRef: 'poster.png',
  items: [
    { id: 'i1', type: 'image', mediaKey: 'image:pin-one.png', caption: 'Rain on glass' },
    { id: 'i2', type: 'image', imageUrl: 'https://example.invalid/remote.png' },
    { id: 'i3', type: 'video', mediaKey: 'video:clip.mp4' },
    { id: 'i4', type: 'text', caption: 'a note' },
    { id: 'i5', type: 'image', imageUrl: '/data/images/pin-two.png' },
  ],
};

const tab = (name) => screen.getByRole('tab', { name });
const renderPicker = (props = {}) => {
  const onSelect = vi.fn();
  const onClose = vi.fn();
  render(<GalleryImagePicker open onSelect={onSelect} onClose={onClose} {...props} />);
  return { onSelect, onClose };
};

describe('GalleryImagePicker source tabs', () => {
  beforeEach(() => {
    listImageGalleryPage.mockReset().mockResolvedValue({
      items: [{ filename: 'neon.png', path: '/data/images/neon.png', prompt: 'a neon sunset' }], total: 1, offset: 0, limit: 60,
    });
    listCatalogIngredients.mockReset().mockResolvedValue({ items: [BICYCLE], nextOffset: null });
    getCatalogIngredientDetails.mockReset().mockResolvedValue({
      media: [{ kind: 'portrait', mediaKey: 'bicycle.png', caption: 'Side view' }, { kind: 'audio', mediaKey: 'voice.wav' }],
      missingMedia: [],
    });
    listMoodBoardNames.mockReset().mockResolvedValue([{ id: 'mb-1', name: 'Neon alley' }, { id: 'mb-2', name: 'Empty board' }]);
    getMoodBoard.mockReset().mockImplementation(async (id) => (id === 'mb-1' ? BOARD : { id, name: 'Empty board', items: [] }));
  });

  it('offers Gallery, Catalog and Mood Boards and starts on the gallery without touching the other sources', async () => {
    renderPicker();
    expect(await screen.findByAltText('a neon sunset')).toBeTruthy();
    expect(['Gallery', 'Catalog', 'Mood Boards'].map((name) => tab(name).getAttribute('aria-selected'))).toEqual(['true', 'false', 'false']);
    expect(listCatalogIngredients).not.toHaveBeenCalled();
    expect(listMoodBoardNames).not.toHaveBeenCalled();
  });

  it('switches sources, retitles the dialog, and returns to the gallery grid', async () => {
    renderPicker({ allowUpload: true });
    await screen.findByAltText('a neon sunset');
    expect(screen.getByText('Upload to gallery')).toBeTruthy();
    fireEvent.click(tab('Catalog'));
    expect(await screen.findByText('Example bicycle')).toBeTruthy();
    expect(screen.getByRole('dialog', { name: 'Pick an image from your catalog' })).toBeTruthy();
    expect(screen.queryByAltText('a neon sunset')).toBeNull();
    expect(screen.queryByText('Upload to gallery')).toBeNull();
    fireEvent.click(tab('Mood Boards'));
    expect(await screen.findByLabelText('Mood board')).toBeTruthy();
    expect(screen.queryByText('Example bicycle')).toBeNull();
    fireEvent.click(tab('Gallery'));
    expect(await screen.findByAltText('a neon sunset')).toBeTruthy();
    expect(screen.getByText('Upload to gallery')).toBeTruthy();
  });

  it('opens on the Mood Boards tab with the linked board selected, and reopens there', async () => {
    const { rerender } = render(<GalleryImagePicker open moodBoardId="mb-2" onSelect={vi.fn()} onClose={vi.fn()} />);
    expect(await screen.findByText('This mood board has no gallery images.')).toBeTruthy();
    expect(tab('Mood Boards').getAttribute('aria-selected')).toBe('true');
    expect(screen.getByLabelText('Mood board').value).toBe('mb-2');
    expect(listImageGalleryPage).not.toHaveBeenCalled();
    fireEvent.click(tab('Gallery'));
    await screen.findByAltText('a neon sunset');
    rerender(<GalleryImagePicker open={false} moodBoardId="mb-2" onSelect={vi.fn()} onClose={vi.fn()} />);
    rerender(<GalleryImagePicker open moodBoardId="mb-2" onSelect={vi.fn()} onClose={vi.fn()} />);
    expect(await screen.findByText('This mood board has no gallery images.')).toBeTruthy();
  });

  it('reopens on the gallery after closing from another source', async () => {
    const { rerender } = render(<GalleryImagePicker open onSelect={vi.fn()} onClose={vi.fn()} />);
    fireEvent.click(tab('Catalog'));
    await screen.findByText('Example bicycle');
    rerender(<GalleryImagePicker open={false} onSelect={vi.fn()} onClose={vi.fn()} />);
    rerender(<GalleryImagePicker open onSelect={vi.fn()} onClose={vi.fn()} />);
    expect(await screen.findByAltText('a neon sunset')).toBeTruthy();
    expect(tab('Gallery').getAttribute('aria-selected')).toBe('true');
  });

  describe('Catalog', () => {
    it('searches and filters by type server-side, then emits the normalized item for a picked sheet image', async () => {
      const { onSelect, onClose } = renderPicker();
      fireEvent.click(tab('Catalog'));
      fireEvent.click(await screen.findByText('Example bicycle'));
      const sideView = await screen.findByRole('button', { name: 'Use Side view: bicycle.png' });
      expect(getCatalogIngredientDetails).toHaveBeenCalledWith('object-1', { view: 'media', silent: true });
      expect(screen.queryByRole('button', { name: /voice.wav/ })).toBeNull();
      expect(screen.getByRole('button', { name: 'Use Reference: canon.png' })).toBeTruthy();
      fireEvent.click(sideView);
      expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({
        filename: 'bicycle.png', previewUrl: '/data/images/bicycle.png', key: 'image:bicycle.png', prompt: 'Side view',
      }));
      expect(onClose).toHaveBeenCalled();
    });

    it('passes the search text and type filter to the catalog query', async () => {
      renderPicker();
      fireEvent.click(tab('Catalog'));
      await screen.findByText('Example bicycle');
      fireEvent.change(screen.getByLabelText('Filter catalog by type'), { target: { value: 'place' } });
      await waitFor(() => expect(listCatalogIngredients).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'place' })));
      fireEvent.change(screen.getByLabelText('Search catalog'), { target: { value: 'bike' } });
      await waitFor(() => expect(listCatalogIngredients).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'place', q: 'bike' })));
    });

    it('marks excluded and missing images unavailable and refuses to pick them', async () => {
      getCatalogIngredientDetails.mockResolvedValue({
        media: [{ kind: 'portrait', mediaKey: 'held.png' }, { kind: 'reference', mediaKey: 'gone.png' }],
        missingMedia: [{ kind: 'reference', mediaKey: 'gone.png' }],
      });
      const { onSelect } = renderPicker({ excluded: ['held.png'] });
      fireEvent.click(tab('Catalog'));
      fireEvent.click(await screen.findByText('Example bicycle'));
      expect(await screen.findByRole('button', { name: 'Use Primary image: held.png · Already added' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Use Reference: gone.png · Missing' })).toBeDisabled();
      expect(onSelect).not.toHaveBeenCalled();
    });

    it('retries a failed image read, reports an empty ingredient, and goes back to the list', async () => {
      listCatalogIngredients.mockResolvedValue({ items: [{ id: 'place-1', type: 'place', name: 'Example bicycle', payload: {} }], nextOffset: null });
      getCatalogIngredientDetails.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ media: [], missingMedia: [] });
      renderPicker();
      fireEvent.click(tab('Catalog'));
      fireEvent.click(await screen.findByText('Example bicycle'));
      expect(await screen.findByRole('alert')).toHaveTextContent('offline');
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(await screen.findByText('This catalog item has no reference images.')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Choose another catalog item' }));
      expect(await screen.findByText('Example bicycle')).toBeTruthy();
    });

    it('shows a retryable error instead of an empty list when the catalog read fails', async () => {
      listCatalogIngredients.mockRejectedValueOnce(new Error('catalog down'));
      renderPicker();
      fireEvent.click(tab('Catalog'));
      expect(await screen.findByRole('alert')).toHaveTextContent('catalog down');
      expect(screen.queryByText(/No catalog items/)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(await screen.findByText('Example bicycle')).toBeTruthy();
    });

    it('says so when the catalog is empty', async () => {
      listCatalogIngredients.mockResolvedValue({ items: [], nextOffset: null });
      renderPicker();
      fireEvent.click(tab('Catalog'));
      expect(await screen.findByText('No catalog items yet.')).toBeTruthy();
    });
  });

  describe('Mood Boards', () => {
    it('lists the poster and gallery-backed still pins of the first board and emits a picked pin', async () => {
      const { onSelect, onClose } = renderPicker();
      fireEvent.click(tab('Mood Boards'));
      expect(await screen.findByRole('button', { name: 'Use Board poster: poster.png' })).toBeTruthy();
      expect(getMoodBoard).toHaveBeenCalledWith('mb-1', { silent: true });
      expect(screen.getByRole('button', { name: 'Use Pin 5: pin-two.png' })).toBeTruthy();
      // Video, text and external-URL pins have no gallery filename.
      expect(screen.getAllByRole('button', { name: /^Use / })).toHaveLength(3);
      const pin = screen.getByRole('button', { name: 'Use Rain on glass: pin-one.png' });
      expect(within(pin).getByRole('presentation')).toHaveAttribute('src', '/data/image-thumbnails/pin-one.webp');
      fireEvent.click(pin);
      expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({
        filename: 'pin-one.png', previewUrl: '/data/images/pin-one.png', key: 'image:pin-one.png', prompt: 'Rain on glass',
        moodBoardId: 'mb-1', caption: 'Rain on glass',
      }));
      expect(onClose).toHaveBeenCalled();
    });

    // Hosts save the caption as the picture's label, so the 60-character tile label must not stand in for it.
    it('emits the full caption, also when the poster is the same file as the pin', async () => {
      const caption = 'A long synthetic caption about rain on glass and the neon signs behind it';
      getMoodBoard.mockResolvedValue({ id: 'mb-1', posterImageRef: 'pin-one.png', items: [{ id: 'i1', type: 'image', mediaKey: 'image:pin-one.png', caption }] });
      const { onSelect } = renderPicker({ moodBoardId: 'mb-1' });
      fireEvent.click(await screen.findByRole('button', { name: 'Use Board poster: pin-one.png' }));
      expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ caption, moodBoardId: 'mb-1' }));
    });

    it('switches boards and reports a board without gallery images', async () => {
      renderPicker();
      fireEvent.click(tab('Mood Boards'));
      await screen.findByRole('button', { name: 'Use Board poster: poster.png' });
      fireEvent.change(screen.getByLabelText('Mood board'), { target: { value: 'mb-2' } });
      expect(await screen.findByText('This mood board has no gallery images.')).toBeTruthy();
      expect(screen.queryByRole('button', { name: /^Use / })).toBeNull();
    });

    it('refuses images the host already holds', async () => {
      renderPicker({ excluded: ['poster.png'] });
      fireEvent.click(tab('Mood Boards'));
      expect(await screen.findByRole('button', { name: 'Use Board poster: poster.png · Already added' })).toBeDisabled();
    });

    it('retries a failed board list and a failed board read', async () => {
      listMoodBoardNames.mockRejectedValueOnce(new Error('names down'));
      getMoodBoard.mockRejectedValueOnce(new Error('board down'));
      renderPicker();
      fireEvent.click(tab('Mood Boards'));
      expect(await screen.findByRole('alert')).toHaveTextContent('names down');
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('board down');
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      expect(await screen.findByRole('button', { name: 'Use Board poster: poster.png' })).toBeTruthy();
    });

    it('says so when there are no boards', async () => {
      listMoodBoardNames.mockResolvedValue([]);
      renderPicker();
      fireEvent.click(tab('Mood Boards'));
      expect(await screen.findByText('No mood boards yet.')).toBeTruthy();
      expect(within(screen.getByRole('dialog')).queryByLabelText('Mood board')).toBeNull();
    });
  });
});
