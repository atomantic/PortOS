import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../lib/router/index.js';
import MediaCard, { buildCreateActions } from './MediaCard';
import MediaGalleryTile from './MediaGalleryTile';
import { normalizeImage, normalizeVideo } from './normalize';
import { formatDateTime } from '../../lib/formatters.js';

function openMoreMenu(scope = screen) {
  fireEvent.click(scope.getByRole('button', { name: /^More actions for (video|image)\b/ }));
}

const socketHandlers = new Map();
vi.mock('../../services/socket', () => ({
  default: {
    on: vi.fn((event, fn) => {
      if (!socketHandlers.has(event)) socketHandlers.set(event, new Set());
      socketHandlers.get(event).add(fn);
    }),
    off: vi.fn((event, fn) => {
      socketHandlers.get(event)?.delete(fn);
    }),
  },
}));

function emitAssetArrived(payload) {
  for (const fn of socketHandlers.get('peerSync:asset-arrived') ?? []) fn(payload);
}

const imageItem = {
  kind: 'image',
  key: 'image:late.png',
  filename: 'late.png',
  previewUrl: '/data/images/late.png',
  thumbnailUrl: '/data/image-thumbnails/late.webp',
  downloadUrl: '/data/images/late.png',
  prompt: 'late synced image',
};

beforeEach(() => {
  socketHandlers.clear();
});

it.each([['card', MediaCard], ['gallery tile', MediaGalleryTile]])('marks a hidden item on a %s of a list that shows both', (_name, Tile) => {
  const view = (props) => <Tile item={{ ...imageItem, hidden: true }} showCollectionMenu={false} showMoodBoardMenu={false} {...props} />;
  const { rerender } = render(view({ marksHidden: true }));
  expect(screen.getByRole('img', { name: 'Hidden from Media History' })).toBeInTheDocument();
  rerender(view({ marksHidden: true, item: imageItem }));
  expect(screen.queryByRole('img', { name: 'Hidden from Media History' })).toBeNull();
  rerender(view());
  expect(screen.queryByRole('img', { name: 'Hidden from Media History' })).toBeNull();
});

it.each([['card', MediaCard], ['gallery tile', MediaGalleryTile]])('exposes selection and order on a media %s', (_name, Tile) => {
  const onClick = vi.fn();
  const onPreview = vi.fn();
  const view = (props) => <Tile item={imageItem} showCollectionMenu={false} showMoodBoardMenu={false} {...props} />;
  const { rerender } = render(view({ onClick, selected: false }));
  const tile = screen.getByRole('button', { name: `Select image: ${imageItem.prompt}`, pressed: false });
  expect(tile).toHaveAttribute('type', 'button');

  fireEvent.click(tile);
  expect(onClick).toHaveBeenCalledExactlyOnceWith(imageItem, expect.anything());
  rerender(view({ onClick, selected: true, selectionLabel: 2 }));
  expect(screen.getByRole('button', { name: `Select image: ${imageItem.prompt}`, pressed: true })).toBe(tile);
  expect(tile).toHaveAccessibleDescription('Selection order 2');

  rerender(view({ onPreview }));
  expect(tile).not.toHaveAttribute('aria-pressed');
  expect(tile).not.toHaveAttribute('aria-describedby');
  fireEvent.click(tile);
  expect(onPreview).toHaveBeenCalledExactlyOnceWith(imageItem);
});

it('caps long prompts and trims whitespace in the tile accessible name', () => {
  const longPrompt = `  ${'lantern-lit alley '.repeat(40)}  `;
  const { rerender } = render(<MediaCard item={{ ...imageItem, prompt: longPrompt }} onPreview={vi.fn()} />);
  const name = screen.getByRole('button', { name: /^Preview image: lantern-lit alley/ }).getAttribute('aria-label');
  expect(name.length).toBeLessThanOrEqual(140);
  expect(name).toMatch(/…$/);
  expect(name).not.toMatch(/^\s|\s$/);

  rerender(<MediaCard item={{ ...imageItem, prompt: '   ' }} onPreview={vi.fn()} />);
  expect(screen.getByRole('button', { name: 'Preview image' })).toBeInTheDocument();
});

it('keeps one-shot media picker actions as plain buttons', () => {
  render(<MediaCard item={imageItem} onClick={vi.fn()} hideActions />);
  expect(screen.getByRole('button', { name: `Select image: ${imageItem.prompt}` })).not.toHaveAttribute('aria-pressed');
});

describe('MediaCard', () => {
  it('registers lookup keys when cards mount and releases them as cards leave', () => {
    const release = vi.fn();
    const retainLookups = vi.fn(() => release);
    const view = (item) => <MediaCard item={item} retainLookups={retainLookups} />;
    const { rerender, unmount } = render(view(imageItem));
    expect(retainLookups).toHaveBeenCalledExactlyOnceWith(imageItem.key);

    rerender(view({ ...imageItem, key: 'image:other.png' }));
    expect(release).toHaveBeenCalledTimes(1);
    expect(retainLookups).toHaveBeenLastCalledWith('image:other.png');
    unmount();
    expect(release).toHaveBeenCalledTimes(2);
  });

  it('skips repeated renders when its item and action props are unchanged', () => {
    let promptReads = 0;
    const stableItem = {
      ...imageItem,
      get prompt() {
        promptReads += 1;
        return imageItem.prompt;
      },
    };
    const onPreview = vi.fn();
    const { rerender } = render(
      <MediaCard
        item={stableItem}
        onPreview={onPreview}
        showCollectionMenu={false}
        showMoodBoardMenu={false}
      />
    );

    expect(promptReads).toBe(1);
    rerender(
      <MediaCard
        item={stableItem}
        onPreview={onPreview}
        showCollectionMenu={false}
        showMoodBoardMenu={false}
      />
    );
    expect(promptReads).toBe(1);

    rerender(
      <MediaCard
        item={stableItem}
        onPreview={onPreview}
        selected
        showCollectionMenu={false}
        showMoodBoardMenu={false}
      />
    );
    expect(promptReads).toBe(2);
  });

  it('exposes the rating and note as named badges', () => {
    render(<MediaCard item={imageItem} rating="good" hasNote />);
    expect(screen.getByRole('img', { name: 'Rated good' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'Has note' })).toBeInTheDocument();
  });

  it('uses MediaImage for grid thumbnails so peer-synced assets show and recover from the syncing placeholder', () => {
    render(<MediaCard item={imageItem} showCollectionMenu={false} />);

    expect(screen.getByAltText('late synced image')).toHaveAttribute('src', '/data/image-thumbnails/late.webp');
    fireEvent.error(screen.getByAltText('late synced image'));
    expect(screen.getByAltText('late synced image')).toHaveAttribute('src', '/data/images/late.png');
    fireEvent.error(screen.getByAltText('late synced image'));
    expect(screen.getByText(/Syncing/i)).toBeInTheDocument();

    act(() => {
      emitAssetArrived({ filename: 'late.png', kind: 'image', peerId: 'peer-a' });
    });

    expect(screen.queryByText(/Syncing/i)).not.toBeInTheDocument();
    expect(screen.getByAltText('late synced image').getAttribute('src')).toMatch(
      /^\/data\/image-thumbnails\/late\.webp\?_t=/
    );
  });

  it('previews a hosted video when its poster is unavailable and retries after the video arrives', () => {
    const item = normalizeVideo({ id: 'clip', filename: 'clip.mp4', thumbnail: 'custom-poster.jpg', prompt: 'remote clip' });
    const { container } = render(<MediaCard item={item} showCollectionMenu={false} />);

    // The small poster fails first, then the original poster, before the video preview.
    fireEvent.error(screen.getByAltText('remote clip'));
    expect(screen.getByAltText('remote clip')).toHaveAttribute('src', '/data/video-thumbnails/custom-poster.jpg');
    fireEvent.error(screen.getByAltText('remote clip'));
    const video = container.querySelector('video');
    expect(video).toHaveAttribute('src', '/data/videos/clip.mp4#t=0.001');
    expect(video).toHaveAttribute('preload', 'metadata');
    expect(screen.queryByText(/Syncing/i)).not.toBeInTheDocument();

    fireEvent.error(video);
    expect(screen.getByText(/Syncing/i)).toBeInTheDocument();
    act(() => emitAssetArrived({ filename: 'clip.mp4', kind: 'video' }));
    expect(screen.getByAltText('remote clip')).toHaveAttribute('src', '/data/video-poster-thumbnails/custom-poster.webp?_t=1');
    fireEvent.error(screen.getByAltText('remote clip'));
    fireEvent.error(screen.getByAltText('remote clip'));
    expect(container.querySelector('video')).toHaveAttribute('src', '/data/videos/clip.mp4?_t=1#t=0.001');
  });

  it('previews a video without a poster', () => {
    const item = normalizeVideo({ id: 'clip', filename: 'clip.mp4', prompt: 'remote clip' });
    const { container } = render(<MediaCard item={item} showCollectionMenu={false} />);
    expect(container.querySelector('video')).toHaveAttribute('src', '/data/videos/clip.mp4#t=0.001');
  });

  it('does not request a video for a legacy history row with no filename', () => {
    const item = normalizeVideo({ id: 'legacy', prompt: 'legacy clip' });
    const { container } = render(<MediaCard item={item} showCollectionMenu={false} />);
    expect(container.querySelector('video')).toBeNull();
    expect(screen.queryByText(/Syncing/i)).not.toBeInTheDocument();
  });

  it('arms an inline confirm row before deleting instead of deleting on first click', () => {
    const onDelete = vi.fn();
    render(<MediaCard item={imageItem} onDelete={onDelete} showCollectionMenu={false} showMoodBoardMenu={false} />);

    // First click on Delete in the overflow menu arms confirmation — it must NOT delete yet.
    openMoreMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.getByText('Delete this image?')).toBeInTheDocument();

    // Confirming fires the delete with the item.
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(onDelete).toHaveBeenCalledWith(imageItem);
  });

  it('lists where a used file is used and deletes it only through Delete anyway', () => {
    const onDelete = vi.fn();
    const usages = [
      { source: 'music-video', label: 'Music video', id: 'mv-1', title: 'Example Song', role: 'Shot 4', href: '/music-video/mv-1/scene/s-4' },
      { source: 'catalog', label: 'Casting', id: 'cat-chr-1', title: 'Alice', role: 'Sheet', href: '/casting/cat-chr-1/sheets' },
    ];
    render(<MemoryRouter><MediaCard item={imageItem} onDelete={onDelete} usages={usages} showCollectionMenu={false} showMoodBoardMenu={false} /></MemoryRouter>);

    fireEvent.click(screen.getByRole('button', { name: /Used ×2/ }));
    expect(screen.getByRole('link', { name: 'Music video · Example Song · Shot 4' })).toHaveAttribute('href', '/music-video/mv-1/scene/s-4');

    openMoreMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    expect(screen.getByText(/Used in 2 places/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Delete anyway' }));
    expect(onDelete).toHaveBeenCalledWith(imageItem, { force: true });
  });

  it('lets the user cancel the delete confirmation without deleting', () => {
    const onDelete = vi.fn();
    render(<MediaCard item={imageItem} onDelete={onDelete} showCollectionMenu={false} showMoodBoardMenu={false} />);

    openMoreMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Delete' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.queryByText('Delete this image?')).not.toBeInTheDocument();
    // Action row is restored, so the overflow menu is available again.
    openMoreMenu();
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeInTheDocument();
  });

  it('offers Remix for videos in the overflow menu when the handler is provided', () => {
    const onRemix = vi.fn();
    const videoItem = { ...imageItem, kind: 'video', key: 'video:clip-1', id: 'clip-1', filename: 'clip.mp4' };
    render(
      <MediaCard
        item={videoItem}
        onRemix={onRemix}
        showCollectionMenu={false}
        showMoodBoardMenu={false}
      />
    );

    openMoreMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: /Remix/i }));
    expect(onRemix).toHaveBeenCalledWith(videoItem);
  });

  it('omits Remix for a video that no model made from a prompt, and keeps Continue', () => {
    render(
      <MediaCard
        item={{ ...imageItem, kind: 'video', key: 'video:cut', id: 'cut', filename: 'cut.mp4', prompt: 'Timeline: Example', modelId: 'timeline' }}
        onRemix={vi.fn()}
        onContinue={vi.fn()}
        showCollectionMenu={false}
        showMoodBoardMenu={false}
      />
    );
    expect(screen.getByRole('button', { name: /Continue/ })).toBeInTheDocument();
    openMoreMenu();
    expect(screen.queryByRole('menuitem', { name: /Remix/i })).toBeNull();
  });

  it('omits Remix when no handler is provided — including for videos', () => {
    render(
      <MediaCard
        item={{ ...imageItem, kind: 'video' }}
        showCollectionMenu={false}
        showMoodBoardMenu={false}
      />
    );
    openMoreMenu();
    expect(screen.queryByRole('menuitem', { name: /Remix/i })).toBeNull();
  });

  it('keeps at most three visible actions on the card and groups the rest in the overflow menu', () => {
    const { container } = render(
      <MediaCard
        item={imageItem}
        onRemix={vi.fn()}
        onSendToImage={vi.fn()}
        onSendToVideo={vi.fn()}
        onSendTo3d={vi.fn()}
        onAnnotate={vi.fn()}
        onToggleStar={vi.fn()}
        onDelete={vi.fn()}
        onToggleHidden={vi.fn()}
      />
    );

    // Visible buttons on the card: tile preview + Favorite + Remix + More actions (3 action buttons).
    const cardButtons = within(container).getAllByRole('button');
    const actionButtons = cardButtons.filter((button) => button.getAttribute('aria-label') !== `Preview image: ${imageItem.prompt}`);
    expect(actionButtons).toHaveLength(3);
    expect(screen.getByRole('button', { name: /^Favorite (video|image)\b/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Remix (video|image)\b/ })).toBeInTheDocument();
    const overflowTrigger = screen.getByRole('button', { name: /^More actions for (video|image)\b/ });
    expect(overflowTrigger).toHaveAttribute('aria-haspopup', 'menu');

    // Secondary actions live in grouped sections inside the menu.
    fireEvent.click(overflowTrigger);
    const createGroup = screen.getByRole('group', { name: 'Create' });
    const refGroup = screen.getByRole('group', { name: 'Reference' });
    const fileGroup = screen.getByRole('group', { name: 'File' });
    expect(screen.getAllByRole('separator')).toHaveLength(2);

    expect(within(createGroup).getByRole('menuitem', { name: 'Send to image-to-image' })).toBeInTheDocument();
    expect(within(createGroup).getByRole('menuitem', { name: 'Send to Video' })).toBeInTheDocument();
    expect(within(createGroup).getByRole('menuitem', { name: 'Send to 3D' })).toBeInTheDocument();
    expect(within(createGroup).getByRole('menuitem', { name: 'Annotate image' })).toBeInTheDocument();
    expect(within(refGroup).getByRole('menuitem', { name: 'Copy ID' })).toBeInTheDocument();
    expect(within(refGroup).getByRole('menuitem', { name: 'Copy URL' })).toBeInTheDocument();
    expect(within(fileGroup).getByRole('menuitem', { name: 'Add to collection' })).toBeInTheDocument();
    expect(within(fileGroup).getByRole('menuitem', { name: 'Pin to mood board' })).toBeInTheDocument();
    expect(within(fileGroup).getByRole('menuitem', { name: 'Download' })).toHaveAttribute('download');
    expect(within(fileGroup).getByRole('menuitem', { name: 'Hide' })).toBeInTheDocument();
    expect(within(fileGroup).getByRole('menuitem', { name: 'Delete' })).toHaveClass('text-port-error');
  });

  it('includes Pin to mood board in the menu only when the item can be pinned', () => {
    const item = { ...imageItem, key: `image:${'a'.repeat(257)}`, previewUrl: null };
    const { rerender } = render(<MediaCard item={item} showCollectionMenu={false} />);

    openMoreMenu();
    expect(screen.queryByRole('menuitem', { name: 'Pin to mood board' })).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });

    rerender(<MediaCard item={{ ...item, previewUrl: imageItem.previewUrl }} showCollectionMenu={false} />);
    openMoreMenu();
    expect(screen.getByRole('menuitem', { name: 'Pin to mood board' })).toBeInTheDocument();
  });

  it('offers the image-to-Three.js handoff only when its handler is provided', () => {
    const onSendTo3d = vi.fn();
    const { rerender } = render(
      <MediaCard
        item={imageItem}
        onSendTo3d={onSendTo3d}
        showCollectionMenu={false}
        showMoodBoardMenu={false}
      />
    );

    openMoreMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Send to 3D' }));
    expect(onSendTo3d).toHaveBeenCalledWith(imageItem);

    rerender(
      <MediaCard
        item={{ ...imageItem, kind: 'video' }}
        onSendTo3d={onSendTo3d}
        showCollectionMenu={false}
        showMoodBoardMenu={false}
      />
    );
    openMoreMenu();
    expect(screen.queryByRole('menuitem', { name: 'Send to 3D' })).toBeNull();
  });

  it('keeps every prior image and video action key reachable by mouse and keyboard', async () => {
    const user = userEvent.setup();
    const handlers = {
      onRemix: vi.fn(),
      onSendToImage: vi.fn(),
      onSendToVideo: vi.fn(),
      onSendTo3d: vi.fn(),
      onAnnotate: vi.fn(),
      onContinue: vi.fn(),
      onFinish: vi.fn(),
      onUpscale: vi.fn(),
      onMakeVertical: vi.fn(),
      onToggleStar: vi.fn(),
      onToggleHidden: vi.fn(),
      onDelete: vi.fn(),
    };

    const imageKeys = buildCreateActions(imageItem, false, { ...handlers, onToggleVerticalPicker: vi.fn() }).map((a) => a.key);
    expect(imageKeys).toEqual(['remix', 'i2i', 'video', '3d', 'draw']);

    const videoItem = normalizeVideo({ id: 'clip-1', filename: 'clip.mp4', prompt: 'video clip' });
    const videoKeys = buildCreateActions(videoItem, true, { ...handlers, onToggleVerticalPicker: vi.fn() }).map((a) => a.key);
    expect(videoKeys).toEqual(['continue', 'finish', 'upscale', 'vertical', 'remix']);

    const { container } = render(<MediaCard item={videoItem} {...handlers} />);
    const actionButtons = within(container).getAllByRole('button')
      .filter((button) => button.getAttribute('aria-label') !== `Preview video: ${videoItem.prompt}`);
    expect(actionButtons).toHaveLength(3);
    expect(screen.getByRole('button', { name: /^Continue video\b/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^Favorite (video|image)\b/ })).toBeInTheDocument();

    // Open via keyboard (ArrowDown) and verify every video menu action is present.
    const trigger = screen.getByRole('button', { name: /^More actions for (video|image)\b/ });
    trigger.focus();
    await user.keyboard('{ArrowDown}');
    const menuItems = screen.getAllByRole('menuitem').map((el) => el.textContent.trim());
    expect(menuItems).toEqual([
      'Finish', 'Upscale 2×', 'Make vertical', 'Remix',
      'Copy ID', 'Copy URL',
      'Add to collection', 'Pin to mood board', 'Download', 'Hide', 'Delete',
    ]);
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Finish' }));
    await user.keyboard('{Enter}');
    expect(handlers.onFinish).toHaveBeenCalledWith(videoItem);
  });
});

// Render duration (#5878) — the card is where a user compares "which of these
// backends is actually fast". The chip must be humanized, not raw ms, and must
// disappear entirely for a record that was never timed rather than rendering a
// placeholder or a misleading "0s".
describe('MediaCard render-time chip', () => {
  it('humanizes renderMs', () => {
    render(<MediaCard item={{ ...imageItem, renderMs: 92_000 }} />);
    expect(screen.getByText('1m 32s')).toBeInTheDocument();
    expect(screen.queryByText('92000')).not.toBeInTheDocument();
  });

  it('renders no chip when the record carries no render time', () => {
    const { container } = render(<MediaCard item={{ ...imageItem, renderMs: null }} />);
    expect(container.querySelector('[title^="Render time"]')).toBeNull();
  });
});

describe('low-res video chip', () => {
  // Uniquely catches a sub-720p clip (grok's 480p default, #14491) reading the
  // same as a 720p one in history, and a small still being mislabeled.
  it('flags a video under 720p only', () => {
    const { rerender } = render(<MediaCard item={normalizeVideo({ ...imageItem, id: 'example-clip', width: 720, height: 416 })} />);
    expect(screen.getByText('low-res')).toBeInTheDocument();
    rerender(<MediaCard item={normalizeVideo({ ...imageItem, id: 'example-clip', width: 1280, height: 720 })} />);
    expect(screen.queryByText('low-res')).not.toBeInTheDocument();
    rerender(<MediaCard item={normalizeImage({ ...imageItem, width: 720, height: 416 })} />);
    expect(screen.queryByText('low-res')).not.toBeInTheDocument();
  });
});

describe('what tells two videos apart', () => {
  const chips = (modelId) => {
    const { container } = render(<MediaCard item={normalizeVideo({
      id: 'example', filename: 'example.mp4', prompt: 'Timeline: Example', modelId, numFrames: 3450, fps: 24, createdAt: '2026-01-02T15:04:00.000Z',
    })} />);
    return container.textContent;
  };

  it('is the length and the date for a render of a cut, and the frames for a generated clip', () => {
    const cut = chips('timeline');
    expect(cut).toContain('2:23');
    expect(cut).toContain(formatDateTime('2026-01-02T15:04:00.000Z'));
    expect(cut).not.toContain('3450f');
    const clip = chips('example-model');
    expect(clip).toContain('3450f');
    expect(clip).toContain('24fps');
    expect(clip).not.toContain('2:23');
  });

  it('is when it was made, once, on every kind of card and in the tooltip of a tile', () => {
    const createdAt = '2026-01-02T15:04:00.000Z';
    const date = formatDateTime(createdAt);
    const film = normalizeVideo({ id: 'film', filename: 'film.mp4', modelId: 'timeline', createdAt });
    for (const item of [normalizeImage({ ...imageItem, createdAt }), normalizeVideo({ id: 'clip', filename: 'clip.mp4', createdAt }), film]) {
      const { unmount } = render(<><MediaCard item={item} /><MediaGalleryTile item={item} /></>);
      expect(screen.getAllByText(date)).toHaveLength(1);
      expect(screen.getAllByRole('button', { name: /^Preview/ })[1]).toHaveAttribute('title', `${item.prompt}\n${date}`);
      unmount();
    }
    render(<MediaCard item={normalizeImage(imageItem)} />);
    expect(screen.queryByTitle('Made')).not.toBeInTheDocument();
  });

  it('shows the title and duration on cards and the title on gallery tiles for uploaded videos without frame metadata', () => {
    const shortUpload = normalizeVideo({ id: 'up-short', filename: 'up-short.mp4', title: 'harbor.mp4', durationSec: 2.34, createdAt: '2026-01-02T15:04:00.000Z' });
    const tinyUpload = normalizeVideo({ id: 'up-tiny', filename: 'up-tiny.mp4', title: 'blink.mp4', durationSec: 0.04 });
    const longUpload = normalizeVideo({ id: 'up-long', filename: 'up-long.mp4', title: 'walk.mp4', durationSec: 125 });

    const card = render(<MediaCard item={shortUpload} />);
    expect(card.container.textContent).toContain('harbor.mp4');
    expect(card.container.textContent).toContain('2.3s');
    expect(card.container.textContent).not.toContain('(no prompt)');
    card.unmount();

    const tile = render(<MediaGalleryTile item={shortUpload} />);
    const tileButton = tile.getByRole('button', { name: /^Preview/ });
    expect(tileButton).toHaveAccessibleName('Preview video: harbor.mp4');
    expect(tileButton).toHaveAttribute('title', `harbor.mp4\n${formatDateTime('2026-01-02T15:04:00.000Z')}`);
    tile.unmount();

    const tinyCard = render(<MediaCard item={tinyUpload} />);
    expect(tinyCard.container.textContent).toContain('<0.1s');
    tinyCard.unmount();

    const longCard = render(<MediaCard item={longUpload} />);
    expect(longCard.container.textContent).toContain('2:05');
    longCard.unmount();

    const shortCut = normalizeVideo({ id: 'cut-short', filename: 'cut-short.mp4', prompt: 'Timeline: Short', modelId: 'timeline', durationSec: 0.5 });
    const shortCutCard = render(<MediaCard item={shortCut} />);
    expect(shortCutCard.container.textContent).toContain('0.5s');
    expect(shortCutCard.container.textContent).not.toContain('0:00');
  });
});

describe('shared media-card file size', () => {
  it.each(['image', 'video'])('shows the actual %s file size beside the geometry chips', kind => {
    const normalize = kind === 'image' ? normalizeImage : normalizeVideo;
    render(<MediaCard item={normalize({ ...imageItem, id: 'example-clip', width: 640, height: 480, fps: kind === 'video' ? 24 : undefined, fileSizeBytes: 1572864 })} />);
    expect(screen.getByTitle('Original file size')).toHaveTextContent('1.5 MB');
    expect(screen.getByText('640×480').parentElement).toContainElement(screen.getByTitle('Original file size'));
  });
  it('omits unknown sizes while retaining a measured zero', () => {
    const { rerender } = render(<MediaCard item={imageItem} />);
    expect(screen.queryByTitle('Original file size')).not.toBeInTheDocument();
    rerender(<MediaCard item={{ ...imageItem, fileSizeBytes: 0 }} />);
    expect(screen.getByTitle('Original file size')).toHaveTextContent('0 B');
  });

  // Uniquely catches a pending row that still offers Delete (a second command)
  // or hides where its delete is waiting. Each card is queried in its own container.
  it('shows where a pending delete waits and offers cancel instead of delete', () => {
    const pendingVideo = normalizeVideo({ id: 'v-pending', filename: 'v-pending.mp4', prompt: 'pending clip',
      pendingDelete: { peerId: 'rec-peer', queuedAt: '2026-01-01T00:00:00.000Z' } });
    const plainVideo = normalizeVideo({ id: 'v-plain', filename: 'v-plain.mp4', prompt: 'plain clip' });
    const onDelete = vi.fn();
    const onCancelPendingDelete = vi.fn();
    const props = { onDelete, onCancelPendingDelete, showCollectionMenu: false, showMoodBoardMenu: false };
    const pendingCard = within(render(<MediaCard item={pendingVideo} pendingPeerName="Example Peer" {...props} />).container);
    const plainCard = within(render(<MediaCard item={plainVideo} {...props} />).container);

    expect(pendingCard.getByRole('status')).toHaveTextContent('Delete pending on Example Peer');
    openMoreMenu(pendingCard);
    expect(screen.queryByRole('menuitem', { name: 'Delete' })).toBeNull();
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(pendingCard.getByRole('button', { name: 'Cancel pending delete' }));
    expect(onCancelPendingDelete).toHaveBeenCalledWith(pendingVideo);

    expect(plainCard.queryByRole('status')).toBeNull();
    expect(plainCard.queryByRole('button', { name: 'Cancel pending delete' })).toBeNull();
    openMoreMenu(plainCard);
    expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeInTheDocument();
    expect(onDelete).not.toHaveBeenCalled();
  });

  it('renders verified clean and defect badges when verification metadata is present', () => {
    const verifiedItem = {
      ...imageItem,
      verification: { verdict: 'pass', summary: 'Clean render, all 5 digits verified' },
    };
    const defectItem = {
      ...imageItem,
      verification: { verdict: 'fail', summary: 'Extra finger detected on right hand' },
    };

    const { rerender } = render(<MediaCard item={verifiedItem} />);
    expect(screen.getByText('✓ verified')).toBeInTheDocument();
    expect(screen.getByTitle('Clean render, all 5 digits verified')).toBeInTheDocument();

    rerender(<MediaCard item={defectItem} />);
    expect(screen.getByText('⚠ defect')).toBeInTheDocument();
    expect(screen.getByTitle('Extra finger detected on right hand')).toBeInTheDocument();
  });
});

it('tells the selection click whether Shift was held, and marks no text with it', () => {
  const onClick = vi.fn();
  render(<MediaCard item={imageItem} onClick={onClick} selected={false} />);
  const tile = screen.getByRole('button', { name: /^Select image/ });
  expect(fireEvent.mouseDown(tile, { shiftKey: true })).toBe(false);
  expect(fireEvent.mouseDown(tile)).toBe(true);
  fireEvent.click(tile, { shiftKey: true });
  expect(onClick).toHaveBeenCalledWith(imageItem, expect.objectContaining({ shiftKey: true }));
});

it.each([imageItem, { kind: 'video', id: 'clip-1', key: 'video:clip-1', filename: 'clip.mp4', prompt: '' }])('offers Analyze prompt in the thumbnail card menu for $kind', item => {
  const onAnalyzePrompt = vi.fn();
  const { rerender } = render(<MediaCard item={item} onAnalyzePrompt={onAnalyzePrompt} showCollectionMenu={false} showMoodBoardMenu={false} />);
  openMoreMenu();
  fireEvent.click(screen.getByRole('menuitem', { name: 'Analyze prompt' }));
  expect(onAnalyzePrompt).toHaveBeenCalledExactlyOnceWith(item);
  rerender(<MediaCard item={item} onAnalyzePrompt={onAnalyzePrompt} canAnalyzePrompt={false} showCollectionMenu={false} showMoodBoardMenu={false} />);
  const more = screen.queryByRole('button', { name: /^More actions for (video|image)\b/ });
  if (more) fireEvent.click(more);
  expect(screen.queryByRole('menuitem', { name: 'Analyze prompt' })).not.toBeInTheDocument();
});

it('names each card\'s buttons after its own item, and Favorite the same in both states', () => {
  const card = (prompt, starred) => (
    <MediaCard item={{ key: prompt, kind: 'video', prompt, filename: `${prompt}.mp4`, previewUrl: '/example.jpg' }}
      starred={starred} onToggleStar={vi.fn()} onContinue={vi.fn()} onDelete={vi.fn()} />
  );
  render(<>{card('first clip', true)}{card('second clip', false)}</>);
  for (const verb of ['Favorite', 'Continue', 'More actions for']) {
    expect(screen.getByRole('button', { name: `${verb} video: first clip` })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: `${verb} video: second clip` })).toBeInTheDocument();
  }
  expect(screen.getByRole('button', { name: 'Favorite video: first clip' })).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByRole('button', { name: 'Favorite video: second clip' })).toHaveAttribute('aria-pressed', 'false');
});
