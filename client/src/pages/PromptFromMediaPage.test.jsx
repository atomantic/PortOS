import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, it, expect, vi } from 'vitest';
import { MemoryRouter } from '../lib/router/index.js';
import PromptFromMediaPage from './PromptFromMediaPage.jsx';

const mocks = vi.hoisted(() => ({
  variants: vi.fn(), lookup: vi.fn(), video: vi.fn(), list: vi.fn(), imagePrompt: vi.fn(), videoPrompt: vi.fn(),
}));
vi.mock('../services/apiImageVideo.js', () => ({
  listMediaGalleryPage: mocks.list, listImageVariants: mocks.variants, getGalleryImages: mocks.lookup,
  getVideoHistoryItem: mocks.video, updateImagePrompt: mocks.imagePrompt, updateVideoPrompt: mocks.videoPrompt,
  trimVideo: vi.fn(), updateVideoPoster: vi.fn(),
}));
vi.mock('../components/media/PromptFromMedia', () => ({
  default: ({ onOpenSource }) => <>
    <button type="button" onClick={() => onOpenSource({ sourceKind: 'image', filename: 'asset.png' })}>Open image source</button>
    <button type="button" onClick={() => onOpenSource({ sourceKind: 'video', filename: 'clip.mp4' })}>Open video source</button>
  </>,
}));
vi.mock('../components/media/MediaLightbox', () => ({
  default: ({ item, onPromptChange, onClose }) => item && <div role="dialog" aria-label="Media viewer">
    <span>{item.filename}</span><span>{item.prompt}</span>
    <button type="button" onClick={() => onPromptChange(item, 'Edited source prompt')}>Save prompt</button>
    <button type="button" onClick={onClose}>Close viewer</button>
  </div>,
}));
beforeEach(() => {
  vi.resetAllMocks();
  mocks.variants.mockResolvedValue({ items: [{ filename: 'asset.png' }] });
  mocks.list.mockResolvedValue({ items: [{ kind: 'video', data: { id: 'clip-id', filename: 'clip.mp4', compact: true } }] });
  mocks.video.mockResolvedValue({ id: 'clip-id', filename: 'clip.mp4' });
  mocks.imagePrompt.mockResolvedValue({ filename: 'asset.png', prompt: 'Edited source prompt' });
  mocks.videoPrompt.mockResolvedValue({ id: 'clip-id', prompt: 'Edited source prompt' });
});
it('opens the full gallery image in the standard viewer and saves its prompt', async () => {
  render(<MemoryRouter><PromptFromMediaPage /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: 'Open image source' }));
  expect(await screen.findByRole('dialog', { name: 'Media viewer' })).toHaveTextContent('asset.png');
  fireEvent.click(screen.getByRole('button', { name: 'Save prompt' }));
  await waitFor(() => expect(mocks.imagePrompt).toHaveBeenCalledWith('asset.png', 'Edited source prompt', { silent: true }));
  expect(await screen.findByText('Edited source prompt')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Close viewer' }));
  expect(screen.queryByRole('dialog', { name: 'Media viewer' })).not.toBeInTheDocument();
});
it('resolves old filename-only video examinations to a full history record before editing', async () => {
  render(<MemoryRouter><PromptFromMediaPage /></MemoryRouter>);
  fireEvent.click(screen.getByRole('button', { name: 'Open video source' }));
  expect(await screen.findByRole('dialog', { name: 'Media viewer' })).toHaveTextContent('clip.mp4');
  expect(mocks.video).toHaveBeenCalledWith('clip-id', { silent: true });
  fireEvent.click(screen.getByRole('button', { name: 'Save prompt' }));
  await waitFor(() => expect(mocks.videoPrompt).toHaveBeenCalledWith('clip-id', 'Edited source prompt', { silent: true }));
});
