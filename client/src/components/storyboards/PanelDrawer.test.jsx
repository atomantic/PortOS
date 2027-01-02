import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PanelDrawer from './PanelDrawer';

const listCatalogIngredientsByIds = vi.fn();
const listCatalogIngredientMedia = vi.fn();
vi.mock('../../services/apiCatalog.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    listCatalogIngredientsByIds: (...args) => listCatalogIngredientsByIds(...args),
    listCatalogIngredientsMedia: async (ids, options) => Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await listCatalogIngredientMedia(id, options).catch(() => null)]))),
  };
});

vi.mock('../../services/apiMoodBoard.js', () => ({
  listMoodBoardNames: async () => [{ id: 'mb-1', name: 'Neon alley' }],
  getMoodBoard: async () => ({ id: 'mb-1', items: [{ id: 'i1', type: 'image', mediaKey: 'image:pin.png', caption: 'Dusk' }] }),
}));
vi.mock('../../services/apiImageVideo', () => ({
  uploadGalleryImage: vi.fn(),
  listImageGalleryPage: async () => ({ items: [{ filename: 'neon.png', path: '/data/images/neon.png', prompt: 'a neon sunset' }], total: 1, offset: 0, limit: 60 }),
  listImageGalleryFacets: async () => ({ universes: [], categories: [], kinds: [], collections: [] }),
}));
vi.mock('../../services/apiUniverseBuilder', async (importOriginal) => ({ ...await importOriginal(), listUniverseNames: async () => [] }));
const getStoryboardPanelMake = vi.fn();
vi.mock('../../services/apiStoryboards.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getStoryboardPanelMake: (...args) => getStoryboardPanelMake(...args),
}));

const panel = {
  id: 'panel-1',
  castIds: ['cat-example-1'],
  environmentIds: [],
  objectIds: [],
  setShot: null,
  notes: '',
  takes: [],
  selectedTakeId: null,
};

function renderCast(extra = {}, onPatch = vi.fn()) {
  const current = { ...panel, ...extra };
  render(
    <MemoryRouter initialEntries={['/storyboards/sb-example/panel/panel-1?panelTab=cast']}>
      <PanelDrawer
        open
        board={{ id: 'sb-example', aspectRatio: '16:9', artStyle: 'production-sketch' }}
        found={{ panel: current, beat: { id: 'beat-1', title: 'Rink', panels: [current] }, beatIndex: 0 }}
        panelNumber={1}
        sketchNonce={0}
        busy={false}
        onClose={() => {}}
        handlers={{ onPatch }}
      />
    </MemoryRouter>,
  );
  return onPatch;
}

describe('panel cast image picker', () => {
  beforeEach(() => {
    listCatalogIngredientsByIds.mockReset();
    listCatalogIngredientMedia.mockReset();
    listCatalogIngredientsByIds.mockResolvedValue([{ id: 'cat-example-1', name: 'Aunt Mae', type: 'character' }]);
    listCatalogIngredientMedia.mockResolvedValue([
      { kind: 'portrait', mediaKey: 'funeral-suit.png', library: { variant: { label: 'Funeral suit' } } },
      { kind: 'reference', mediaKey: 'rink-clothes.png', caption: 'Rink clothes' },
      { kind: 'audio', mediaKey: 'voice.wav' },
    ]);
  });

  it('lets a panel choose one image of a linked record, and clear back to the newest portrait', async () => {
    const onPatch = renderCast();
    expect(await screen.findByRole('option', { name: 'Newest portrait (Funeral suit)' })).toBeTruthy();
    const select = screen.getByLabelText('Image for Aunt Mae');
    expect(select.value).toBe('');
    expect(screen.queryByRole('option', { name: 'voice.wav' })).toBeNull();

    fireEvent.change(select, { target: { value: 'rink-clothes.png' } });
    expect(onPatch).toHaveBeenCalledWith({ linkMedia: { 'cat-example-1': 'rink-clothes.png' } });

    cleanup();
    onPatch.mockClear();
    renderCast({ linkMedia: { 'cat-example-1': 'rink-clothes.png' } }, onPatch);
    expect(await screen.findByRole('option', { name: 'Rink clothes' })).toBeTruthy();
    const chosen = screen.getByLabelText('Image for Aunt Mae');
    expect(chosen.value).toBe('rink-clothes.png');
    fireEvent.change(chosen, { target: { value: '' } });
    expect(onPatch).toHaveBeenCalledWith({ linkMedia: null });
  });

  // Uniquely catches a failed media request reading as a record with no images, with no way to load it again.
  it('says when a record\'s images failed to load and loads them again on Retry', async () => {
    listCatalogIngredientMedia.mockRejectedValueOnce(new Error('offline'));
    renderCast();
    expect((await screen.findByRole('alert')).textContent).toContain('Could not load the images for Aunt Mae');
    expect(screen.queryByRole('option', { name: 'Funeral suit' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('option', { name: 'Newest portrait (Funeral suit)' })).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(listCatalogIngredientMedia).toHaveBeenCalledTimes(2);
  });

  it('keeps a saved image that is no longer on the record visible so it can be cleared', async () => {
    renderCast({ linkMedia: { 'cat-example-1': 'gone.png' } });
    const select = await screen.findByLabelText('Image for Aunt Mae');
    expect(select.value).toBe('gone.png');
    expect(screen.getByRole('option', { name: 'Saved image missing' })).toBeTruthy();
  });
});

describe('panel set camera', () => {
  it('says beside the menu when the saved camera has no picture to send', async () => {
    listCatalogIngredientsByIds.mockResolvedValue([]);
    getStoryboardPanelMake.mockResolvedValue({ linkedRefs: [], setCameraFallback: 'general' });
    renderCast({ castIds: [], environmentIds: ['set-1'], setShot: { environmentId: 'set-1', shotId: 'shot-gone' } });
    expect((await screen.findByRole('status')).textContent).toBe('The saved camera has no picture; the general set picture is sent');
  });
});

describe('panel art takes', () => {
  it('saves a picture from the board as a mood board take, and one from the Gallery tab as a gallery take', async () => {
    const onAddTake = vi.fn();
    const current = { ...panel, castIds: [], action: '', dialogue: '', seconds: null };
    const beat = { id: 'beat-1', title: 'Rink', panels: [current] };
    render(
      <MemoryRouter initialEntries={['/storyboards/sb-example/panel/panel-1']}>
        <PanelDrawer
          open
          board={{ id: 'sb-example', aspectRatio: '16:9', artStyle: 'production-sketch', moodBoardId: 'mb-1', beats: [beat] }}
          found={{ panel: current, beat, beatIndex: 0, index: 0 }}
          panelNumber={1}
          sketchNonce={() => 0}
          busy={false}
          onClose={() => {}}
          handlers={{ onPatch: vi.fn(), onAddTake }}
        />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Mood board' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Use Dusk: pin.png' }));
    expect(onAddTake).toHaveBeenLastCalledWith({ source: 'moodBoard', image: 'pin.png', refId: 'mb-1' });

    fireEvent.click(screen.getByRole('button', { name: 'Mood board' }));
    fireEvent.click(await screen.findByRole('tab', { name: 'Gallery' }));
    fireEvent.click(await screen.findByAltText('a neon sunset'));
    expect(onAddTake).toHaveBeenLastCalledWith({ source: 'gallery', image: 'neon.png' });
  });

  it('shows take buttons as thumbnails and keeps the large picture at full size', () => {
    const current = { ...panel, action: '', dialogue: '', seconds: null, takes: [{ id: 't1', image: 'one.png' }, { id: 't2', image: 'two.png' }], selectedTakeId: 't1' };
    const beat = { id: 'beat-1', title: 'Rink', panels: [current] };
    render(
      <MemoryRouter initialEntries={['/storyboards/sb-example/panel/panel-1']}>
        <PanelDrawer
          open
          board={{ id: 'sb-example', aspectRatio: '16:9', artStyle: 'production-sketch', beats: [beat] }}
          found={{ panel: current, beat, beatIndex: 0, index: 0 }}
          panelNumber={1}
          sketchNonce={() => 0}
          busy={false}
          onClose={() => {}}
          handlers={{ onPatch: vi.fn() }}
        />
      </MemoryRouter>,
    );
    expect(screen.getByRole('button', { name: 'Take 2' }).querySelector('img').getAttribute('src')).toBe('/data/image-thumbnails/two.webp');
    expect(screen.getByRole('img', { name: 'Selected panel art' }).getAttribute('src')).toBe('/data/images/one.png');
  });
});

describe('panel shot tab unsaved edits', () => {
  const shotPanel = { ...panel, action: '', dialogue: '', seconds: null, index: 0 };
  const renderShot = (onPatch, extra = {}) => render(
    <MemoryRouter initialEntries={['/storyboards/sb-example/panel/panel-1?panelTab=shot']}>
      <PanelDrawer
        open
        board={{ id: 'sb-example', aspectRatio: '16:9', artStyle: 'production-sketch', beats: [{ id: 'beat-1', title: 'Rink', panels: [shotPanel] }] }}
        found={{ panel: { ...shotPanel, ...extra }, beat: { id: 'beat-1', title: 'Rink', panels: [shotPanel] }, beatIndex: 0, index: 0 }}
        panelNumber={1}
        sketchNonce={() => 0}
        busy={false}
        onClose={() => {}}
        handlers={{ onPatch }}
      />
    </MemoryRouter>,
  );

  it('saves typed Action and Seconds when the drawer closes before blur', () => {
    const onPatch = vi.fn();
    renderShot(onPatch);
    fireEvent.change(screen.getByLabelText('Action'), { target: { value: 'She skates' } });
    fireEvent.change(screen.getByLabelText('Seconds (estimate)'), { target: { value: '3' } });
    cleanup();
    expect(onPatch).toHaveBeenCalledWith({ action: 'She skates' });
    expect(onPatch).toHaveBeenCalledWith({ seconds: 3 });
  });

  it('does not save twice when blur already saved the edit', () => {
    const onPatch = vi.fn();
    renderShot(onPatch);
    const action = screen.getByLabelText('Action');
    fireEvent.change(action, { target: { value: 'She skates' } });
    fireEvent.blur(action);
    const seconds = screen.getByLabelText('Seconds (estimate)');
    fireEvent.change(seconds, { target: { value: '3' } });
    fireEvent.blur(seconds);
    cleanup();
    expect(onPatch).toHaveBeenCalledTimes(2);
  });
});
