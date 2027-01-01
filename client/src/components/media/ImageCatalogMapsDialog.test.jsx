import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';

vi.mock('../../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn(), connected: true } }));
vi.mock('../../services/apiCatalog', () => ({
  attachCatalogExistingSurfaceMap: vi.fn(),
  attachCatalogIngredientGeneratedImage: vi.fn(),
  createCatalogIngredient: vi.fn(),
  generateCatalogSurfaceMap: vi.fn(),
  getCatalogImageHolders: vi.fn(),
  getCatalogIngredientDetails: vi.fn(),
  listCatalogIngredients: vi.fn(),
}));
vi.mock('../../hooks/useModelInputPreview', () => ({ useModelInputPreview: () => ({ preview: { sentPrompt: 'example' }, error: null }) }));
vi.mock('../../hooks/useImageRenderSettings', () => {
  const Icon = () => null;
  return { default: () => ({ backends: [{ id: 'codex', label: 'Codex', icon: Icon }, { id: 'gemini', label: 'Gemini', icon: Icon }], imageCfg: { mode: 'codex' } }) };
});
vi.mock('../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn() } }));
import MediaCard from './MediaCard';
import {
  attachCatalogExistingSurfaceMap, attachCatalogIngredientGeneratedImage, generateCatalogSurfaceMap, getCatalogImageHolders,
  getCatalogIngredientDetails, listCatalogIngredients,
} from '../../services/apiCatalog';

const item = { kind: 'image', key: 'image:front.png', filename: 'front.png', previewUrl: '/data/images/front.png', downloadUrl: '/data/images/front.png', prompt: 'a front view' };
const holder = {
  ingredientId: 'cat-1', name: 'Example figure', type: 'character', kind: 'portrait',
  maps: [{ mediaKey: 'depth-1.png', type: 'depth', source: { mode: 'local-depth' }, check: { ok: true, reasons: [] } },
    { mediaKey: 'depth-2.png', type: 'depth', source: { mode: 'codex', model: 'example-model' }, check: { ok: false, reasons: ['Flat.'] } }],
};
const lamp = { id: 'cat-2', name: 'Example lamp', type: 'object', payload: {} };

const openFromMenu = async (label) => {
  render(<MemoryRouter><MediaCard item={item} showCollectionMenu={false} showMoodBoardMenu={false} /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: /^More actions for (video|image)\b/ }));
  fireEvent.click(screen.getByRole('menuitem', { name: label }));
  return screen.findByRole('dialog', { name: 'Catalog and 3D maps' });
};

beforeEach(() => {
  vi.clearAllMocks();
  getCatalogImageHolders.mockResolvedValue({ records: [holder], mapOf: [] });
  generateCatalogSurfaceMap.mockResolvedValue({ jobId: 'job' });
  attachCatalogIngredientGeneratedImage.mockResolvedValue({ attached: true });
  attachCatalogExistingSurfaceMap.mockResolvedValue({ attached: {}, check: { ok: true, reasons: [] } });
  listCatalogIngredients.mockResolvedValue({ items: [lamp], nextOffset: null });
  getCatalogIngredientDetails.mockResolvedValue({ media: [{ mediaKey: 'lamp-front.png', kind: 'reference' }] });
});

describe('image menu catalog and 3D maps', () => {
  it('shows the linked catalog item with each map, its maker and its check, and makes a depth map on this machine', async () => {
    const dialog = await openFromMenu('Create depth map…');
    expect(getCatalogImageHolders).toHaveBeenCalledWith('front.png', expect.objectContaining({ silent: true }));
    await within(dialog).findByRole('link', { name: 'Example figure' });
    expect(within(dialog).getByText(/Depth Anything · passed/)).toBeTruthy();
    expect(within(dialog).getByText(/example-model · failed check/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Make depth map' }));
    await waitFor(() => expect(generateCatalogSurfaceMap).toHaveBeenCalledWith('cat-1', { mediaKey: 'front.png', kind: 'portrait', type: 'depth', mode: 'local-depth' }));
  });

  it('makes normal maps with an image model, since Depth Anything makes depth only', async () => {
    const dialog = await openFromMenu('Create normal map…');
    await within(dialog).findByRole('link', { name: 'Example figure' });
    expect(within(dialog).getByRole('button', { name: /Depth Anything/ })).toBeDisabled();
    fireEvent.click(within(dialog).getByRole('button', { name: /Gemini/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Make normal map' }));
    await waitFor(() => expect(generateCatalogSurfaceMap).toHaveBeenCalledWith('cat-1', { mediaKey: 'front.png', kind: 'portrait', type: 'normals', mode: 'gemini' }));
  });

  it('adds an image that no catalog item holds to an existing one', async () => {
    getCatalogImageHolders.mockResolvedValueOnce({ records: [], mapOf: [] });
    const dialog = await openFromMenu('Catalog item…');
    await within(dialog).findByText(/Not on any catalog item yet/);
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Add to a catalog item' }));
    expect(within(dialog).queryByRole('button', { name: /Make/ })).toBeNull();
    fireEvent.click(await within(dialog).findByRole('button', { name: /Example lamp/ }));
    await waitFor(() => expect(attachCatalogIngredientGeneratedImage).toHaveBeenCalledWith('cat-2', { mediaKey: 'front.png' }));
  });

  it('does not offer an item that already holds the image, or holds it as a map, for adding', async () => {
    getCatalogImageHolders.mockResolvedValueOnce({ records: [], mapOf: [{ ingredientId: 'cat-2', name: 'Example lamp', type: 'object', mapType: 'depth', sourceKey: 'lamp-front.png' }] });
    const dialog = await openFromMenu('Catalog item…');
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Add to a catalog item' }));
    // It is a map of an image on an item, so it must not also claim to be on none.
    expect(within(dialog).queryByText(/Not on any catalog item yet/)).toBeNull();
    const lampButton = await within(dialog).findByRole('button', { name: /Example lamp/ });
    expect(lampButton).toBeDisabled();
    expect(within(lampButton).getByText('Already linked to this image')).toBeTruthy();
  });

  it('files the image as a depth map of an image on a catalog item', async () => {
    const dialog = await openFromMenu('Catalog item…');
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Use as a depth map of…' }));
    fireEvent.click(await within(dialog).findByRole('button', { name: /Example lamp/ }));
    fireEvent.click(await within(dialog).findByRole('button', { name: /lamp-front\.png/ }));
    getCatalogImageHolders.mockResolvedValueOnce({ records: [holder], mapOf: [{ ingredientId: 'cat-2', name: 'Example lamp', type: 'object', mapType: 'depth', sourceKey: 'lamp-front.png' }] });
    await waitFor(() => expect(attachCatalogExistingSurfaceMap).toHaveBeenCalledWith('cat-2', { mediaKey: 'lamp-front.png', type: 'depth', mapKey: 'front.png' }));
    // The link shown comes from the server's answer, not a guess.
    expect(await within(dialog).findByText(/of an image on/)).toBeTruthy();
    expect(getCatalogImageHolders).toHaveBeenCalledTimes(2);
  });
});
