// QuickImageEdit with the real unified GalleryImagePicker: catalog and mood-board pins ride along
// as visual references, and a held reference cannot be added twice.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const generateImage = vi.fn();
const previewImagePrompt = vi.fn();
vi.mock('../../services/apiImageVideo', () => ({
  generateImage: (...a) => generateImage(...a),
  previewImagePrompt: (...a) => previewImagePrompt(...a),
  uploadGalleryImage: vi.fn(),
  listImageGalleryPage: async () => ({ items: [], total: 0, offset: 0, limit: 60 }),
  listImageGalleryFacets: async () => ({ universes: [], categories: [], kinds: [], collections: [] }),
}));
vi.mock('../../services/apiUniverseBuilder', () => ({ listUniverseNames: async () => [], WORLD_CATEGORIES: [], WORLD_CATEGORY_KEY_MAX: 64 }));
const listCatalogIngredients = vi.fn();
const getCatalogIngredientDetails = vi.fn();
vi.mock('../../services/apiCatalogTypes', () => ({ listCatalogTypes: vi.fn(async () => ({ types: [] })) }));
vi.mock('../../services/apiCatalog', () => ({
  listCatalogIngredients: (...a) => listCatalogIngredients(...a),
  getCatalogIngredientDetails: (...a) => getCatalogIngredientDetails(...a),
}));
vi.mock('../../services/apiMoodBoard', () => ({
  listMoodBoardNames: async () => [{ id: 'mb-1', name: 'Neon alley' }],
  getMoodBoard: async () => ({ id: 'mb-1', posterImageRef: 'poster.png', items: [{ id: 'i1', type: 'image', mediaKey: 'image:pin.png' }] }),
}));
vi.mock('../../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn() } }));
vi.mock('../ui/Toast');

vi.mock('../../hooks/useImageEditChoices.js', () => ({ default: () => [] }));

import QuickImageEdit from './QuickImageEdit';

describe('QuickImageEdit with the unified picker', () => {
  beforeEach(() => {
    generateImage.mockReset().mockResolvedValue({ position: 1 });
    previewImagePrompt.mockReset().mockResolvedValue({ reviewedPromptDigest: 'b'.repeat(64), sentPrompt: 'x', reviewedReferenceDigest: 'a'.repeat(64), reviewedReferenceImage: 'data:image/png;base64,eA==' });
    listCatalogIngredients.mockReset().mockResolvedValue({ items: [{ id: 'object-1', type: 'object', name: 'Example bicycle', payload: {} }], nextOffset: null });
    getCatalogIngredientDetails.mockReset().mockResolvedValue({
      media: [{ kind: 'portrait', mediaKey: 'bicycle.png', caption: 'Side view' }], missingMedia: [],
    });
  });

  it('sends the edited image, a catalog sheet and a mood board pin as references in order', async () => {
    render(<QuickImageEdit item={{ filename: 'shot.png' }} />);
    fireEvent.change(screen.getByLabelText('What should change?'), { target: { value: 'Put the bike from image 2 in the alley' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add reference' }));

    fireEvent.click(screen.getByRole('button', { name: 'Pick image' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Catalog' }));
    fireEvent.click(await screen.findByText('Example bicycle'));
    fireEvent.click(await screen.findByRole('button', { name: 'Use Side view: bicycle.png' }));
    const picked = screen.getByRole('img', { name: 'Reference image 2' });
    fireEvent.error(picked);
    expect(picked).toHaveAttribute('src', '/data/image-refs/bicycle.png');

    fireEvent.click(screen.getByRole('button', { name: 'Pick image' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Catalog' }));
    fireEvent.click(await screen.findByText('Example bicycle'));
    expect(await screen.findByRole('button', { name: 'Use Side view: bicycle.png · Already added' })).toBeDisabled();
    fireEvent.click(screen.getByRole('tab', { name: 'Mood Boards' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Use Pin 1: pin.png' }));
    expect(screen.getByRole('img', { name: 'Reference image 3' })).toHaveAttribute('src', '/data/images/pin.png');

    await waitFor(() => expect(previewImagePrompt).toHaveBeenLastCalledWith(expect.objectContaining({
      referenceImageFiles: ['shot.png', 'bicycle.png', 'pin.png'],
    }), expect.anything()));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create edit' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Create edit' }));
    await waitFor(() => expect(generateImage).toHaveBeenCalledWith(expect.objectContaining({
      referenceImageFiles: ['shot.png', 'bicycle.png', 'pin.png'],
    }), { silent: true }));
  });

  it('does not offer the edited image itself from a catalog sheet', async () => {
    render(<QuickImageEdit item={{ filename: 'bicycle.png' }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Add reference' }));
    fireEvent.click(screen.getByRole('button', { name: 'Pick image' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Catalog' }));
    fireEvent.click(await screen.findByText('Example bicycle'));
    expect(await screen.findByRole('button', { name: 'Use Side view: bicycle.png · Already added' })).toBeDisabled();
  });
});
