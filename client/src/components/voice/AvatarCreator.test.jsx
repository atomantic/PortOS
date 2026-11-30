import { beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { listImageGalleryPage } from '../../services/apiImageVideo';
import { generateImage } from '../../services/apiSystem.js';
import AvatarCreator from './AvatarCreator';

vi.mock('../../services/apiImageVideo', () => ({
  listImageGalleryPage: vi.fn(),
  listImageGalleryFacets: vi.fn().mockResolvedValue({ universes: [], categories: [], kinds: [], collections: [] }),
}));
vi.mock('../../services/apiUniverseBuilder', async (importOriginal) => ({
  ...(await importOriginal()),
  listUniverseNames: vi.fn().mockResolvedValue([]),
}));
vi.mock('../../services/apiSystem.js', () => ({ generateImage: vi.fn(), uploadGalleryImage: vi.fn() }));
vi.mock('../pipeline/MediaJobThumb', () => ({ default: () => null }));

const historyImage = { filename: 'archived-face.png', prompt: 'Amber studio portrait' };
const history = [
  ...Array.from({ length: 60 }, (_, i) => ({ filename: `newer-${i}.png`, prompt: `Newer image ${i}` })),
  historyImage,
];
const prompt = 'A radio operator with a calm expression';
const avatarRequest = { prompt, width: 1024, height: 1024, collectionName: 'Avatars' };

function showCreationForm() {
  const onCreated = vi.fn();
  render(<MemoryRouter><AvatarCreator onCreated={onCreated} /></MemoryRouter>);
  fireEvent.change(screen.getByLabelText('Create an avatar'), { target: { value: prompt } });
  return onCreated;
}

async function chooseReference(query) {
  fireEvent.click(screen.getByRole('button', { name: 'Choose reference from Media History' }));
  fireEvent.change(screen.getByLabelText('Search gallery'), { target: { value: query } });
  fireEvent.click(await screen.findByRole('button', { name: historyImage.prompt }));
}

beforeEach(() => {
  vi.clearAllMocks();
  listImageGalleryPage.mockImplementation(async ({ q, offset, limit }) => {
    const matching = history.filter(({ filename, prompt }) => q.toLowerCase().split(/\s+/)
      .every(token => `${filename} ${prompt}`.toLowerCase().includes(token)));
    return { items: matching.slice(offset, offset + limit), total: matching.length, offset };
  });
});

it('finds a reference by name beyond the initial history page and files the generated result as an avatar', async () => {
  generateImage.mockResolvedValue({ filename: 'new-avatar.png' });
  const onCreated = showCreationForm();
  expect(listImageGalleryPage).not.toHaveBeenCalled();
  await chooseReference('archived-face');
  expect(listImageGalleryPage).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'archived-face', offset: 0 }), { silent: true });
  expect(screen.getByText(historyImage.filename)).toBeVisible();
  expect(generateImage).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: 'Generate avatar' }));
  await waitFor(() => expect(onCreated).toHaveBeenCalledWith('new-avatar.png'));
  expect(generateImage).toHaveBeenCalledWith({ ...avatarRequest, referenceImageFiles: [historyImage.filename] });
});

it('keeps a rejected reference for correction, then allows generation without it', async () => {
  generateImage.mockRejectedValueOnce(new Error('Selected model does not support references'))
    .mockResolvedValueOnce({ filename: 'text-only-avatar.png' });
  const onCreated = showCreationForm();
  await chooseReference('amber portrait');
  expect(listImageGalleryPage).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'amber portrait' }), { silent: true });
  fireEvent.click(screen.getByRole('button', { name: 'Generate avatar' }));
  const remove = screen.getByRole('button', { name: 'Remove reference image' });
  await waitFor(() => expect(remove).toBeEnabled());
  expect(generateImage).toHaveBeenCalledExactlyOnceWith({ ...avatarRequest, referenceImageFiles: [historyImage.filename] });
  expect(onCreated).not.toHaveBeenCalled();
  expect(screen.getByLabelText('Create an avatar')).toHaveValue(prompt);

  fireEvent.click(remove);
  fireEvent.click(screen.getByRole('button', { name: 'Generate avatar' }));
  await waitFor(() => expect(onCreated).toHaveBeenCalledWith('text-only-avatar.png'));
  expect(generateImage).toHaveBeenLastCalledWith(avatarRequest);
});
