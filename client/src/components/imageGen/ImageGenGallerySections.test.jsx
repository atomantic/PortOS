vi.mock('../../services/apiProviders.js', () => ({ getProviders: async () => ({ providers: [] }) }));
vi.mock('../../services/apiLocalLlm', () => ({ getVisionModels: async () => ({ models: [] }) }));
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter } from '../../lib/router/index.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyImageNow } from '../../services/apiMedia';
import { uploadGalleryImage } from '../../services/apiImageVideo';
import toast from '../ui/Toast';
import ImageGenGallerySections from './ImageGenGallerySections';

vi.mock('../../services/apiMedia', () => ({ verifyImageNow: vi.fn() }));
vi.mock('../../services/apiImageVideo', () => ({ uploadGalleryImage: vi.fn() }));
vi.mock('../media/MediaCard', () => ({ default: () => null }));
vi.mock('../ui/Toast', () => ({
  default: { warning: vi.fn(), success: vi.fn(), error: vi.fn() },
}));

const items = [
  // The card normalizer's display placeholder for a prompt-less image.
  { key: 'first', filename: 'first.png', prompt: '(no prompt)' },
  { key: 'second', filename: 'second.png' },
];

function startBatch() {
  const refreshGallery = vi.fn();
  const view = render(
    <MemoryRouter>
      <ImageGenGallerySections
        gallery={{
          galleryTotal: items.length,
          visibleGallery: items,
          visibleGalleryItems: items,
          refreshGallery,
        }}
        cards={{ getCardProps: () => ({}) }}
      />
    </MemoryRouter>,
  );
  const verify = screen.getByRole('button', { name: 'Verify', pressed: false });
  expect(verify).toHaveAttribute('type', 'button');
  fireEvent.click(verify);
  expect(screen.getByRole('button', { name: 'Verify', pressed: true })).toBe(verify);
  fireEvent.click(screen.getByRole('button', { name: 'Select All (2)' }));
  fireEvent.click(screen.getByRole('button', { name: 'Verify Selected (2)' }));
  return { ...view, refreshGallery };
}

describe('recent gallery batch verification', () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it.each(['Cancel', 'Verify', 'unmount'])('aborts verification on %s', async (action) => {
    const pending = Promise.withResolvers();
    verifyImageNow.mockReturnValueOnce(pending.promise);
    const { unmount, refreshGallery } = startBatch();
    expect(verifyImageNow).toHaveBeenCalledExactlyOnceWith(
      { filename: 'first.png', profileId: 'strict_anatomy', reviewer: undefined },
      { signal: expect.any(AbortSignal), silent: true },
    );
    const { signal } = verifyImageNow.mock.calls[0][1];

    if (action === 'unmount') unmount();
    else fireEvent.click(screen.getByRole('button', { name: action }));
    expect(signal.aborted).toBe(true);

    await act(async () => pending.resolve({ verdict: 'pass' }));
    expect(verifyImageNow).toHaveBeenCalledTimes(1);
    expect(toast.warning).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(refreshGallery).not.toHaveBeenCalled();
  });

  it('summarizes failed requests once and refreshes the gallery', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      verifyImageNow.mockRejectedValue(new Error('Verification unavailable'));
      const { refreshGallery } = startBatch();

      expect(await screen.findByRole('button', { name: 'Verify', pressed: false })).toBeVisible();
      expect(verifyImageNow).toHaveBeenCalledTimes(2);
      for (const [, options] of verifyImageNow.mock.calls) {
        expect(options.silent).toBe(true);
      }
      expect(toast.warning).toHaveBeenCalledExactlyOnceWith(
        'Batch verification: 0 passed, 0 defect(s) flagged, 2 could not be verified.',
      );
      expect(toast.success).not.toHaveBeenCalled();
      expect(refreshGallery).toHaveBeenCalledTimes(1);
    } finally {
      log.mockRestore();
    }
  });
});

it('keeps the hidden gallery disclosure associated with its panel across toggles', () => {
  const loadMoreHidden = vi.fn();
  function Gallery() {
    const [showHidden, setShowHidden] = useState(false);
    return (
      <ImageGenGallerySections
        gallery={{
          galleryTotal: 0, visibleGallery: [], visibleGalleryItems: [],
          hiddenTotal: 12, hiddenGalleryItems: [], showHidden, setShowHidden, hasMoreHidden: true, loadMoreHidden,
        }}
        cards={{}}
      />
    );
  }

  render(<Gallery />);
  const trigger = screen.getByRole('button', { name: 'Show hidden (12)', expanded: false });
  const panel = document.getElementById(trigger.getAttribute('aria-controls'));
  expect(panel).toHaveAttribute('hidden');
  fireEvent.click(trigger);
  expect(screen.getByRole('button', { name: 'Hide hidden (12)', expanded: true })).toBe(trigger);
  expect(panel).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Show more hidden' }));
  expect(loadMoreHidden).toHaveBeenCalledOnce();
  fireEvent.click(trigger);
  expect(panel).toHaveAttribute('hidden');
  expect(screen.queryByRole('button', { name: 'Show more hidden' })).toBeNull();
});

it('uploads images to the gallery from the Recent renders header and refreshes', async () => {
  uploadGalleryImage.mockResolvedValue({ filename: 'uploaded.png', path: '/data/images/uploaded.png' });
  const refreshGallery = vi.fn();
  const { container } = render(
    <MemoryRouter>
      <ImageGenGallerySections
        gallery={{ galleryTotal: items.length, visibleGallery: items, visibleGalleryItems: items, refreshGallery }}
        cards={{ getCardProps: () => ({}) }}
      />
    </MemoryRouter>,
  );
  const input = container.querySelector('input[type="file"]');
  const file = new File(['png'], 'cast.png', { type: 'image/png' });
  await act(async () => { fireEvent.change(input, { target: { files: [file] } }); });
  expect(uploadGalleryImage).toHaveBeenCalledWith(file, { silent: true, keepAnimation: true });
  expect(refreshGallery).toHaveBeenCalledTimes(1);
  expect(toast.success).toHaveBeenCalledWith('Uploaded image to gallery');
});
