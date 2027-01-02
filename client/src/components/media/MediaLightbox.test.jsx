import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useState } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../lib/router/index.js';
import { normalizeImage, normalizeVideo } from './normalize';
import MediaLightbox from './MediaLightbox';
import Modal from '../ui/Modal';
import { SINGLE_CHAR_SHORTCUTS_KEY } from '../../lib/a11yKeyboard.js';

const upscaleApi = vi.hoisted(() => ({ plan: vi.fn(), queue: vi.fn(), listMediaAnnotations: vi.fn(async () => ({ annotations: {} })) }));
const lightboxSocketHandlers = vi.hoisted(() => new Map());
vi.mock('../../services/socket', () => ({
  default: {
    emit: vi.fn(),
    on: (event, fn) => {
      if (!lightboxSocketHandlers.has(event)) lightboxSocketHandlers.set(event, new Set());
      lightboxSocketHandlers.get(event).add(fn);
    },
    off: (event, fn) => {
      lightboxSocketHandlers.get(event)?.delete(fn);
    },
  },
}));
vi.mock('../../services/apiImageVideo.js', async original => ({
  ...await original(),
  listMediaAnnotations: (...args) => upscaleApi.listMediaAnnotations(...args),
  getImageUpscalePlan: upscaleApi.plan,
  previewImagePrompt: () => Promise.resolve({ reviewedPromptDigest: 'digest', reviewedReferenceDigest: 'digest', reviewedReferenceImage: 'data:image/png;base64,eA==' }),
  generateImage: () => Promise.resolve({ position: 1 }),
  queueImageUpscale: upscaleApi.queue,
}));

const usageIndex = vi.hoisted(() => ({ value: {} }));
vi.mock('../../hooks/useMediaUsages', () => ({ useMediaUsages: () => usageIndex.value, refreshMediaUsages: () => Promise.resolve() }));

// Keep the real dialog boundary while isolating the prompt provider and API hooks.
function PromptDialog({ open, onClose, name }) {
  return (
    <Modal open={open} onClose={onClose} ariaLabel={name}>
      <input aria-label="Draft prompt" />
      <button type="button">Prompt action</button>
    </Modal>
  );
}

vi.mock('../../hooks/useImageEditChoices.js', async () => {
  const { imageEditChoices } = await import('../../lib/imageEditChoices.js');
  return { default: () => imageEditChoices({ backends: [{ id: 'codex' }] }) };
});
vi.mock('./AddToCollectionMenu', () => ({ default: () => null }));
vi.mock('./PromptRefineModal', () => ({
  default: (props) => <PromptDialog {...props} name="Refine draft" />,
}));
vi.mock('./FilmLookPane.jsx', async (importOriginal) => ({
  ...(await importOriginal()),
  default: ({ onBack }) => <div data-testid="film-look-pane"><button type="button" onClick={onBack}>Back to details</button></div>,
}));
vi.mock('./PromptFromMedia', () => ({
  default: () => null,
  PromptFromMediaModal: (props) => <PromptDialog {...props} name="Prompt from media draft" />,
}));

const videoItem = {
  kind: 'video',
  key: 'video:abc',
  id: 'abc',
  filename: 'abc.mp4',
  previewUrl: '/data/video-thumbnails/abc.jpg',
  downloadUrl: '/data/videos/abc.mp4',
  prompt: 'a cat',
  createdAt: Date.now(),
};

const imageItem = {
  kind: 'image',
  key: 'image:frame.png',
  filename: 'frame.png',
  previewUrl: '/data/images/frame.png',
  downloadUrl: '/data/images/frame.png',
  prompt: 'a cat portrait',
  createdAt: Date.now(),
};

// The overlay portals to <body>, so it is outside render()'s container —
// query the whole document for the media element.
const videoEl = () => document.body.querySelector('video');

const openTools = () => {
  const trigger = screen.getByRole('button', { name: 'More tools...' });
  fireEvent.click(trigger);
  return trigger;
};

const selectTool = (name) => {
  const trigger = openTools();
  fireEvent.click(screen.getByRole('menuitem', { name }));
  return trigger;
};

it('requests an attachment from the lightbox download link', () => {
  render(<MediaLightbox item={imageItem} onClose={() => {}} />);
  expect(screen.getByRole('link', { name: 'Download' }))
    .toHaveAttribute('href', '/data/images/frame.png?download=1');
});

describe('MediaLightbox image upscale', () => {
  const localImage = { ...imageItem, fileSizeBytes: 100 };

  beforeEach(() => {
    upscaleApi.plan.mockReset();
    upscaleApi.queue.mockReset();
  });

  it('offers upscaling only for an eligible local still on the gallery surface', () => {
    const { rerender } = render(<MediaLightbox item={localImage} onClose={vi.fn()} />);
    openTools();
    expect(screen.queryByRole('menuitem', { name: 'Upscale 2×' })).not.toBeInTheDocument();
    rerender(<MediaLightbox item={imageItem} imageUpscale onClose={vi.fn()} />);
    expect(screen.queryByRole('menuitem', { name: 'Upscale 2×' })).not.toBeInTheDocument();
    rerender(<MediaLightbox item={localImage} imageUpscale onClose={vi.fn()} />);
    expect(screen.getByRole('menuitem', { name: 'Upscale 2×' })).toBeInTheDocument();
    expect(upscaleApi.plan).not.toHaveBeenCalled();
  });

  it('shows the planned dimensions and waits for an explicit queue action', async () => {
    upscaleApi.plan.mockResolvedValue({ plan: {
      source: { width: 31, height: 23 }, target: { width: 62, height: 46 },
      runtime: { supported: true, installed: true },
    } });
    upscaleApi.queue.mockResolvedValue({ jobId: 'job-1', status: 'queued' });
    render(<MemoryRouter><MediaLightbox item={localImage} imageUpscale onClose={vi.fn()} /></MemoryRouter>);

    selectTool('Upscale 2×');
    expect(await screen.findByText('31 × 23 → 62 × 46')).toBeInTheDocument();
    expect(upscaleApi.plan).toHaveBeenCalledWith('frame.png', expect.objectContaining({ silent: true }));
    expect(upscaleApi.queue).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Queue 2× upscale' }));
    expect(await screen.findByText(/Upscale queued/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Render Queue' })).toHaveAttribute('href', '/system-resources/queues');
    expect(upscaleApi.queue).toHaveBeenCalledExactlyOnceWith('frame.png', { silent: true });
  });

  it('shows setup and recheck controls while the runtime is unavailable', async () => {
    upscaleApi.plan.mockResolvedValue({ plan: {
      source: { width: 31, height: 23 }, target: { width: 62, height: 46 },
      runtime: { supported: true, installed: false, installTarget: {}, reason: 'Install the pinned runtime.' },
    } });
    render(<MediaLightbox item={localImage} imageUpscale onClose={vi.fn()} />);
    selectTool('Upscale 2×');
    expect(await screen.findByText('Install the pinned runtime.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Install Real-ESRGAN' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Queue 2× upscale' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(upscaleApi.plan).toHaveBeenCalledTimes(2));
    await screen.findByText('Install the pinned runtime.');
    expect(upscaleApi.queue).not.toHaveBeenCalled();
  });
});

it('exposes creative, advanced and file actions for an eligible image', async () => {
  const onClose = vi.fn();
  const onClean = vi.fn().mockResolvedValue({});
  render(<MemoryRouter><MediaLightbox
    item={{ ...imageItem, fileSizeBytes: 100 }} onClose={onClose}
    imageUpscale regenAvailable onClean={onClean} onRegenerate={vi.fn()} onRemoveWatermark={vi.fn()}
    onRemix={vi.fn()} onSendToImage={vi.fn()} onSendToVideo={vi.fn()} onSendTo3d={vi.fn()}
    onToggleHidden={vi.fn()} onDelete={vi.fn()} /></MemoryRouter>);

  for (const name of ['Remix', 'Edit', 'Send to Video', 'Pin to mood board', 'Hide', 'Delete']) {
    expect(screen.getByRole('button', { name, exact: true })).toBeVisible();
  }
  expect(screen.getByRole('link', { name: 'Download' })).toBeVisible();
  openTools();
  for (const name of [
    'Send to i2i', 'Send to 3D', 'Explore', 'Film look', 'Upscale 2×', 'Clean image',
    'Remove Gemini watermark sparkle', 'Regenerate image to defeat SynthID watermark',
    'Refine Prompt', 'Prompt from this', 'Verify',
  ]) {
    expect(screen.getByRole('menuitem', { name, exact: true })).toBeVisible();
  }
  expect(screen.getByRole('menuitem', { name: 'Explore' })).toHaveAttribute('href', '/explorer/frame.png');
  fireEvent.click(screen.getByRole('menuitem', { name: 'Clean image' }));
  expect(screen.queryByRole('menu')).toBeNull();
  expect(onClean).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ filename: 'frame.png' }));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
});

describe('MediaLightbox made from', () => {
  it('links each source an upload was made from to Media History', () => {
    render(<MemoryRouter><MediaLightbox onClose={() => {}} item={normalizeImage({ filename: 'b.png', source: 'upload', sourceIds: ['a.png', 'clip-1', 'video:clip-2'] })} /></MemoryRouter>);
    expect(screen.getByText('Made from')).toBeInTheDocument();
    for (const [name, key] of [['a.png', 'image:a.png'], ['clip-1', 'video:clip-1'], ['clip-2', 'video:clip-2']]) {
      expect(screen.getByRole('link', { name })).toHaveAttribute('href', `/media/history?preview=${encodeURIComponent(key)}`);
    }
  });

  it.each([
    ['a timeline render', { modelId: 'timeline', prompt: 'Timeline: Example', timelineProjectId: 'cut-1' }, 0, '/media/timeline/cut-1'],
    ['a music video render', { modelId: 'music-video-blender', prompt: 'Music Video: Example' }, 0, null],
    ['a generated clip', { modelId: 'ltx', prompt: 'A boat drifts.' }, 1, null],
  ])('offers Remix only where a prompt made the video, and leads back to the timeline: %s', (_name, record, remixes, timeline) => {
    render(<MemoryRouter><MediaLightbox onClose={() => {}} onRemix={vi.fn()} onContinue={vi.fn()} item={normalizeVideo({ id: 'v1', filename: 'v1.mp4', ...record })} /></MemoryRouter>);
    expect(screen.queryAllByRole('button', { name: 'Remix' })).toHaveLength(remixes);
    expect(screen.getByRole('button', { name: 'Continue' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open timeline' })?.getAttribute('href') ?? null).toBe(timeline);
  });
});

describe('MediaLightbox used in', () => {
  afterEach(() => { usageIndex.value = {}; });

  it('lists where the file is used, and a tap goes there and closes the viewer', () => {
    usageIndex.value = { 'image:frame.png': [
      { source: 'storyboard', label: 'Storyboard', id: 'sb-1', title: 'Example Board', role: 'Panel 3', href: '/storyboards/sb-1/panel/p-3' },
    ] };
    const onClose = vi.fn();
    render(<MemoryRouter><MediaLightbox item={imageItem} onClose={onClose} /></MemoryRouter>);
    const link = screen.getByRole('link', { name: 'Storyboard · Example Board · Panel 3' });
    expect(link).toHaveAttribute('href', '/storyboards/sb-1/panel/p-3');
    fireEvent.click(link);
    expect(onClose).toHaveBeenCalled();
  });
});

describe('MediaLightbox video element (mobile playback)', () => {
  // jsdom doesn't implement HTMLMediaElement.play; stub it per-test so we can
  // drive the unmute-on-open effect down both the granted and blocked paths.
  let playMock;
  beforeEach(() => {
    playMock = vi.fn(() => Promise.resolve());
    HTMLMediaElement.prototype.play = playMock;
  });
  afterEach(() => {
    delete HTMLMediaElement.prototype.play;
  });

  it.each(['minimax-h3-lightx2v', 'minimax-h3-mlx-lightx2v'])('shows the actual %s adapter and schedule report in history', (type) => {
    render(<MediaLightbox item={{ ...videoItem, raw: {
      speedProfileId: 'example-profile', speedProfileApplied: {
        type, denoisingSteps: 4, videoShift: 6, audioShift: 3,
        adapter: { file: 'example-adapter.safetensors' }, applied: true, fallback: false,
      },
    } }} onClose={() => {}} />);
    expect(screen.getByText(/example-profile · 4 updates · shifts 6\/3 · example-adapter.safetensors · applied, no fallback/)).toBeTruthy();
  });

  it('renders the <video> with a poster + playsInline + muted autoplay baseline so it loads on mobile', () => {
    render(<MediaLightbox item={videoItem} onClose={() => {}} />);
    const video = videoEl();
    expect(video).toBeTruthy();
    // src points at the full asset
    expect(video.getAttribute('src')).toBe('/data/videos/abc.mp4');
    // poster = thumbnail so a blank box never shows while the clip buffers,
    // and the frame is visible even if mobile autoplay is deferred.
    expect(video.getAttribute('poster')).toBe('/data/video-thumbnails/abc.jpg');
    // muted autoplay is the baseline that lets the clip start under the mobile
    // media-engagement policy; the effect then unmutes for sound.
    expect(video.hasAttribute('autoplay')).toBe(true);
    // playsInline keeps iOS from promoting to a native fullscreen player.
    expect(video.hasAttribute('playsinline')).toBe(true);
    expect(video.hasAttribute('loop')).toBe(true);
    expect(video.hasAttribute('controls')).toBe(true);
  });

  it('unmutes and plays for sound when the opening gesture allows audible playback', async () => {
    render(<MediaLightbox item={videoItem} onClose={() => {}} />);
    const video = videoEl();
    await waitFor(() => expect(playMock).toHaveBeenCalled());
    // play() resolved (gesture activation present) → stays unmuted for sound.
    expect(video.muted).toBe(false);
  });

  it('falls back to muted playback when audible autoplay is blocked', async () => {
    playMock.mockImplementation(() => Promise.reject(new Error('NotAllowedError')));
    render(<MediaLightbox item={videoItem} onClose={() => {}} />);
    const video = videoEl();
    // First (unmuted) play rejects → effect re-mutes and re-plays so the clip
    // still runs; the user can unmute via the controls.
    await waitFor(() => expect(video.muted).toBe(true));
    expect(playMock.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('keeps a video muted by the user muted on the next ones, but not one the autoplay rule muted', async () => {
    const show = (key) => <MediaLightbox item={key && { ...videoItem, key, downloadUrl: `/data/videos/${key}.mp4` }} onClose={() => {}} />;
    playMock.mockRejectedValueOnce(new Error('NotAllowedError'));
    const { rerender } = render(show('a'));
    await waitFor(() => expect(videoEl().muted).toBe(true));
    fireEvent.volumeChange(videoEl());
    rerender(show('b'));
    expect(videoEl().muted).toBe(false);
    fireEvent.volumeChange(videoEl());
    videoEl().muted = true;
    videoEl().volume = 0.4;
    fireEvent.volumeChange(videoEl());
    rerender(show(null));
    rerender(show('c'));
    expect(videoEl().muted).toBe(true);
    expect(videoEl().volume).toBe(0.4);
  });

  it('omits poster when the video has no thumbnail rather than rendering an empty poster', () => {
    render(
      <MediaLightbox item={{ ...videoItem, previewUrl: null }} onClose={() => {}} />
    );
    const video = videoEl();
    expect(video.hasAttribute('poster')).toBe(false);
  });

  it('skips autoplay and imperative play() under prefers-reduced-motion while allowing manual unmuted playback', () => {
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn(() => ({
      matches: true,
      media: '(prefers-reduced-motion: reduce)',
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }));
    try {
      render(<MediaLightbox item={videoItem} onClose={() => {}} />);
      const video = videoEl();
      expect(video.hasAttribute('autoplay')).toBe(false);
      expect(playMock).not.toHaveBeenCalled();
      expect(video.muted).toBe(false);
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it('does not retry muted playback when a pending play() rejects after prefers-reduced-motion activates', async () => {
    const originalMatchMedia = window.matchMedia;
    let matches = false;
    const listeners = new Set();
    window.matchMedia = vi.fn(() => ({
      get matches() { return matches; },
      media: '(prefers-reduced-motion: reduce)',
      addEventListener: vi.fn((event, fn) => { if (event === 'change') listeners.add(fn); }),
      removeEventListener: vi.fn((event, fn) => { if (event === 'change') listeners.delete(fn); }),
    }));
    const pauseMock = vi.fn();
    HTMLMediaElement.prototype.pause = pauseMock;
    let rejectPlay;
    playMock.mockImplementation(() => new Promise((_, reject) => { rejectPlay = reject; }));
    try {
      render(<MediaLightbox item={videoItem} onClose={() => {}} />);
      const video = videoEl();
      expect(playMock).toHaveBeenCalledTimes(1);
      expect(video.muted).toBe(false);

      // Flip reduced motion on while initial unmuted play() is still pending.
      act(() => {
        matches = true;
        for (const fn of [...listeners]) fn({ matches: true });
      });
      expect(pauseMock).toHaveBeenCalledTimes(1);

      // Pending play() rejects with AbortError caused by AccessibleVideo's pause().
      await act(async () => {
        rejectPlay(new DOMException('The play() request was interrupted by a call to pause().', 'AbortError'));
      });
      expect(playMock).toHaveBeenCalledTimes(1);
      expect(video.muted).toBe(false);
    } finally {
      window.matchMedia = originalMatchMedia;
      delete HTMLMediaElement.prototype.pause;
    }
  });

  it('does not retry muted playback when a pending play() is interrupted by manual pause or AbortError', async () => {
    let rejectPlay;
    playMock.mockImplementation(() => new Promise((_, reject) => { rejectPlay = reject; }));
    render(<MediaLightbox item={videoItem} onClose={() => {}} />);
    const video = videoEl();
    expect(playMock).toHaveBeenCalledTimes(1);

    fireEvent.pause(video);
    await act(async () => {
      rejectPlay(new DOMException('The play() request was interrupted by a call to pause().', 'AbortError'));
    });
    expect(playMock).toHaveBeenCalledTimes(1);
    expect(video.muted).toBe(false);
  });
});

describe('MediaLightbox overlay portal', () => {
  it('portals the overlay to <body>, escaping a backdrop-filter containing-block ancestor', () => {
    // Mirror a themed gallery: the lightbox is opened from inside a
    // `.bg-port-card` tile, which gains `backdrop-filter` on "glass" themes. A
    // backdrop-filter ancestor becomes the containing block for position:fixed
    // descendants, so an inline overlay would be sized to the card instead of
    // the viewport. The portal has to move it to <body> to escape that trap.
    const { container } = render(
      <div className="bg-port-card border rounded-xl" style={{ backdropFilter: 'blur(22px)' }} data-testid="glass-card">
        <MediaLightbox item={imageItem} onClose={() => {}} />
      </div>
    );

    const dialog = screen.getByRole('dialog');
    expect(dialog.className).toContain('fixed inset-0');
    expect(screen.getByTestId('glass-card').contains(dialog)).toBe(false);
    expect(dialog.parentElement).toBe(document.body);
    // The component's own rendered subtree holds nothing at all.
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });
});

describe('MediaLightbox touch gestures', () => {
  it('keeps native pinch input from navigating the gallery', () => {
    const onPrevious = vi.fn();
    const onNext = vi.fn();
    render(
      <MediaLightbox
        item={imageItem}
        onClose={() => {}}
        onPrevious={onPrevious}
        onNext={onNext}
        hasPrevious
        hasNext
      />
    );

    const surface = screen.getByRole('img').parentElement;
    expect(surface.style.touchAction).toBe('manipulation');

    fireEvent.touchStart(surface, { touches: [{ clientX: 300, clientY: 400 }] });
    fireEvent.touchStart(surface, {
      touches: [
        { clientX: 300, clientY: 400 },
        { clientX: 500, clientY: 400 },
      ],
    });
    fireEvent.touchEnd(surface, {
      touches: [{ clientX: 300, clientY: 400 }],
      changedTouches: [{ clientX: 80, clientY: 400 }],
    });
    fireEvent.touchEnd(surface, {
      touches: [],
      changedTouches: [{ clientX: 80, clientY: 400 }],
    });

    expect(onPrevious).not.toHaveBeenCalled();
    expect(onNext).not.toHaveBeenCalled();
  });

  it('keeps one-finger horizontal swipes for gallery navigation', () => {
    const onNext = vi.fn();
    render(<MediaLightbox item={imageItem} onClose={() => {}} onNext={onNext} hasNext />);

    const surface = screen.getByRole('img').parentElement;
    fireEvent.touchStart(surface, { touches: [{ clientX: 300, clientY: 400 }] });
    fireEvent.touchEnd(surface, {
      touches: [],
      changedTouches: [{ clientX: 80, clientY: 400 }],
    });

    expect(onNext).toHaveBeenCalledTimes(1);
  });
});

describe('MediaLightbox Escape cascade', () => {
  it('exits full screen without closing the lightbox', () => {
    const onClose = vi.fn();
    render(<MediaLightbox item={imageItem} onClose={onClose} />);

    fireEvent.keyDown(screen.getByRole('button', { name: 'Full screen' }), { key: 'f' });
    const exitFullScreen = screen.getByRole('button', { name: 'Exit full screen' });

    fireEvent.keyDown(exitFullScreen, { key: 'Escape' });

    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Full screen' })).toBeTruthy();
  });

  it.each([
    ['Refine Prompt', 'Refine draft'],
    ['Prompt from this', 'Prompt from media draft'],
  ])('isolates shortcuts while %s is open and closes only the top dialog', (triggerName, dialogName) => {
    const onClose = vi.fn();
    const onPrevious = vi.fn();
    const onNext = vi.fn();
    const onAnnotationChange = vi.fn();
    render(<MediaLightbox item={imageItem} onClose={onClose}
      hasPrevious onPrevious={onPrevious} hasNext onNext={onNext}
      onAnnotationChange={onAnnotationChange} />);

    const trigger = selectTool(triggerName);
    expect(screen.getByRole('dialog', { name: dialogName })).toBeTruthy();
    const draft = screen.getByRole('textbox', { name: 'Draft prompt' });
    fireEvent.change(draft, { target: { value: 'unsaved draft' } });
    const action = screen.getByRole('button', { name: 'Prompt action' });
    action.focus();

    for (const key of ['ArrowLeft', 'ArrowRight', 'F', 'S']) {
      fireEvent.keyDown(action, { key });
      fireEvent.keyDown(trigger, { key });
    }

    expect(onPrevious).not.toHaveBeenCalled();
    expect(onNext).not.toHaveBeenCalled();
    expect(onAnnotationChange).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Exit full screen' })).toBeNull();
    expect(draft).toHaveValue('unsaved draft');

    fireEvent.keyDown(action, { key: 'Escape' });

    expect(screen.queryByRole('dialog', { name: dialogName })).toBeNull();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    expect(trigger).toHaveFocus();

    fireEvent.keyDown(trigger, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('respects consumed keys and limits viewer shortcuts to the overlay', () => {
    const onClose = vi.fn();
    const onNext = vi.fn();
    render(<>
      <button type="button">Outside</button>
      <MediaLightbox item={imageItem} onClose={onClose} hasNext onNext={onNext}
        pageActions={<button type="button" onKeyDown={(event) => event.preventDefault()}>Consumes keys</button>} />
    </>);

    const inside = screen.getByRole('button', { name: 'Consumes keys' });
    fireEvent.keyDown(inside, { key: 'Escape' });
    fireEvent.keyDown(inside, { key: 'ArrowRight' });
    const outside = screen.getByText('Outside', { selector: 'button' });
    expect(outside.closest('[inert]')).toHaveAttribute('aria-hidden', 'true');
    fireEvent.keyDown(outside, { key: 'ArrowRight' });
    expect(onClose).not.toHaveBeenCalled();
    expect(onNext).not.toHaveBeenCalled();

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'ArrowRight' });
    expect(onNext).toHaveBeenCalledTimes(1);
  });

  it('swaps the side pane to film look in place and steps back to details without closing', () => {
    const onClose = vi.fn();
    const { rerender } = render(<MediaLightbox item={imageItem} onClose={onClose} hasNext onNext={() => {}} />);

    selectTool('Film look');
    expect(screen.getByTestId('film-look-pane')).toBeTruthy();
    expect(screen.getByTestId('film-look-image')).toBeTruthy();
    expect(screen.getByText(/Image settings/)).not.toBeVisible();
    // One dialog: the look is tuned inside the viewer, not a second modal.
    expect(screen.getAllByRole('dialog')).toHaveLength(1);

    // Prev/next keeps the pane open on the next image.
    rerender(<MediaLightbox item={{ ...imageItem, key: 'image:next.png', filename: 'next.png' }} onClose={onClose} />);
    expect(screen.getByTestId('film-look-pane')).toBeTruthy();

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByTestId('film-look-pane')).toBeNull();
    expect(screen.getByText(/Image settings/)).toBeVisible();
  });

  it('hides the film look pane on a video so no filter runs over playback', () => {
    HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
    const { rerender } = render(<MediaLightbox item={imageItem} onClose={() => {}} />);
    selectTool('Film look');
    rerender(<MediaLightbox item={videoItem} onClose={() => {}} />);
    expect(screen.queryByTestId('film-look-pane')).toBeNull();
    expect(screen.queryByTestId('film-look-image')).toBeNull();
    delete HTMLMediaElement.prototype.play;
  });

  it('rates the item good or bad beside the star, and a tap on the active rating clears it', () => {
    const onAnnotationChange = vi.fn();
    const { rerender } = render(<MediaLightbox item={imageItem} onClose={() => {}} annotation={{}} onAnnotationChange={onAnnotationChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'Bad' }));
    expect(onAnnotationChange).toHaveBeenLastCalledWith({ rating: 'bad' });
    rerender(<MediaLightbox item={imageItem} onClose={() => {}} annotation={{ rating: 'bad' }} onAnnotationChange={onAnnotationChange} />);
    expect(screen.getByRole('button', { name: 'Bad' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Bad' }));
    expect(onAnnotationChange).toHaveBeenLastCalledWith({ rating: null });
    // A page with its own rating store takes the slot instead.
    const onRate = vi.fn();
    rerender(<MediaLightbox item={imageItem} onClose={() => {}} annotation={{ rating: 'bad' }} onAnnotationChange={onAnnotationChange} ratingControl={{ value: 'good', onRate }} />);
    expect(screen.getByRole('button', { name: 'Good' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Bad' }));
    expect(onRate).toHaveBeenCalledWith('bad');
  });

  it('closes the lightbox when Escape is pressed with nothing else open', () => {
    const onClose = vi.fn();
    render(<MediaLightbox item={imageItem} onClose={onClose} />);

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });

    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('MediaLightbox shortcuts after ordinary use', () => {
  // Keys go to the element that has the focus, as they do in the browser.
  const press = (key) => fireEvent.keyDown(document.activeElement, { key });
  const renderViewer = (props = {}) => {
    const calls = { onPrevious: vi.fn(), onNext: vi.fn(), onAnnotationChange: vi.fn() };
    const element = (extra) => <MediaLightbox item={imageItem} onClose={() => {}} hasPrevious hasNext onPromptChange={vi.fn()} {...calls} {...props} {...extra} />;
    const { rerender } = render(element());
    return { ...calls, update: (extra) => rerender(element(extra)) };
  };

  it('enters and leaves full screen again and again, and keeps the arrows and the star working', () => {
    const { onNext, onAnnotationChange } = renderViewer();
    screen.getByRole('button', { name: 'Good' }).focus();
    for (const name of ['Exit full screen', 'Full screen', 'Exit full screen', 'Full screen']) {
      press('f');
      expect(screen.getByRole('button', { name })).toBeInTheDocument();
      press('ArrowRight');
      press('s');
    }
    expect(onNext).toHaveBeenCalledTimes(4);
    expect(onAnnotationChange).toHaveBeenCalledTimes(4);
    press('f');
    press('Escape');
    press('ArrowRight');
    expect(onNext).toHaveBeenCalledTimes(5);
  });

  it('steps on after a rating, a click on the picture, and after Previous goes away at the first item', async () => {
    const user = userEvent.setup();
    const { onNext, onAnnotationChange, update } = renderViewer();
    await user.click(screen.getByRole('button', { name: 'Good' }));
    expect(onAnnotationChange).toHaveBeenLastCalledWith({ rating: 'good' });
    press('ArrowRight');
    await user.click(screen.getByRole('img', { name: imageItem.prompt }));
    press('ArrowRight');
    await user.click(screen.getByText('Image settings'));
    press('ArrowRight');
    screen.getAllByRole('button', { name: 'Previous media' }).forEach((button) => button.focus());
    update({ hasPrevious: false });
    press('ArrowRight');
    expect(onNext).toHaveBeenCalledTimes(4);
  });

  it('leaves the keys to a text field, and Tab leads from the card to its controls in both directions', async () => {
    const user = userEvent.setup();
    const { onNext, onAnnotationChange } = renderViewer({ hasPrevious: false, hasNext: false });
    for (const name of ['Note', 'Prompt']) {
      screen.getByRole('textbox', { name }).focus();
      ['s', 'f', 'ArrowRight'].forEach(press);
    }
    expect(onNext).not.toHaveBeenCalled();
    expect(onAnnotationChange).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Exit full screen' })).toBeNull();
    await user.click(screen.getByRole('img', { name: imageItem.prompt }));
    await user.tab({ shift: true });
    const dialog = screen.getByRole('dialog');
    expect(dialog).toContainElement(document.activeElement);
    await user.tab();
    expect(screen.getAllByRole('button', { name: 'Close' })[0]).toHaveFocus();
  });
});

describe('MediaLightbox Space key', () => {
  let play;
  let pause;
  beforeEach(() => {
    let paused = true;
    // The test DOM has no player.
    play = HTMLMediaElement.prototype.play = vi.fn(() => { paused = false; return Promise.resolve(); });
    pause = HTMLMediaElement.prototype.pause = vi.fn(() => { paused = true; });
    Object.defineProperty(HTMLMediaElement.prototype, 'paused', { configurable: true, get: () => paused });
  });
  afterEach(() => {
    for (const name of ['play', 'pause', 'paused']) delete HTMLMediaElement.prototype[name];
  });

  const items = [0, 1, 2].map((n) => ({ ...videoItem, key: `video:${n}`, id: `${n}`, prompt: `clip ${n}` }));
  function Host({ list = items }) {
    const [index, setIndex] = useState(null);
    return <>
      <button type="button" onClick={() => setIndex(0)}>Open first</button>
      {index !== null && <MediaLightbox item={list[index]} onClose={() => setIndex(null)} onPromptChange={vi.fn()} onAnnotationChange={vi.fn()}
        hasPrevious={index > 0} hasNext={index < list.length - 1} onPrevious={() => setIndex(index - 1)} onNext={() => setIndex(index + 1)} />}
    </>;
  }
  // Keys go to the element that has the focus. userEvent presses a focused button on Space, as the browser does.
  const openViewer = async (props) => {
    const user = userEvent.setup();
    render(<Host {...props} />);
    await user.click(screen.getByRole('button', { name: 'Open first' }));
    return user;
  };
  const shown = () => screen.getByLabelText('Prompt').value;
  const expectToggles = async (user, clip) => {
    pause.mockClear();
    play.mockClear();
    await user.keyboard(' ');
    expect([pause.mock.calls.length, play.mock.calls.length, shown()]).toEqual([1, 0, clip]);
    await user.keyboard(' ');
    expect([pause.mock.calls.length, play.mock.calls.length, shown()]).toEqual([1, 1, clip]);
  };

  it('pauses and plays the video after opening, after the arrow keys and after a click on Next or Previous', async () => {
    const user = await openViewer();
    await expectToggles(user, 'clip 0');
    await user.keyboard('{ArrowRight}');
    await expectToggles(user, 'clip 1');
    await user.click(screen.getAllByRole('button', { name: 'Next media' })[0]);
    await expectToggles(user, 'clip 2');
    await user.click(screen.getAllByRole('button', { name: 'Previous media' })[0]);
    await expectToggles(user, 'clip 1');
    await user.keyboard('{Escape}');
    expect(screen.getByRole('button', { name: 'Open first' })).toHaveFocus();
  });

  it('presses a control reached by Tab, and leaves the native controls and the text fields alone', async () => {
    const user = await openViewer();
    await user.tab();
    expect(screen.getAllByRole('button', { name: 'Next media' })[0]).toHaveFocus();
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    expect(shown()).toBe('clip 2');
    pause.mockClear();
    videoEl().tabIndex = 0;
    videoEl().focus();
    await user.keyboard(' ');
    expect(pause).not.toHaveBeenCalled();
    for (const name of ['Note', 'Prompt']) {
      await user.type(screen.getByRole('textbox', { name }), ' x');
      expect(screen.getByRole('textbox', { name }).value).toMatch(/ x$/);
    }
    expect(pause).not.toHaveBeenCalled();
  });

  it('pauses the video after a click on Full screen and on the star there', async () => {
    const user = await openViewer();
    await user.click(screen.getByRole('button', { name: 'Full screen' }));
    await expectToggles(user, 'clip 0');
    await user.click(screen.getByRole('button', { name: 'Favorite' }));
    await expectToggles(user, 'clip 0');
    expect(screen.getByRole('button', { name: 'Exit full screen' })).toBeInTheDocument();
  });

  it('does nothing on a picture', async () => {
    const user = await openViewer({ list: [imageItem, { ...imageItem, key: 'image:b.png', filename: 'b.png', prompt: 'another' }] });
    await user.keyboard(' ');
    expect(shown()).toBe(imageItem.prompt);
  });
});

it('shows the star in full screen, where S and a click both change it, and only where the host has stars', () => {
  function Host() {
    const [annotation, setAnnotation] = useState(null);
    return <MediaLightbox item={imageItem} onClose={() => {}} annotation={annotation} onAnnotationChange={(patch) => setAnnotation((prior) => ({ ...prior, ...patch }))} />;
  }
  const star = (name) => screen.getByRole('button', { name });
  const { unmount } = render(<Host />);
  expect(screen.getAllByRole('button', { name: 'Favorite' })).toHaveLength(1);
  fireEvent.click(star('Full screen'));
  expect(star('Favorite').querySelector('.fill-current')).toBeNull();
  fireEvent.keyDown(document.activeElement, { key: 's' });
  expect(star('Unfavorite').querySelector('.fill-current')).not.toBeNull();
  fireEvent.click(star('Unfavorite'));
  expect(star('Favorite')).toBeInTheDocument();
  unmount();
  render(<MediaLightbox item={imageItem} onClose={() => {}} />);
  fireEvent.click(star('Full screen'));
  expect(screen.queryByRole('button', { name: 'Favorite' })).toBeNull();
});

describe('MediaLightbox route-changing actions', () => {
  it('closes the preview before Send to Video runs so query cleanup cannot override navigation', () => {
    const calls = [];
    const onClose = vi.fn(() => calls.push('close'));
    const onSendToVideo = vi.fn(() => calls.push('send'));

    render(
      <MediaLightbox
        item={imageItem}
        onClose={onClose}
        onSendToVideo={onSendToVideo}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /send to video/i }));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSendToVideo).toHaveBeenCalledWith(imageItem);
    expect(calls).toEqual(['close', 'send']);
  });
});

// The conditioning promise (#4874) is provenance: a clip whose opening frame was
// GENERATED rather than reproduced has to say so where the render is inspected.
// The Image Strength number alone never carried that distinction.
describe('MediaLightbox — i2v reference provenance (#4874)', () => {
  // jsdom has no HTMLMediaElement.play; the lightbox calls it on mount for a
  // video item, so stub it here the way the playback suite above does.
  beforeEach(() => { HTMLMediaElement.prototype.play = vi.fn(() => Promise.resolve()); });
  afterEach(() => { delete HTMLMediaElement.prototype.play; });

  const videoItem = (raw) => ({
    kind: 'video',
    key: 'video:ref-1',
    id: 'ref-1',
    filename: 'ref-1.mp4',
    downloadUrl: '/data/videos/ref-1.mp4',
    prompt: 'a fox in the rain',
    modelId: 'ltx25_mlx_q8',
    numFrames: 121,
    fps: 24,
    createdAt: '2026-08-23T10:00:00.000Z',
    raw,
  });

  it('shows persisted temporal delivery evidence rather than inferring a window from the model', () => {
    const continuation = { requestedStrategy: 'window', effectiveStrategy: 'window', contextFrames: 17,
      actualHistoryFrames: 12, runtime: 'minimax_h3', backendPin: '0123456789abcdef0123456789abcdef01234567',
      capability: true, unavailableReason: null };
    const { rerender } = render(<MediaLightbox item={videoItem({ continuation })} onClose={() => {}} />);
    const receipt = screen.getByRole('region', { name: 'Continuation receipt' });
    expect(receipt).toHaveTextContent('Requested strategyTemporal window');
    expect(receipt).toHaveTextContent('Effective strategyTemporal window');
    expect(receipt).toHaveTextContent('Admitted context17 frames');
    expect(receipt).toHaveTextContent('Actual history12 frames');
    expect(receipt).toHaveTextContent('Backend runtimeminimax_h3');
    expect(receipt).toHaveTextContent(continuation.backendPin);

    rerender(<MediaLightbox item={videoItem({ continuation: { ...continuation, contextFrames: undefined } })} onClose={() => {}} />);
    expect(receipt).toHaveTextContent('Admitted contextNot recorded');

    rerender(<MediaLightbox item={videoItem({ continuation: { ...continuation, requestedStrategy: 'frame',
      effectiveStrategy: 'frame', contextFrames: 17, actualHistoryFrames: 0 } })} onClose={() => {}} />);
    expect(receipt).toHaveTextContent('Admitted context0 frames');
    expect(receipt).toHaveTextContent('Actual history0 frames');
    expect(receipt).not.toHaveTextContent('Temporal window');

    rerender(<MediaLightbox item={videoItem({})} onClose={() => {}} />);
    expect(screen.queryByRole('region', { name: 'Continuation receipt' })).toBeNull();
  });

  it('names the promise and the strength that delivered it', () => {
    render(<MediaLightbox item={videoItem({ i2vReferenceMode: 'inspire', imageStrength: 0.35 })} onClose={() => {}} />);
    expect(screen.getByText('Reference')).toBeTruthy();
    expect(screen.getByText('Inspire')).toBeTruthy();
    expect(screen.getByText('Image strength')).toBeTruthy();
  });

  it('shows no Reference row for an anchored render, so the row means something', () => {
    render(<MediaLightbox item={videoItem({})} onClose={() => {}} />);
    expect(screen.queryByText('Reference')).toBeNull();
  });
});

describe('MediaLightbox — local image execution provenance', () => {
  it('distinguishes confirmed, degraded, and unknown legacy image execution', () => {
    const { rerender } = render(<MediaLightbox item={{ ...imageItem, executionProvenance: { state: 'confirmed', effectiveDevice: 'cuda', placement: 'cuda+offload' } }} onClose={() => {}} />);
    expect(screen.getByText('Execution')).toBeTruthy();
    expect(screen.getByText('Confirmed · cuda (cuda+offload)')).toBeTruthy();

    rerender(<MediaLightbox item={{ ...imageItem, executionProvenance: { state: 'degraded', requestedDevice: 'mps' } }} onClose={() => {}} />);
    expect(screen.getByText('Degraded · CPU fallback (requested mps)')).toBeTruthy();

    rerender(<MediaLightbox item={imageItem} onClose={() => {}} />);
    expect(screen.getByText('Unknown (legacy runner)')).toBeTruthy();
  });

  it('shows the provenance stored on a normalized gallery record', () => {
    const item = normalizeImage({ filename: 'frame.png', modelId: 'qwen-image-2.1', executionProvenance: { state: 'confirmed', effectiveDevice: 'mps', placement: 'mps' } });
    render(<MediaLightbox item={item} onClose={() => {}} />);
    expect(screen.getByText('Confirmed · mps')).toBeTruthy();
    expect(screen.queryByText('Unknown (legacy runner)')).toBeNull();
  });

  it('does not mistake a malformed marker for confirmed execution', () => {
    render(<MediaLightbox item={{ ...imageItem, executionProvenance: { state: 'malformed' } }} onClose={() => {}} />);
    expect(screen.getByText('Unknown (invalid runner marker)')).toBeTruthy();
  });
});

// Render duration (#5878) — the detail panel is where the number is read
// deliberately ("why did this one take four minutes?"), so it needs both the
// humanized value and the row label, and must not invent a row for a record
// that carries no timing.
describe('MediaLightbox render-time row', () => {
  it('shows a humanized render time beside its label', () => {
    render(<MediaLightbox item={{ ...imageItem, renderMs: 254_000 }} onClose={() => {}} />);
    const label = screen.getByText('Render time');
    expect(label.nextElementSibling).toHaveTextContent('4m 14s');
  });

  it('omits the row entirely when the record was never timed', () => {
    render(<MediaLightbox item={{ ...imageItem, renderMs: null }} onClose={() => {}} />);
    expect(screen.queryByText('Render time')).toBeNull();
  });
});

// A compact gallery row (#8292) holds a prompt preview until the host hydrates
// its record: editing or refining it would treat the truncation as the prompt.
describe('MediaLightbox compact preview item', () => {
  it('withholds prompt editing and refine until the full record arrives, and reports a failed load', () => {
    const onPromptChange = vi.fn();
    const compact = { ...imageItem, compact: true, prompt: 'a cat port…' };
    const { rerender } = render(<MediaLightbox item={compact} onClose={() => {}} onPromptChange={onPromptChange} />);
    expect(screen.queryByLabelText('Prompt')).toBeNull();
    openTools();
    expect(screen.queryByRole('menuitem', { name: 'Refine Prompt' })).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Loading full details');
    rerender(<MediaLightbox item={{ ...compact, detailError: true }} onClose={() => {}} onPromptChange={onPromptChange} />);
    expect(screen.getByRole('alert')).toHaveTextContent('could not be loaded');
    rerender(<MediaLightbox item={imageItem} onClose={() => {}} onPromptChange={onPromptChange} />);
    expect(screen.getByLabelText('Prompt')).toHaveValue('a cat portrait');
    expect(screen.getByRole('menuitem', { name: 'Refine Prompt' })).toBeInTheDocument();
  });
});

 it('saves the current playhead, resets the poster, and offers a sharing copy', async () => {
  HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue();
  const onPosterChange = vi.fn().mockResolvedValue({});
  render(<MediaLightbox item={videoItem} onClose={() => {}} onPosterChange={onPosterChange} />);
  videoEl().currentTime = 12.4;
  const trigger = selectTool('Set or reset poster');
  fireEvent.click(screen.getByRole('button', { name: 'Use this frame as poster' }));
  await waitFor(() => expect(onPosterChange).toHaveBeenCalledWith(videoItem, 12.4));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Reset poster' })).not.toBeDisabled());
  fireEvent.click(screen.getByRole('button', { name: 'Reset poster' }));
  await waitFor(() => expect(onPosterChange).toHaveBeenCalledWith(videoItem, null));
  fireEvent.keyDown(screen.getByRole('button', { name: 'Reset poster' }), { key: 'Escape' });
  expect(trigger).toHaveFocus();
  selectTool('Download for sharing');
  expect(screen.getByRole('button', { name: 'Download for sharing' })).toBeInTheDocument();
});


it('discloses requested and effective user-adapter stages from the saved render report', () => {
  render(<MediaLightbox item={{ ...videoItem, raw: { a2vLoraStageStrengths: [0, 1],
    loraStrategyApplied: { adapters: [
      { role: 'user', name: 'example.safetensors', stages: ['stage-1'], strength: 0 },
      { role: 'user', name: 'example.safetensors', stages: ['stage-2'], strength: 0.7 },
    ] },
  } }} onClose={() => {}} />);
  expect(screen.getByText('motion ×0, detail ×1')).toBeInTheDocument();
  expect(screen.getByText('example.safetensors: stage-1 = 0; example.safetensors: stage-2 = 0.7')).toBeInTheDocument();
});

describe('MediaLightbox note save status', () => {
  const otherImage = { ...imageItem, key: 'image:other.png', filename: 'other.png', previewUrl: '/data/images/other.png', downloadUrl: '/data/images/other.png' };

  it('does not claim to be saving after stepping to an item whose note differs', () => {
    const onAnnotationChange = vi.fn();
    const { rerender } = render(<MediaLightbox item={imageItem} onClose={() => {}} annotation={{ note: 'first note' }} onAnnotationChange={onAnnotationChange} />);
    expect(screen.getByText('Saves automatically')).toBeInTheDocument();
    rerender(<MediaLightbox item={otherImage} onClose={() => {}} annotation={{ note: 'second note' }} onAnnotationChange={onAnnotationChange} />);
    expect(screen.getByDisplayValue('second note')).toBeInTheDocument();
    expect(screen.queryByText('Saving…')).toBeNull();
    expect(screen.getByText('Saves automatically')).toBeInTheDocument();
    expect(onAnnotationChange).not.toHaveBeenCalled();
  });

  it('drops the saving status when an edit is typed back to the saved note', () => {
    render(<MediaLightbox item={imageItem} onClose={() => {}} annotation={{ note: 'kept' }} onAnnotationChange={vi.fn()} />);
    const field = screen.getByDisplayValue('kept');
    fireEvent.change(field, { target: { value: 'kept!' } });
    expect(screen.getByText('Saving…')).toBeInTheDocument();
    fireEvent.change(field, { target: { value: 'kept' } });
    expect(screen.queryByText('Saving…')).toBeNull();
    expect(screen.getByText('Saves automatically')).toBeInTheDocument();
  });

  it('keeps a note whose save failed, also after closing the viewer, and saves it on Retry', async () => {
    vi.useFakeTimers();
    const save = vi.fn().mockResolvedValue({ ok: false });
    const view = () => <MediaLightbox item={imageItem} onClose={() => {}} annotation={{ note: 'old' }} onAnnotationChange={save} />;
    const first = render(view());
    fireEvent.change(screen.getByLabelText('Note'), { target: { value: 'reshoot at dusk' } });
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(save).toHaveBeenCalledExactlyOnceWith({ note: 'reshoot at dusk' });
    expect(screen.getByText('Not saved')).toBeInTheDocument();
    expect(screen.getByLabelText('Note')).toHaveValue('reshoot at dusk');
    first.unmount();

    save.mockClear();
    render(view());
    expect(screen.getByLabelText('Note')).toHaveValue('reshoot at dusk');
    await act(async () => vi.advanceTimersByTimeAsync(600));
    save.mockResolvedValue({ ok: true });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(screen.getByLabelText('Note')).toHaveFocus();
    await act(async () => vi.advanceTimersByTimeAsync(600));
    expect(save).toHaveBeenCalledTimes(2);
    expect(screen.getByText('Saved')).toBeInTheDocument();
    vi.useRealTimers();
  });
});

describe('MediaLightbox delete and hide', () => {
  afterEach(() => { usageIndex.value = {}; });

  it('confirms inline before deleting, and offers nothing without a host handler', () => {
    const onDelete = vi.fn();
    const { unmount } = render(<MemoryRouter><MediaLightbox item={videoItem} onClose={() => {}} onDelete={onDelete} /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.getByText('Delete this video?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(onDelete).toHaveBeenCalledWith(videoItem);
    unmount();
    render(<MemoryRouter><MediaLightbox item={videoItem} onClose={() => {}} /></MemoryRouter>);
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Hide' })).toBeNull();
  });

  it('lists where a used file lives and deletes it anyway with force', () => {
    usageIndex.value = { 'image:frame.png': [
      { source: 'storyboard', label: 'Storyboard', id: 'sb-1', title: 'Example Board', role: 'Panel 3', href: '/storyboards/sb-1/panel/p-3' },
    ] };
    const onDelete = vi.fn();
    render(<MemoryRouter><MediaLightbox item={imageItem} onClose={() => {}} onDelete={onDelete} /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete anyway' }));
    expect(onDelete).toHaveBeenCalledWith(imageItem, { force: true });
  });

  it('hides or unhides through the host handler', () => {
    const onToggleHidden = vi.fn();
    const { rerender } = render(<MemoryRouter><MediaLightbox item={videoItem} onClose={() => {}} onToggleHidden={onToggleHidden} /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Hide' }));
    expect(onToggleHidden).toHaveBeenCalledWith(videoItem);
    rerender(<MemoryRouter><MediaLightbox item={{ ...videoItem, hidden: true }} onClose={() => {}} onToggleHidden={onToggleHidden} /></MemoryRouter>);
    expect(screen.getByRole('button', { name: 'Unhide' })).toBeTruthy();
  });
});

describe('MediaLightbox video source and reference images', () => {
  it('renders clickable gallery thumbnails and non-gallery placeholders for video inputs', () => {
    const onClose = vi.fn();
    const conditionedVideo = {
      ...videoItem,
      raw: {
        ...videoItem.raw,
        sourceImageFile: 'start.png',
        icReferenceNames: ['character.png', 'video-ic-ref-11111111-2222-4333-8444-555555555555.png'],
      },
    };
    render(<MemoryRouter><MediaLightbox item={conditionedVideo} onClose={onClose} /></MemoryRouter>);
    expect(screen.getByRole('region', { name: 'Source and reference images' })).toBeTruthy();
    const startImg = screen.getByAltText('Start frame: start.png');
    expect(startImg).toHaveAttribute('src', '/data/images/start.png');
    expect(startImg.closest('a')).toHaveAttribute('href', '/media/history?preview=image%3Astart.png');
    const refImg = screen.getByAltText('Reference 1: character.png');
    expect(refImg).toHaveAttribute('src', '/data/images/character.png');
    expect(screen.getByText('Uploaded for render')).toBeTruthy();
    expect(screen.getByText('One-off upload')).toBeTruthy();
  });
});

describe('MediaLightbox image edit draft', () => {
  const field = () => screen.getByRole('textbox', { name: 'What should change?' });
  const editButton = () => screen.getByRole('button', { name: 'Edit', exact: true });

  it('drops a sent draft even when the viewer stays open', async () => {
    const onClose = vi.fn();
    render(<MediaLightbox item={imageItem} onClose={onClose} />);
    fireEvent.click(editButton());
    fireEvent.change(field(), { target: { value: 'red coat' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create edit' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Create edit' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    fireEvent.click(editButton());
    expect(field()).toHaveValue('');
  });

  it('keeps the draft through every way of leaving the panel, and starts the next item empty', () => {
    const onClose = vi.fn();
    const item = { ...imageItem, fileSizeBytes: 100 };
    const referenceChoices = [{ kind: 'image', filename: 'rink.png' }];
    const { rerender } = render(<MediaLightbox item={item} imageUpscale onClose={onClose} quickEditReferenceChoices={referenceChoices} />);
    fireEvent.click(editButton());
    expect(field()).toHaveFocus();
    // Only the action row's button is named "Edit"; the form's sends by another name.
    expect(screen.getAllByRole('button', { name: /^edit$/i })).toHaveLength(1);
    fireEvent.change(field(), { target: { value: 'red coat' } });
    fireEvent.change(screen.getByLabelText('Edit with'), { target: { value: 'codex' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add reference' }));
    fireEvent.click(screen.getByRole('button', { name: 'Page image 1' }));

    const leave = [
      () => fireEvent.click(editButton()),
      () => fireEvent.click(screen.getByRole('button', { name: 'Close edit image' })),
      () => fireEvent.keyDown(field(), { key: 'Escape' }),
      () => selectTool('Upscale 2×'),
    ];
    for (const close of leave) {
      close();
      expect(screen.queryByRole('textbox', { name: 'What should change?' })).not.toBeInTheDocument();
      fireEvent.click(editButton());
      expect(field()).toHaveValue('red coat');
      expect(screen.getByLabelText('Edit with')).toHaveValue('codex');
      expect(screen.getByRole('img', { name: 'Reference image 2' })).toBeInTheDocument();
      expect(field()).toHaveFocus();
    }
    expect(onClose).not.toHaveBeenCalled();

    // Film look and full screen cover the pane: Escape closes them first, then the draft is back.
    for (const [cover, uncovered] of [
      [() => selectTool('Film look'), () => expect(screen.queryByTestId('film-look-pane')).not.toBeInTheDocument()],
      [() => fireEvent.click(screen.getByRole('button', { name: 'Full screen' })), () => expect(screen.getByRole('button', { name: 'Full screen' })).toBeInTheDocument()],
    ]) {
      cover();
      expect(screen.queryByRole('textbox', { name: 'What should change?' })).not.toBeInTheDocument();
      fireEvent.keyDown(document.body, { key: 'Escape' });
      uncovered();
      expect(field()).toHaveValue('red coat');
      expect(onClose).not.toHaveBeenCalled();
    }

    rerender(<MediaLightbox item={{ ...item, key: 'image:next.png', filename: 'next.png' }} imageUpscale onClose={onClose} />);
    fireEvent.click(editButton());
    expect(field()).toHaveValue('');
  });
});

describe('MediaLightbox keyboard shortcuts', () => {
  afterEach(() => {
    window.localStorage.removeItem(SINGLE_CHAR_SHORTCUTS_KEY);
  });

  it('ignores Cmd/Ctrl+S and Cmd/Ctrl+F chords so browser shortcuts pass through', () => {
    const onAnnotationChange = vi.fn();
    render(
      <MediaLightbox
        item={imageItem}
        onClose={vi.fn()}
        annotation={{ starred: false }}
        onAnnotationChange={onAnnotationChange}
      />,
    );
    const dialog = screen.getByRole('dialog');

    for (const chord of [
      { key: 's', metaKey: true },
      { key: 's', ctrlKey: true },
      { key: 'f', metaKey: true },
      { key: 'f', ctrlKey: true },
    ]) {
      fireEvent.keyDown(dialog, chord);
    }

    expect(onAnnotationChange).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Full screen' })).toBeInTheDocument();
  });

  it('disables bare f and s when single-character shortcuts are off, while keeping arrows and Escape active', () => {
    window.localStorage.setItem(SINGLE_CHAR_SHORTCUTS_KEY, '0');
    const onAnnotationChange = vi.fn();
    const onPrevious = vi.fn();
    const onNext = vi.fn();
    const onClose = vi.fn();
    render(
      <MediaLightbox
        item={imageItem}
        onClose={onClose}
        onPrevious={onPrevious}
        onNext={onNext}
        hasPrevious
        hasNext
        annotation={{ starred: false }}
        onAnnotationChange={onAnnotationChange}
      />,
    );
    const dialog = screen.getByRole('dialog');

    fireEvent.keyDown(dialog, { key: 's' });
    fireEvent.keyDown(dialog, { key: 'S', shiftKey: true });
    fireEvent.keyDown(dialog, { key: 'f' });
    fireEvent.keyDown(dialog, { key: 'F', shiftKey: true });
    expect(onAnnotationChange).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Full screen' })).toBeInTheDocument();

    fireEvent.keyDown(dialog, { key: 'ArrowLeft' });
    fireEvent.keyDown(dialog, { key: 'ArrowRight' });
    expect(onPrevious).toHaveBeenCalledTimes(1);
    expect(onNext).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

it('gives the switch between an image and its cleaned copy a full touch target', () => {
  const item = normalizeImage({ filename: 'example.png', prompt: 'example' });
  const cleaned = normalizeImage({ filename: 'cleaned.png', prompt: 'example' });
  render(<MemoryRouter><MediaLightbox item={item} onClose={() => {}} onSelectVariant={() => {}}
    variantGroup={{ group: [{ label: 'Original', item }, { label: 'Cleaned', item: cleaned }] }} /></MemoryRouter>);
  for (const name of ['Original', 'Cleaned']) expect(screen.getByRole('button', { name })).toHaveClass('pointer-coarse:min-h-11');
});

describe('MediaLightbox on-demand annotation hydration', () => {
  beforeEach(() => {
    upscaleApi.listMediaAnnotations.mockReset().mockResolvedValue({ annotations: {} });
  });

  it('hydrates full local note and PeerNotes via GET ?keys=<key> and merges live socket updates', async () => {
    const item = normalizeImage({ filename: 'hydrate.png', prompt: 'hydrate test' });
    upscaleApi.listMediaAnnotations.mockResolvedValueOnce({
      annotations: {
        'image:hydrate.png': {
          own: { authorName: 'Local', starred: true, rating: 'good', note: 'Hydrated local note', updatedAt: '2026-01-01T00:00:00Z' },
          others: [{ instanceId: 'peer-1', authorName: 'Alex', starred: true, note: 'Peer feedback here', updatedAt: '2026-01-02T00:00:00Z' }],
        },
      },
    });

    const onAnnotationChange = vi.fn(async () => ({
      ok: true,
      entry: {
        own: { authorName: 'Local', starred: true, rating: 'good', note: 'Updated note', updatedAt: '2026-01-03T00:00:00Z' },
        others: [{ instanceId: 'peer-1', authorName: 'Alex', starred: true, note: 'Peer feedback here', updatedAt: '2026-01-02T00:00:00Z' }],
      },
    }));

    render(
      <MemoryRouter>
        <MediaLightbox
          item={item}
          onClose={() => {}}
          annotation={{ starred: true, rating: 'good', hasNote: true, anyNote: true, updatedAt: '2026-01-01T00:00:00Z' }}
          onAnnotationChange={onAnnotationChange}
        />
      </MemoryRouter>,
    );

    expect(upscaleApi.listMediaAnnotations).toHaveBeenCalledWith({ keys: ['image:hydrate.png'], silent: true });
    await waitFor(() => expect(screen.getByLabelText('Note')).toHaveValue('Hydrated local note'));
    expect(screen.getByText('Peer feedback here')).toBeInTheDocument();
    expect(screen.getByText('Alex')).toBeInTheDocument();

    // Live socket update for the active key merges into PeerNotes immediately.
    act(() => {
      for (const fn of lightboxSocketHandlers.get('media:annotation:updated') ?? []) {
        fn({
          key: 'image:hydrate.png',
          entry: {
            own: { authorName: 'Local', starred: true, rating: 'good', note: 'Hydrated local note', updatedAt: '2026-01-01T00:00:00Z' },
            others: [{ instanceId: 'peer-1', authorName: 'Alex', starred: true, note: 'Live peer update', updatedAt: '2026-01-04T00:00:00Z' }],
          },
        });
      }
    });
    expect(screen.getByText('Live peer update')).toBeInTheDocument();
  });

  it('fences deferred GET responses against newer socket updates and gates saved-note editing while loading', async () => {
    const item = normalizeImage({ filename: 'race.png', prompt: 'race test' });
    let resolveGet;
    upscaleApi.listMediaAnnotations.mockImplementationOnce(() => new Promise((resolve) => { resolveGet = resolve; }));

    render(
      <MemoryRouter>
        <MediaLightbox
          item={item}
          onClose={() => {}}
          annotation={{ starred: true, rating: 'good', hasNote: true, anyNote: true, updatedAt: '2026-01-01T00:00:00Z' }}
          onAnnotationChange={vi.fn()}
        />
      </MemoryRouter>,
    );

    // Saved-note field must not render as an editable blank textbox while hydration is pending.
    expect(screen.queryByRole('textbox', { name: 'Note' })).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent(/loading saved note/i);

    // Newer socket update arrives before the initial GET resolves.
    act(() => {
      for (const fn of lightboxSocketHandlers.get('media:annotation:updated') ?? []) {
        fn({
          key: 'image:race.png',
          entry: {
            own: { authorName: 'Local', starred: true, rating: 'good', note: 'Live own note', updatedAt: '2026-01-02T00:00:00Z' },
            others: [{ instanceId: 'peer-1', authorName: 'Alex', starred: false, note: 'New peer annotation', updatedAt: '2026-01-02T00:00:00Z' }],
          },
        });
      }
    });

    expect(screen.getByLabelText('Note')).toHaveValue('Live own note');
    expect(screen.getByText('New peer annotation')).toBeInTheDocument();

    // Deferred GET resolves with older data -> must NOT overwrite the newer socket state.
    await act(async () => {
      resolveGet({
        annotations: {
          'image:race.png': {
            own: { authorName: 'Local', starred: true, rating: 'good', note: 'Old own note', updatedAt: '2026-01-01T00:00:00Z' },
            others: [{ instanceId: 'peer-1', authorName: 'Alex', starred: false, note: 'Old peer annotation', updatedAt: '2026-01-01T00:00:00Z' }],
          },
        },
      });
    });

    expect(screen.getByLabelText('Note')).toHaveValue('Live own note');
    expect(screen.getByText('New peer annotation')).toBeInTheDocument();
    expect(screen.queryByText('Old peer annotation')).toBeNull();
  });

  it('fences deferred GET responses against socket deletion so cleared notes are not resurrected', async () => {
    const item = normalizeImage({ filename: 'deleted.png', prompt: 'delete race' });
    let resolveGet;
    upscaleApi.listMediaAnnotations.mockImplementationOnce(() => new Promise((resolve) => { resolveGet = resolve; }));

    render(
      <MemoryRouter>
        <MediaLightbox
          item={item}
          onClose={() => {}}
          annotation={{ starred: false, rating: null, hasNote: true, anyNote: true, updatedAt: '2026-01-01T00:00:00Z' }}
          onAnnotationChange={vi.fn()}
        />
      </MemoryRouter>,
    );

    expect(screen.queryByRole('textbox', { name: 'Note' })).toBeNull();

    // Socket broadcasts deletion of the annotation.
    act(() => {
      for (const fn of lightboxSocketHandlers.get('media:annotation:updated') ?? []) {
        fn({ key: 'image:deleted.png', entry: null });
      }
    });

    expect(screen.getByLabelText('Note')).toHaveValue('');

    // Older GET resolves after deletion -> must be ignored.
    await act(async () => {
      resolveGet({
        annotations: {
          'image:deleted.png': {
            own: { authorName: 'Local', starred: false, note: 'Resurrected note', updatedAt: '2026-01-01T00:00:00Z' },
            others: [{ instanceId: 'peer-1', authorName: 'Alex', note: 'Resurrected peer note', updatedAt: '2026-01-01T00:00:00Z' }],
          },
        },
      });
    });

    expect(screen.getByLabelText('Note')).toHaveValue('');
    expect(screen.queryByText('Resurrected peer note')).toBeNull();
  });

  it('shows error and Retry instead of a blank note field when hydration fails, and recovers on retry', async () => {
    const item = normalizeImage({ filename: 'retry.png', prompt: 'retry test' });
    upscaleApi.listMediaAnnotations
      .mockRejectedValueOnce(new Error('network error'))
      .mockResolvedValueOnce({
        annotations: {
          'image:retry.png': {
            own: { authorName: 'Local', starred: true, note: 'Recovered saved note', updatedAt: '2026-01-01T00:00:00Z' },
            others: [],
          },
        },
      });

    render(
      <MemoryRouter>
        <MediaLightbox
          item={item}
          onClose={() => {}}
          annotation={{ starred: true, hasNote: true, anyNote: true, updatedAt: '2026-01-01T00:00:00Z' }}
          onAnnotationChange={vi.fn()}
        />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/could not load saved note/i));
    expect(screen.queryByRole('textbox', { name: 'Note' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByLabelText('Note')).toHaveValue('Recovered saved note'));
  });

  it('reconciles full details on visibility return and fences stale GETs across navigation', async () => {
    let visibility = 'visible';
    const visibilitySpy = vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    const first = normalizeImage({ filename: 'nav-a.png', prompt: 'first' });
    const second = normalizeImage({ filename: 'nav-b.png', prompt: 'second' });
    let resolveFirstGet;
    upscaleApi.listMediaAnnotations
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirstGet = resolve; }))
      .mockResolvedValueOnce({
        annotations: {
          'image:nav-a.png': {
            own: { authorName: 'Local', starred: true, note: 'Fresh after return', updatedAt: '2026-01-02T00:00:00Z' },
            others: [{ instanceId: 'peer-1', authorName: 'Alex', note: 'Peer after return', updatedAt: '2026-01-02T00:00:00Z' }],
          },
        },
      })
      .mockResolvedValueOnce({
        annotations: {
          'image:nav-a.png': {
            own: { authorName: 'Local', starred: true, note: 'Reconciled on visibility', updatedAt: '2026-01-03T00:00:00Z' },
            others: [{ instanceId: 'peer-1', authorName: 'Alex', note: 'Peer reconciled', updatedAt: '2026-01-03T00:00:00Z' }],
          },
        },
      });

    try {
      const summary = { starred: true, hasNote: true, anyNote: true, updatedAt: '2026-01-01T00:00:00Z' };
      const { rerender } = render(
        <MemoryRouter>
          <MediaLightbox item={first} onClose={() => {}} annotation={summary} onAnnotationChange={vi.fn()} />
        </MemoryRouter>,
      );

      // Navigate away to an unannotated item, then back to first -> first GET must be fenced.
      rerender(
        <MemoryRouter>
          <MediaLightbox item={second} onClose={() => {}} annotation={null} onAnnotationChange={vi.fn()} />
        </MemoryRouter>,
      );
      rerender(
        <MemoryRouter>
          <MediaLightbox item={first} onClose={() => {}} annotation={summary} onAnnotationChange={vi.fn()} />
        </MemoryRouter>,
      );

      await waitFor(() => expect(screen.getByLabelText('Note')).toHaveValue('Fresh after return'));
      expect(screen.getByText('Peer after return')).toBeInTheDocument();

      // Now resolve the stale first-visit GET -> must be ignored.
      await act(async () => {
        resolveFirstGet({
          annotations: {
            'image:nav-a.png': {
              own: { authorName: 'Local', starred: true, note: 'Stale first visit', updatedAt: '2026-01-01T00:00:00Z' },
              others: [{ instanceId: 'peer-1', authorName: 'Alex', note: 'Stale peer', updatedAt: '2026-01-01T00:00:00Z' }],
            },
          },
        });
      });
      expect(screen.getByLabelText('Note')).toHaveValue('Fresh after return');
      expect(screen.queryByText('Stale peer')).toBeNull();

      // Tab returns to visible -> reconciles full details without losing ready state.
      visibility = 'hidden';
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      visibility = 'visible';
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      await waitFor(() => expect(screen.getByLabelText('Note')).toHaveValue('Reconciled on visibility'));
      expect(screen.getByText('Peer reconciled')).toBeInTheDocument();
    } finally {
      visibilitySpy.mockRestore();
    }
  });

  it('invalidates cached detail and fences older reconnect GET on same-key summary removal', async () => {
    const item = normalizeImage({ filename: 'reconnect-delete.png', prompt: 'reconnect delete race' });
    let resolveReconnectGet;
    upscaleApi.listMediaAnnotations
      .mockResolvedValueOnce({
        annotations: {
          'image:reconnect-delete.png': {
            own: { authorName: 'Local', starred: true, note: 'Saved before disconnect', updatedAt: '2026-01-01T00:00:00Z' },
            others: [{ instanceId: 'peer-1', authorName: 'Alex', note: 'Peer before disconnect', updatedAt: '2026-01-01T00:00:00Z' }],
          },
        },
      })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveReconnectGet = resolve; }));

    const summary = { starred: true, hasNote: true, anyNote: true, updatedAt: '2026-01-01T00:00:00Z' };
    const { rerender } = render(
      <MemoryRouter>
        <MediaLightbox item={item} onClose={() => {}} annotation={summary} onAnnotationChange={vi.fn()} />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByLabelText('Note')).toHaveValue('Saved before disconnect'));
    expect(screen.getByText('Peer before disconnect')).toBeInTheDocument();

    // Socket reconnect starts a deferred detail reconciliation GET while the ready note is still shown.
    act(() => {
      for (const fn of lightboxSocketHandlers.get('connect') ?? []) {
        fn();
      }
    });
    expect(upscaleApi.listMediaAnnotations).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText('Note')).toHaveValue('Saved before disconnect');

    // Parent summary reconciliation finishes first and reports the annotation was deleted (summary -> null).
    rerender(
      <MemoryRouter>
        <MediaLightbox item={item} onClose={() => {}} annotation={null} onAnnotationChange={vi.fn()} />
      </MemoryRouter>,
    );

    // Old cached detail must be invalidated immediately, not retained indefinitely.
    expect(screen.getByLabelText('Note')).toHaveValue('');
    expect(screen.queryByText('Peer before disconnect')).toBeNull();

    // Deferred reconnect GET resolves with an empty result -> fenced cleanly, note stays empty.
    await act(async () => {
      resolveReconnectGet({ annotations: {} });
    });

    expect(screen.getByLabelText('Note')).toHaveValue('');
    expect(screen.queryByText('Peer before disconnect')).toBeNull();
  });

  it('fences stale nonempty initial GET after same-key parent summary removal so deleted notes are not resurrected', async () => {
    const item = normalizeImage({ filename: 'stale-nonempty-delete.png', prompt: 'stale nonempty delete race' });
    let resolveInitialGet;
    upscaleApi.listMediaAnnotations.mockImplementationOnce(
      () => new Promise((resolve) => { resolveInitialGet = resolve; }),
    );

    const summary = { starred: false, rating: null, hasNote: true, anyNote: true, updatedAt: '2026-01-01T00:00:00Z' };
    const { rerender } = render(
      <MemoryRouter>
        <MediaLightbox item={item} onClose={() => {}} annotation={summary} onAnnotationChange={vi.fn()} />
      </MemoryRouter>,
    );

    expect(upscaleApi.listMediaAnnotations).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('textbox', { name: 'Note' })).toBeNull();

    // Newer parent reconciliation observes removal and rerenders same key with annotation=null.
    rerender(
      <MemoryRouter>
        <MediaLightbox item={item} onClose={() => {}} annotation={null} onAnnotationChange={vi.fn()} />
      </MemoryRouter>,
    );
    expect(screen.getByLabelText('Note')).toHaveValue('');

    // Older deferred initial GET resolves with stale nonempty detail -> must be ignored.
    await act(async () => {
      resolveInitialGet({
        annotations: {
          'image:stale-nonempty-delete.png': {
            own: { authorName: 'Local', starred: false, note: 'Outdated now-deleted note', updatedAt: '2026-01-01T00:00:00Z' },
            others: [{ instanceId: 'peer-1', authorName: 'Alex', note: 'Outdated peer note', updatedAt: '2026-01-01T00:00:00Z' }],
          },
        },
      });
    });

    expect(screen.getByLabelText('Note')).toHaveValue('');
    expect(screen.queryByText('Outdated peer note')).toBeNull();

    // If parent summary later restores on the same key, a fresh keyed GET starts with a new generation.
    upscaleApi.listMediaAnnotations.mockResolvedValueOnce({
      annotations: {
        'image:stale-nonempty-delete.png': {
          own: { authorName: 'Local', starred: false, note: 'Fresh restored note', updatedAt: '2026-01-02T00:00:00Z' },
          others: [],
        },
      },
    });
    rerender(
      <MemoryRouter>
        <MediaLightbox item={item} onClose={() => {}} annotation={summary} onAnnotationChange={vi.fn()} />
      </MemoryRouter>,
    );
    expect(upscaleApi.listMediaAnnotations).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.getByLabelText('Note')).toHaveValue('Fresh restored note'));
  });

  it('reconciles same-key note deletion when star/rating survives without admitting older reconnect GET', async () => {
    const item = normalizeImage({ filename: 'surviving-star-delete.png', prompt: 'surviving star delete' });
    let resolveReconnectGet;
    upscaleApi.listMediaAnnotations
      .mockResolvedValueOnce({
        annotations: {
          'image:surviving-star-delete.png': {
            own: { authorName: 'Local', starred: true, rating: 'good', note: 'Saved before note delete', updatedAt: '2026-01-01T00:00:00Z' },
            others: [{ instanceId: 'peer-1', authorName: 'Alex', note: 'Peer note before delete', updatedAt: '2026-01-01T00:00:00Z' }],
          },
        },
      })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveReconnectGet = resolve; }))
      .mockResolvedValueOnce({
        annotations: {
          'image:surviving-star-delete.png': {
            own: { authorName: 'Local', starred: true, rating: 'good', note: '', updatedAt: '2026-01-02T00:00:00Z' },
            others: [],
          },
        },
      });

    const withNote = { starred: true, rating: 'good', hasNote: true, anyNote: true, updatedAt: '2026-01-01T00:00:00Z' };
    const withoutNote = { starred: true, rating: 'good', hasNote: false, anyNote: false, updatedAt: '2026-01-02T00:00:00Z' };
    const { rerender } = render(
      <MemoryRouter>
        <MediaLightbox item={item} onClose={() => {}} annotation={withNote} onAnnotationChange={vi.fn()} />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByLabelText('Note')).toHaveValue('Saved before note delete'));
    expect(screen.getByText('Peer note before delete')).toBeInTheDocument();

    // Reconnect starts a deferred detail GET while the ready note is still shown.
    act(() => {
      for (const fn of lightboxSocketHandlers.get('connect') ?? []) {
        fn();
      }
    });
    expect(upscaleApi.listMediaAnnotations).toHaveBeenCalledTimes(2);

    // Parent summary reconciliation observes note deletion while star/rating survive.
    rerender(
      <MemoryRouter>
        <MediaLightbox item={item} onClose={() => {}} annotation={withoutNote} onAnnotationChange={vi.fn()} />
      </MemoryRouter>,
    );

    // Cached note and peer note must clear immediately while star and rating remain active.
    expect(screen.getByLabelText('Note')).toHaveValue('');
    expect(screen.queryByText('Peer note before delete')).toBeNull();
    expect(screen.getByRole('button', { name: 'Good' })).toHaveAttribute('aria-pressed', 'true');
    expect(upscaleApi.listMediaAnnotations).toHaveBeenCalledTimes(3);

    // Older reconnect GET resolves with stale pre-deletion detail -> must be rejected.
    await act(async () => {
      resolveReconnectGet({
        annotations: {
          'image:surviving-star-delete.png': {
            own: { authorName: 'Local', starred: true, rating: 'good', note: 'Stale deleted note', updatedAt: '2026-01-01T00:00:00Z' },
            others: [{ instanceId: 'peer-1', authorName: 'Alex', note: 'Stale peer note', updatedAt: '2026-01-01T00:00:00Z' }],
          },
        },
      });
    });

    expect(screen.getByLabelText('Note')).toHaveValue('');
    expect(screen.queryByText('Stale peer note')).toBeNull();
    expect(screen.getByRole('button', { name: 'Good' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('fences older initial GET when note is deleted while star survives and reconciles revision/note-presence changes', async () => {
    const item = normalizeImage({ filename: 'revision-reconcile.png', prompt: 'revision reconcile' });
    let resolveInitialGet;
    let resolveRevisionGet;
    upscaleApi.listMediaAnnotations
      .mockImplementationOnce(() => new Promise((resolve) => { resolveInitialGet = resolve; }))
      .mockResolvedValueOnce({
        annotations: {
          'image:revision-reconcile.png': {
            own: { authorName: 'Local', starred: true, rating: 'good', note: '', updatedAt: '2026-01-02T00:00:00Z' },
            others: [],
          },
        },
      })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRevisionGet = resolve; }))
      .mockResolvedValueOnce({
        annotations: {
          'image:revision-reconcile.png': {
            own: { authorName: 'Local', starred: true, rating: 'good', note: 'Revision v3 note', updatedAt: '2026-01-04T00:00:00Z' },
            others: [],
          },
        },
      });

    const v1 = { starred: true, rating: 'good', hasNote: true, anyNote: true, updatedAt: '2026-01-01T00:00:00Z' };
    const v2Deleted = { starred: true, rating: 'good', hasNote: false, anyNote: false, updatedAt: '2026-01-02T00:00:00Z' };
    const v2Added = { starred: true, rating: 'good', hasNote: true, anyNote: true, updatedAt: '2026-01-03T00:00:00Z' };
    const v3Edited = { starred: true, rating: 'good', hasNote: true, anyNote: true, updatedAt: '2026-01-04T00:00:00Z' };

    const { rerender } = render(
      <MemoryRouter>
        <MediaLightbox item={item} onClose={() => {}} annotation={v1} onAnnotationChange={vi.fn()} />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('textbox', { name: 'Note' })).toBeNull();

    // Note is deleted while star/rating survive before initial GET resolves.
    rerender(
      <MemoryRouter>
        <MediaLightbox item={item} onClose={() => {}} annotation={v2Deleted} onAnnotationChange={vi.fn()} />
      </MemoryRouter>,
    );
    expect(screen.getByLabelText('Note')).toHaveValue('');

    // Older initial GET resolves with stale note -> fenced cleanly.
    await act(async () => {
      resolveInitialGet({
        annotations: {
          'image:revision-reconcile.png': {
            own: { authorName: 'Local', starred: true, rating: 'good', note: 'Outdated deleted note', updatedAt: '2026-01-01T00:00:00Z' },
            others: [{ instanceId: 'peer-1', authorName: 'Alex', note: 'Outdated peer note', updatedAt: '2026-01-01T00:00:00Z' }],
          },
        },
      });
    });
    expect(screen.getByLabelText('Note')).toHaveValue('');
    expect(screen.queryByText('Outdated peer note')).toBeNull();

    // Note reappears (hasNote: false -> true) and starts a deferred GET, then a newer revision arrives.
    rerender(
      <MemoryRouter>
        <MediaLightbox item={item} onClose={() => {}} annotation={v2Added} onAnnotationChange={vi.fn()} />
      </MemoryRouter>,
    );
    expect(screen.queryByRole('textbox', { name: 'Note' })).toBeNull();

    rerender(
      <MemoryRouter>
        <MediaLightbox item={item} onClose={() => {}} annotation={v3Edited} onAnnotationChange={vi.fn()} />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByLabelText('Note')).toHaveValue('Revision v3 note'));

    // Older v2 GET resolves after v3 -> must not overwrite v3.
    await act(async () => {
      resolveRevisionGet({
        annotations: {
          'image:revision-reconcile.png': {
            own: { authorName: 'Local', starred: true, rating: 'good', note: 'Older v2 note', updatedAt: '2026-01-03T00:00:00Z' },
            others: [],
          },
        },
      });
    });
    expect(screen.getByLabelText('Note')).toHaveValue('Revision v3 note');
  });

  it('does not trigger competing detail GETs during local optimistic star/rating saves', async () => {
    const item = normalizeImage({ filename: 'local-star.png', prompt: 'local star' });
    upscaleApi.listMediaAnnotations.mockResolvedValueOnce({
      annotations: {
        'image:local-star.png': {
          own: { authorName: 'Local', starred: false, rating: null, note: 'My kept note', updatedAt: '2026-01-01T00:00:00Z' },
          others: [],
        },
      },
    });

    let resolveSave;
    let rerenderLightbox;
    const onAnnotationChange = vi.fn((patch) => {
      // Simulate parent useMediaAnnotations optimistic summary update with new updatedAt.
      rerenderLightbox(
        <MemoryRouter>
          <MediaLightbox
            item={item}
            onClose={() => {}}
            annotation={{ starred: Boolean(patch.starred), rating: null, hasNote: true, anyNote: true, updatedAt: '2026-01-02T00:00:00.123Z' }}
            onAnnotationChange={onAnnotationChange}
          />
        </MemoryRouter>,
      );
      return new Promise((resolve) => { resolveSave = resolve; });
    });

    const initial = { starred: false, rating: null, hasNote: true, anyNote: true, updatedAt: '2026-01-01T00:00:00Z' };
    const { rerender } = render(
      <MemoryRouter>
        <MediaLightbox item={item} onClose={() => {}} annotation={initial} onAnnotationChange={onAnnotationChange} />
      </MemoryRouter>,
    );
    rerenderLightbox = rerender;

    await waitFor(() => expect(screen.getByLabelText('Note')).toHaveValue('My kept note'));
    expect(upscaleApi.listMediaAnnotations).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Favorite' }));
    // Optimistic update during local save must keep the note visible without firing a competing GET.
    expect(screen.getByLabelText('Note')).toHaveValue('My kept note');
    expect(upscaleApi.listMediaAnnotations).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSave({
        ok: true,
        entry: {
          own: { authorName: 'Local', starred: true, rating: null, note: 'My kept note', updatedAt: '2026-01-02T00:00:01Z' },
          others: [],
        },
      });
    });

    // Parent receives matching server timestamp from socket broadcast -> still no extra GET.
    rerender(
      <MemoryRouter>
        <MediaLightbox
          item={item}
          onClose={() => {}}
          annotation={{ starred: true, rating: null, hasNote: true, anyNote: true, updatedAt: '2026-01-02T00:00:01Z' }}
          onAnnotationChange={onAnnotationChange}
        />
      </MemoryRouter>,
    );
    expect(screen.getByLabelText('Note')).toHaveValue('My kept note');
    expect(upscaleApi.listMediaAnnotations).toHaveBeenCalledTimes(1);
  });
});
