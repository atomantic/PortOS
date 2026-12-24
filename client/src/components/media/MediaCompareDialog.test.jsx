import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('./mediaDetail.js', () => ({ hydrateMediaItem: async (item) => item }));
const { default: MediaCompareDialog } = await import('./MediaCompareDialog.jsx');
const { formatDateTime } = await import('../../lib/formatters.js');

const video = (id, extra = {}) => ({ kind: 'video', key: `video:${id}`, id, downloadUrl: `/data/videos/${id}.mp4`, previewUrl: null,
  prompt: `Clip ${id}`, width: 1280, height: 720, raw: {}, ...extra });
const image = (name, extra = {}) => ({ kind: 'image', key: `image:${name}`, filename: name, previewUrl: `/data/images/${name}`,
  prompt: `Picture ${name}`, width: 512, height: 512, raw: {}, ...extra });

const handlers = () => ({ annotations: {}, onToggleStar: vi.fn(), onRemix: vi.fn(), onOpen: vi.fn(), onClose: vi.fn() });

let played;
beforeEach(() => {
  played = [];
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(function play() { played.push(this.src); return Promise.resolve(); });
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('MediaCompareDialog', () => {
  it('drives both videos from one transport and keeps only the first audible', async () => {
    render(<MediaCompareDialog items={[video('a'), video('b')]} {...handlers()} />);
    const [a, b] = await screen.findAllByLabelText(/video$/);
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Pause' })).toBeTruthy());
    expect(played).toHaveLength(2);
    Object.defineProperty(a, 'duration', { value: 10, configurable: true });
    fireEvent.loadedMetadata(a);
    fireEvent.change(screen.getByLabelText('Scrub'), { target: { value: '4' } });
    expect(a.currentTime).toBe(4);
    expect(b.currentTime).toBe(4);
    expect(a.muted).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Unmute' }));
    expect(a.muted).toBe(false);
    expect(b.muted).toBe(true);
  });

  it('plays the longer video to its end while the shorter one rests on its last frame', async () => {
    render(<MediaCompareDialog items={[video('a'), video('b')]} {...handlers()} />);
    const [a, b] = await screen.findAllByLabelText(/video$/);
    const at = (element, currentTime, duration, ended = false) => Object.defineProperties(element, {
      currentTime: { value: currentTime, configurable: true, writable: true }, duration: { value: duration, configurable: true }, ended: { value: ended, configurable: true },
    });
    at(a, 0, 3); at(b, 0, 8);
    fireEvent.loadedMetadata(a);
    fireEvent.loadedMetadata(b);
    const scrub = screen.getByLabelText('Scrub');
    expect(scrub).toBeEnabled();
    expect(scrub.max).toBe('8');
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Pause' }));
    at(a, 3, 3, true); at(b, 5, 8);
    fireEvent.ended(a);
    fireEvent.timeUpdate(b);
    expect(scrub.value).toBe('5');
    played = [];
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    await screen.findByRole('button', { name: 'Pause' });
    expect(played).toEqual([b.src]);
    fireEvent.ended(a);
    expect(screen.getByRole('button', { name: 'Pause' })).toBeTruthy();
    at(b, 8, 8, true);
    fireEvent.ended(b);
    expect(screen.getByRole('button', { name: 'Play' })).toBeTruthy();
  });

  it('plays and pauses with Space from the start and after a click on another control', async () => {
    const user = userEvent.setup();
    const calls = handlers();
    render(<MediaCompareDialog items={[video('a'), video('b')]} {...calls} />);
    await screen.findByRole('button', { name: 'Play' });
    await user.keyboard(' ');
    expect(await screen.findByRole('button', { name: 'Pause' })).toBeInTheDocument();
    expect(calls.onClose).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Unmute' }));
    await user.keyboard(' ');
    expect(screen.getByRole('button', { name: 'Play' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mute' })).toBeInTheDocument();
  });

  it('zooms around the middle of what is in view', async () => {
    render(<MediaCompareDialog items={[image('a.png'), image('b.png')]} {...handlers()} />);
    const [a] = await screen.findAllByRole('img');
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    fireEvent.click(screen.getByRole('button', { name: 'Pan right' }));
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(a.style.transform).toBe('translate(-90px, 0px) scale(2.25)');
  });

  it('cuts the second picture at the divider line at any zoom', async () => {
    render(<MediaCompareDialog items={[image('a.png'), image('b.png')]} {...handlers()} />);
    await screen.findAllByRole('img');
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    fireEvent.click(screen.getByRole('button', { name: 'Swipe divider' }));
    const b = screen.getByAltText('B image');
    // A clip on the zoomed element itself would be zoomed with it.
    expect(b.style.clipPath).toBe('');
    expect(b.parentElement.style.clipPath).toBe('inset(0 0 0 50%)');
    expect(b.parentElement.style.transform).toBe('');
  });

  it('lets a finger scroll the dialog over a picture until it is zoomed', async () => {
    render(<MediaCompareDialog items={[image('a.png'), image('b.png')]} {...handlers()} />);
    const stage = (await screen.findByAltText('A image')).parentElement;
    expect(stage).not.toHaveClass('touch-none');
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(stage).toHaveClass('touch-none');
  });

  it('applies one zoom to both images and offers the swipe divider', async () => {
    render(<MediaCompareDialog items={[image('a.png'), image('b.png')]} {...handlers()} />);
    const [a, b] = await screen.findAllByRole('img');
    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    expect(a.style.transform).toContain('scale(1.5)');
    expect(b.style.transform).toBe(a.style.transform);
    fireEvent.click(screen.getByRole('button', { name: 'Swipe divider' }));
    expect(screen.getByLabelText('Divider')).toBeTruthy();
    expect(screen.getAllByRole('img')[1].parentElement.style.clipPath).toContain('inset(0 0 0 50%)');
  });

  it('offers Remix only on the side a model made from a prompt', async () => {
    render(<MediaCompareDialog items={[video('a', { modelId: 'timeline' }), video('b', { modelId: 'ltx' })]} {...handlers()} />);
    expect(within(await screen.findByRole('region', { name: 'Item A' })).queryByRole('button', { name: 'Remix' })).toBeNull();
    expect(within(screen.getByRole('region', { name: 'Item B' })).getByRole('button', { name: 'Remix' })).toBeInTheDocument();
  });

  it('dates both sides, so two renders of one film can be told apart', async () => {
    const at = ['2026-01-02T15:04:00.000Z', '2026-01-03T15:04:00.000Z'];
    render(<MediaCompareDialog items={[video('a', { createdAt: at[0] }), video('b', { createdAt: at[1] })]} {...handlers()} />);
    expect(await screen.findByRole('region', { name: 'Item A' })).toHaveTextContent(formatDateTime(at[0]));
    expect(screen.getByRole('region', { name: 'Item B' })).toHaveTextContent(formatDateTime(at[1]));
  });

  it('offers Favorite, Remix and Open per side, never Delete', async () => {
    const props = handlers();
    render(<MediaCompareDialog items={[image('a.png'), image('b.png')]} {...props} />);
    const sideB = within(await screen.findByRole('region', { name: 'Item B' }));
    fireEvent.click(sideB.getByRole('button', { name: 'Favorite' }));
    fireEvent.click(sideB.getByRole('button', { name: 'Remix' }));
    fireEvent.click(sideB.getByRole('button', { name: 'Open' }));
    expect(props.onToggleStar).toHaveBeenCalledWith(expect.objectContaining({ key: 'image:b.png' }));
    expect(props.onRemix).toHaveBeenCalledWith(expect.objectContaining({ key: 'image:b.png' }));
    expect(props.onOpen).toHaveBeenCalledWith(expect.objectContaining({ key: 'image:b.png' }));
    expect(screen.queryByRole('button', { name: /delete/i })).toBeNull();
  });

  it('shows directional pan and reset controls when zoomed and pans with single clicks', async () => {
    render(<MediaCompareDialog items={[image('a.png'), image('b.png')]} {...handlers()} />);
    const [a, b] = await screen.findAllByRole('img');

    // Pan controls are hidden at 1x zoom.
    expect(screen.queryByRole('button', { name: 'Pan up' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Zoom in' }));
    const panUp = screen.getByRole('button', { name: 'Pan up' });
    const panDown = screen.getByRole('button', { name: 'Pan down' });
    const panLeft = screen.getByRole('button', { name: 'Pan left' });
    const panRight = screen.getByRole('button', { name: 'Pan right' });
    const resetPan = screen.getByRole('button', { name: 'Reset pan' });

    expect(panUp.className).toContain('min-h-[44px]');
    expect(panUp.className).toContain('min-w-[44px]');
    expect(resetPan).toBeDisabled();

    fireEvent.click(panUp);
    expect(a.style.transform).toContain('translate(0px, 60px)');
    expect(b.style.transform).toBe(a.style.transform);
    expect(resetPan).not.toBeDisabled();

    fireEvent.click(panRight);
    expect(a.style.transform).toContain('translate(-60px, 60px)');

    fireEvent.click(panDown);
    expect(a.style.transform).toContain('translate(-60px, 0px)');

    fireEvent.click(panLeft);
    expect(a.style.transform).toContain('translate(0px, 0px)');

    fireEvent.click(panUp);
    fireEvent.click(resetPan);
    expect(a.style.transform).toContain('translate(0px, 0px) scale(1.5)');
    expect(resetPan).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Reset zoom' }));
    expect(screen.queryByRole('button', { name: 'Pan up' })).toBeNull();
  });
});
