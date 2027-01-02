import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

// The editor's MouseSensor / TouchSensor activators.
const dndMouseDown = vi.hoisted(() => vi.fn());
const dndTouchStart = vi.hoisted(() => vi.fn());

vi.mock('../../lib/dnd/index.js', async () => {
  const actual = await vi.importActual('../../lib/dnd/index.js');
  return {
    ...actual,
    useSortable: () => ({
      attributes: {},
      listeners: { onMouseDown: dndMouseDown, onTouchStart: dndTouchStart },
      setNodeRef: () => {},
      transform: null,
      transition: null,
      isDragging: false,
    }),
  };
});

import { TimelineBlock, LaneBlock, FloatingLane, BedAudio, AudioRow } from './VideoTimelineLanes';
import { formatDateTime } from '../../lib/formatters';
import { snapStart } from '../../lib/videoTimelineModel';

const clip = { _key: 'clip-key', clipId: 'clip-1', inSec: 0, outSec: 2 };
const clipMeta = { prompt: 'A dramatic sunrise' };

const renderBlock = (props = {}) => {
  const onSelect = vi.fn();
  const onRemove = vi.fn();
  const { unmount } = render(
    <TimelineBlock
      clip={clip}
      clipMeta={clipMeta}
      startSec={0}
      index={0}
      reorderControls={() => null}
      isSelected={false}
      isMissing={false}
      pxPerSec={60}
      onSelect={onSelect}
      onRemove={onRemove}
      {...props}
    />,
  );
  return { onSelect, onRemove, unmount };
};

beforeEach(() => {
  dndMouseDown.mockClear();
  dndTouchStart.mockClear();
});

describe('TimelineBlock — held last frame', () => {
  it('draws a hatched tail sized to the hold and counts it in the block length', () => {
    renderBlock({ clip: { ...clip, outSec: 3, holdSec: 1 } });
    expect(screen.getByTestId('hold-tail')).toHaveStyle({ width: '25%' });
    expect(screen.getByText('4.00s · hold')).toBeInTheDocument();
  });

  it('draws no tail for a clip without a hold', () => {
    renderBlock();
    expect(screen.queryByTestId('hold-tail')).not.toBeInTheDocument();
    expect(screen.getByText('2.00s')).toBeInTheDocument();
  });

  it('exposes aria-pressed state on the selection button', () => {
    const { unmount } = renderBlock({ isSelected: false });
    expect(screen.getByRole('button', { name: /A dramatic sunrise 2.00s/ })).toHaveAttribute('aria-pressed', 'false');
    unmount();

    renderBlock({ isSelected: true });
    expect(screen.getByRole('button', { name: /A dramatic sunrise 2.00s/ })).toHaveAttribute('aria-pressed', 'true');
  });
});

describe('TimelineBlock — a clip of a few pixels', () => {
  it('keeps its true width and place, has no controls on it, and still selects', () => {
    const { onSelect } = renderBlock({ clip: { ...clip, outSec: 0.25 }, startSec: 10, pxPerSec: 20, reorderControls: () => <button type="button">Move</button> });
    const buttons = screen.getAllByRole('button');
    expect(buttons).toHaveLength(1);
    expect(buttons[0].parentElement).toHaveStyle({ left: '200px', width: '5px' });
    fireEvent.click(screen.getByRole('button', { name: /A dramatic sunrise 0.25s/ }));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('clip-key');
  });

  it('is marked when it has an effect, and a switched-off one is none', () => {
    const narrow = (effects) => renderBlock({ clip: { ...clip, outSec: 0.25, ...effects }, pxPerSec: 20 });
    const { unmount } = narrow({ glitches: [{ atSec: 0, style: 'shutter' }] });
    expect(screen.getByTestId('effects-mark')).toBeInTheDocument();
    expect(screen.getByRole('button')).toHaveAccessibleName('A dramatic sunrise 0.25s · effects: Shutter');
    unmount();
    narrow({ glitches: [{ atSec: 0, style: 'shutter', strength: 0 }], cutEffect: { style: 'dissolve', enabled: false }, textEffect: { text: 'One', hidden: true } });
    expect(screen.queryByTestId('effects-mark')).toBeNull();
  });
});

describe('TimelineBlock — remove control', () => {
  it('provides a 44px hit target and a clip-specific accessible label', () => {
    renderBlock();

    const remove = screen.getByRole('button', { name: 'Remove A dramatic sunrise from timeline' });
    expect(remove.className).toContain('min-w-[44px]');
    expect(remove.className).toContain('min-h-[44px]');
    expect(remove.className).toContain('lg:opacity-0');
    expect(remove.className).not.toContain('sm:opacity-0');
    expect(remove).toHaveAttribute('title', 'Remove from timeline');
    // `getAttribute` rather than `.className.baseVal`: an SVG element's className
    // is an SVGAnimatedString only where the environment implements one (#6144).
    expect(remove.querySelector('svg').getAttribute('class')).toContain('w-3 h-3');
  });

  it('removes without starting a drag or selecting the parent timeline block', () => {
    const { onSelect, onRemove } = renderBlock();
    const select = screen.getByRole('button', { name: /A dramatic sunrise 2.00s/ });
    const remove = screen.getByRole('button', { name: 'Remove A dramatic sunrise from timeline' });
    expect(remove.parentElement).toBe(select.parentElement);
    expect(remove.parentElement.closest('button, [role="button"], [role="link"]')).toBeNull();

    fireEvent.mouseDown(remove);
    fireEvent.touchStart(remove);
    fireEvent.click(remove);

    expect(dndMouseDown).not.toHaveBeenCalled();
    expect(dndTouchStart).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
    expect(onRemove).toHaveBeenCalledOnce();
    expect(onRemove).toHaveBeenCalledWith('clip-key');

    fireEvent.mouseDown(select);
    fireEvent.touchStart(select);
    fireEvent.click(select);
    expect(dndMouseDown).toHaveBeenCalledOnce();
    expect(dndTouchStart).toHaveBeenCalledOnce();
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('clip-key');
  });
});

describe('TimelineBlock — heterogeneous segments', () => {
  it('names a still by its prompt, never by its file id, and keeps the file in the tooltip', () => {
    const prompt = 'A lighthouse on a cliff in a storm, painted in heavy oil';
    renderBlock({
      clip: { _key: 'still-key', type: 'still', assetKind: 'images', assetFile: '4fb97a92-plate.png', durationSec: 3 },
      clipMeta: null,
      image: { filename: '4fb97a92-plate.png', prompt },
    });

    expect(screen.getByText('still · 3.00s')).toBeInTheDocument();
    expect(screen.getByText(prompt)).toBeInTheDocument();
    expect(screen.queryByText('4fb97a92-plate.png')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove A lighthouse on a cliff in a storm,… from timeline' })).toBeInTheDocument();
    expect(screen.getByTitle(`${prompt} · still · 3.00s · 4fb97a92-plate.png`)).toBeInTheDocument();
    expect(document.querySelector('img')).toHaveAttribute('src', '/data/image-thumbnails/4fb97a92-plate.webp');
  });

  it('falls back to the file name when the picture record is not loaded', () => {
    renderBlock({ clip: { _key: 'still-key', type: 'still', assetKind: 'images', assetFile: 'plate.png', durationSec: 3 }, clipMeta: null });

    expect(screen.getByText('plate.png')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove plate.png from timeline' })).toBeInTheDocument();
  });

  it('sizes a clip block from its TRIMMED length, not the source length', () => {
    renderBlock({ clip: { _key: 'k', type: 'clip', clipId: 'c', inSec: 1, outSec: 3 }, clipMeta: { prompt: 'A dramatic sunrise' }, pxPerSec: 50 });

    expect(screen.getByText('2.00s')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Remove A dramatic sunrise/ }).closest('div')).toHaveStyle({ width: '100px' });
  });

  it('draws fade ramps proportional to the segment, and none when a fade is zero', () => {
    const { unmount } = renderBlock({ clip: { _key: 'k', type: 'clip', clipId: 'c', inSec: 0, outSec: 4, fadeInSec: 1, fadeOutSec: 0 }, clipMeta: { prompt: 'p' } });

    expect(screen.getByTestId('fade-in-ramp')).toHaveStyle({ width: '25%' });
    expect(screen.queryByTestId('fade-out-ramp')).not.toBeInTheDocument();
    unmount();

    renderBlock({ clip: { _key: 'k', type: 'clip', clipId: 'c', inSec: 0, outSec: 4, fadeInSec: 0, fadeOutSec: 2 }, clipMeta: { prompt: 'p' } });
    expect(screen.getByTestId('fade-out-ramp')).toHaveStyle({ width: '50%' });
  });
});

describe('LaneBlock — free-floating overlay/bed placement', () => {
  const entry = { _key: 'ov-1', startSec: 2, durationSec: 3 };

  it('positions and sizes itself in project time at the current zoom', () => {
    render(
      <LaneBlock entry={entry} label="logo.png" tone="" isSelected={false} isMissing={false} pxPerSec={40} onSelect={vi.fn()} onRemove={vi.fn()} />,
    );

    const block = screen.getByText('logo.png').closest('div');
    expect(block).toHaveStyle({ left: '80px', width: '120px' });
  });

  it('flags a missing source instead of showing a label that resolves to nothing', () => {
    render(
      <LaneBlock entry={entry} label="gone.png" tone="" isSelected={false} isMissing onSelect={vi.fn()} pxPerSec={40} onRemove={vi.fn()} />,
    );
    expect(screen.getByText('(missing)')).toBeInTheDocument();
    expect(screen.queryByText('gone.png')).not.toBeInTheDocument();
  });

  it('provides an independent 44px remove control on a normal-width block', async () => {
    const onSelect = vi.fn();
    const onRemove = vi.fn();
    render(
      <LaneBlock entry={entry} label="logo.png" tone="" isSelected={false} isMissing={false} pxPerSec={40} onSelect={onSelect} onRemove={onRemove} />,
    );

    const select = screen.getByRole('button', { name: 'logo.png' });
    const remove = screen.getByRole('button', { name: 'Remove logo.png from timeline' });
    expect(remove.parentElement).toBe(select.parentElement);
    expect(remove.parentElement.closest('button, [role="button"], [role="link"]')).toBeNull();
    expect(remove.className).toContain('min-w-[44px]');
    expect(remove.className).toContain('min-h-[44px]');

    const user = userEvent.setup();
    remove.focus();
    await user.keyboard('{Enter}');

    expect(onSelect).not.toHaveBeenCalled();
    expect(onRemove).toHaveBeenCalledOnce();
    expect(onRemove).toHaveBeenCalledWith('ov-1');

    select.focus();
    await user.keyboard('[Space]');
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('ov-1');
  });

  it('keeps compact entries selectable without turning the block into a delete target', () => {
    const compactEntry = { ...entry, durationSec: 0 };
    const onSelect = vi.fn();
    const onRemove = vi.fn();
    const { rerender } = render(
      <LaneBlock entry={compactEntry} label="logo.png" tone="" isSelected={false} isMissing={false} pxPerSec={40} onSelect={onSelect} onRemove={onRemove} />,
    );

    const block = screen.getByText('logo.png').closest('div');
    expect(block).toHaveStyle({ width: '28px' });
    expect(screen.queryByRole('button', { name: 'Remove logo.png from timeline' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'logo.png' }));
    expect(onSelect).toHaveBeenCalledWith('ov-1');

    rerender(
      <LaneBlock entry={compactEntry} label="logo.png" tone="" isSelected isMissing={false} pxPerSec={40} onSelect={onSelect} onRemove={onRemove} />,
    );
    expect(screen.queryByRole('button', { name: 'Remove logo.png from timeline' })).not.toBeInTheDocument();

    onSelect.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'logo.png' }));

    expect(onSelect).toHaveBeenCalledWith('ov-1');
    expect(onRemove).not.toHaveBeenCalled();
  });
});

describe('LaneBlock — dragging', () => {
  const setup = (props = {}) => {
    const onMove = vi.fn();
    const onSelect = vi.fn();
    render(
      <LaneBlock
        entry={{ _key: 'ov-1', startSec: 2, durationSec: 3 }} label="logo.png" tone="" isSelected={false} isMissing={false} pxPerSec={100}
        snap={(sec, scale) => snapStart(sec, [0, 4], 6 / scale, 24)} onSelect={onSelect} onMove={onMove} onRemove={vi.fn()} {...props}
      />,
    );
    const button = screen.getByRole('button', { name: 'logo.png' });
    const drag = (dx, init = {}) => {
      fireEvent.pointerDown(button, { pointerId: 1, button: 0, clientX: 300, clientY: 10, ...init });
      fireEvent.pointerMove(button, { pointerId: 1, clientX: 300 + dx, clientY: 10, ...init });
    };
    const release = () => {
      fireEvent.pointerUp(button, { pointerId: 1 });
      fireEvent.click(button, { detail: 1 });
    };
    return { onMove, onSelect, button, drag, release };
  };

  it('moves the start by the dragged distance, to a frame, with one call on release and no click', () => {
    const { onMove, onSelect, button, drag, release } = setup();
    drag(52);
    expect(button.parentElement.style.left).toBe('250px');
    expect(onMove).not.toHaveBeenCalled();
    release();
    expect(onMove).toHaveBeenCalledExactlyOnceWith('ov-1', 2.5);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('snaps within 6 px and never starts before 0', () => {
    const { onMove, drag, release } = setup();
    drag(195);
    release();
    expect(onMove).toHaveBeenLastCalledWith('ov-1', 4);
    drag(-900);
    release();
    expect(onMove).toHaveBeenLastCalledWith('ov-1', 0);
  });

  it('selects on a click that moved less than 4 px', () => {
    const { onMove, onSelect, drag, release } = setup();
    drag(3);
    release();
    expect(onMove).not.toHaveBeenCalled();
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('ov-1');
  });

  it('puts the block back on Escape', () => {
    const { onMove, onSelect, button, drag, release } = setup();
    drag(52);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(button.parentElement.style.left).toBe('200px');
    release();
    expect(onMove).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('leaves a swipe over a block that is not selected to the lanes', () => {
    const { onMove, drag, release, button } = setup();
    drag(52, { pointerType: 'touch' });
    release();
    expect(onMove).not.toHaveBeenCalled();
    expect(button).not.toHaveClass('touch-none');
  });
});

describe('FloatingLane', () => {
  const overlay = (over = {}) => ({ _key: 'ov-1', assetFile: 'logo.png', startSec: 1, durationSec: 2, ...over });

  const renderLane = (props = {}) => render(
    <FloatingLane
      title="Overlays"
      entries={[overlay()]}
      emptyHint="Add an overlay from the Stills tab"
      tone=""
      labelOf={(e) => e.assetFile}
      isMissing={() => false}
      selectedKey={null}
      pxPerSec={40}
      onSelect={vi.fn()}
      onRemove={vi.fn()}
      {...props}
    />,
  );

  // The block's place inside its lane.
  const top = (name) => Number.parseFloat(screen.getByRole('button', { name }).parentElement.style.top);

  it('gives entries that play together a row each, and entries that only touch the same row', () => {
    const at = (assetFile, startSec, durationSec) => overlay({ _key: assetFile, assetFile, startSec, durationSec });
    const onSelect = vi.fn();
    const onRemove = vi.fn();
    renderLane({
      entries: [at('a.png', 0, 10), at('b.png', 0, 10), at('c.png', 9.9999, 5), at('d.png', 20, 5)], onSelect, onRemove,
    });
    expect(top('b.png')).toBeGreaterThan(top('a.png'));
    expect(top('c.png')).toBe(top('a.png'));
    expect(top('d.png')).toBe(top('a.png'));
    for (const name of ['a.png', 'b.png']) {
      fireEvent.click(screen.getByRole('button', { name }));
      expect(onSelect).toHaveBeenLastCalledWith(name);
      fireEvent.click(screen.getByRole('button', { name: `Remove ${name} from timeline` }));
      expect(onRemove).toHaveBeenLastCalledWith(name);
    }
  });

  it('separates two entries whose smallest targets would cover each other', () => {
    renderLane({ entries: [overlay({ durationSec: 0.1 }), overlay({ _key: 'ov-2', assetFile: 'next.png', startSec: 1.1, durationSec: 0.1 })] });
    expect(top('next.png')).toBeGreaterThan(top('logo.png'));
  });

  it('shows the empty hint instead of a bare lane', () => {
    renderLane({ entries: [] });
    expect(screen.getByText('Add an overlay from the Stills tab')).toBeInTheDocument();
  });

  it('marks only the selected block', () => {
    renderLane({ entries: [overlay(), overlay({ _key: 'ov-2', assetFile: 'badge.png' })], selectedKey: 'ov-2' });
    // Match the selected-only fill, not `border-port-accent` — every block
    // carries that as a `hover:` variant.
    const selectedBtn = screen.getByRole('button', { name: 'badge.png' });
    const unselectedBtn = screen.getByRole('button', { name: 'logo.png' });
    expect(selectedBtn).toHaveAttribute('aria-pressed', 'true');
    expect(unselectedBtn).toHaveAttribute('aria-pressed', 'false');
    expect(selectedBtn.firstElementChild.className).toContain('bg-port-accent/20');
    expect(unselectedBtn.firstElementChild.className).not.toContain('bg-port-accent/20');
  });
});

describe('BedAudio — registration is tied to the element lifetime', () => {
  it('registers on mount and pauses + deregisters on unmount', () => {
    const registry = new Map();
    const { unmount, rerender } = render(<BedAudio trackKey="bed-1" src="/data/music/bed.mp3" registry={registry} />);

    const el = registry.get('bed-1');
    expect(el).toBeInstanceOf(HTMLAudioElement);
    const pause = vi.spyOn(el, 'pause');

    // A re-render (which happens every animation frame during playback) must
    // NOT be mistaken for a removal.
    rerender(<BedAudio trackKey="bed-1" src="/data/music/bed.mp3" registry={registry} />);
    expect(registry.get('bed-1')).toBe(el);
    expect(pause).not.toHaveBeenCalled();

    // Removing the bed is what stops it — a detached but still-playing
    // <audio> keeps producing sound in some browsers.
    unmount();
    expect(pause).toHaveBeenCalled();
    expect(registry.has('bed-1')).toBe(false);
  });

  it('renders nothing for an unresolvable asset', () => {
    const registry = new Map();
    const { container } = render(<BedAudio trackKey="bed-1" src={null} registry={registry} />);
    expect(container.querySelector('audio')).toBeNull();
    expect(registry.size).toBe(0);
  });
});

describe('AudioRow', () => {
  const file = { filename: 'music-0000.wav', label: 'music-0000', updatedAt: '2026-01-02T03:04:00.000Z' };

  it('shows when an unnamed file arrived, with the file name only in the tooltip', () => {
    render(<AudioRow track={file} isPlaying={false} onToggleAudition={vi.fn()} onAdd={vi.fn()} />);
    const name = `Audio from ${formatDateTime(file.updatedAt)}`;
    expect(screen.getByText(name)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: `Play ${name}` })).toBeInTheDocument();
    expect(screen.getByText(name).parentElement).toHaveAttribute('title', `${name}\n${file.filename}`);
    expect(screen.getByText(name).parentElement).not.toHaveTextContent('music-0000');
  });

  it('shows the title when the file has one', () => {
    render(<AudioRow track={{ ...file, title: 'Door slam' }} isPlaying={false} onToggleAudition={vi.fn()} onAdd={vi.fn()} />);
    expect(screen.getByText('Door slam')).toBeInTheDocument();
    expect(screen.queryByText(/Audio from/)).toBeNull();
  });
});
