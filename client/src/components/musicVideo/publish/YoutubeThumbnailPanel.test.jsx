/**
 * YouTube thumbnail card: tapping an image makes the thumbnail from it with
 * the title, a shot's still is offered after the video's best frames, and the
 * made thumbnail can join the Test & Compare set until it holds three.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import YoutubeThumbnailPanel, { thumbnailSources } from './YoutubeThumbnailPanel.jsx';
import { coverArtSources } from './CoverArtPanel.jsx';

vi.mock('../../../hooks/useMusicVideoCoverLettering.js', () => ({ default: () => ({ fonts: [], styles: [], fontState: 'ready', styleState: 'ready', uploading: false }) }));
vi.mock('../../imageGen/GalleryImagePicker', () => ({ default: () => null }));
vi.mock('../../../services/apiMusicVideo.js', () => ({
  previewMusicVideoThumbnailPaint: vi.fn(async (_id, { title }) => ({ prompt: `Example brief "${title}"`, promptAdditions: [{ id: 'youtube-thumbnail-brief', label: 'YouTube thumbnail brief', text: `Example brief "${title}"` }] })),
}));
// Unanswered unless a test needs the remembered lettering choice.
const settingsApi = vi.hoisted(() => ({ getSettings: () => new Promise(() => {}) }));
vi.mock('../../../services/apiAppShell.js', () => ({ getSettings: () => settingsApi.getSettings() }));

const hook =(over = {}) => ({ composingThumbnail: false, paintingThumbnail: false, paintThumbnail: vi.fn(), composeThumbnail: vi.fn(), clearThumbnail: vi.fn(), addThumbnailTest: vi.fn(), removeThumbnailTest: vi.fn(), ...over });
const project = (kit = {}) => ({
  id: 'mv-1', name: 'Example Song',
  scenes: [{ sceneId: 's1', referenceImageId: 'still-1.png', sectionLabel: 'Verse 1' }],
  publishKit: { thumbnails: ['best.jpg', 'next.jpg'], thumbnail: 'best.jpg', ...kit },
});

describe('YoutubeThumbnailPanel', () => {
  beforeEach(() => { settingsApi.getSettings = () => new Promise(() => {}); });

  it('offers the best frames first, then shot stills', () => {
    expect(thumbnailSources(project()).map((s) => s.label)).toEqual(['Video frame 1 (best)', 'Video frame 2', 'Shot 1 (Verse 1)']);
    // Look reference pictures are offered for the cover only.
    const withLook = { ...project(), visualSpec: { references: [{ imageId: 'look.png', label: 'Example look' }] } };
    expect(thumbnailSources(withLook).map((s) => s.filename)).not.toContain('look.png');
    expect(coverArtSources(withLook).map((s) => s.filename)).toContain('look.png');
  });

  it('borders the chosen picture tile and dims a disabled one', () => {
    render(<YoutubeThumbnailPanel project={project({ youtubeThumbnail: { source: { kind: 'thumbnail', filename: 'best.jpg' } } })} publishKit={hook()} />);
    expect(screen.getByRole('button', { name: 'Make the thumbnail from Video frame 1 (best)' })).toHaveClass('border-port-accent', 'disabled:opacity-60');
    expect(screen.getByRole('button', { name: 'Make the thumbnail from Video frame 2' })).toHaveClass('border-transparent', 'disabled:opacity-60');
  });

  it('offers every shot still of a 60-shot board, under a Shot stills heading', () => {
    const scenes = Array.from({ length: 60 }, (_, i) => ({ sceneId: `s${i}`, referenceImageId: `still-${i}.png` }));
    render(<YoutubeThumbnailPanel project={{ ...project(), scenes }} publishKit={hook()} />);
    expect(screen.getByText('Shot stills')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^Make the thumbnail from Shot / })).toHaveLength(60);
  });

  it('starts a new release with the lettering choice of the last thumbnail made', async () => {
    settingsApi.getSettings = () => Promise.resolve({ musicVideoPublishing: { thumbnailLettering: false } });
    const k = hook();
    render(<YoutubeThumbnailPanel project={project()} publishKit={k} />);
    await waitFor(() => expect(screen.getByLabelText('Set the title on the image')).not.toBeChecked());
    fireEvent.click(screen.getByRole('button', { name: 'Make the thumbnail from Shot 1 (Verse 1)' }));
    expect(k.composeThumbnail).toHaveBeenCalledWith(expect.objectContaining({ lettering: false }));
  });

  it('sends the choice the box shows when the saved one cannot be read', async () => {
    let fail;
    settingsApi.getSettings = () => new Promise((_resolve, reject) => { fail = reject; });
    const k = hook();
    render(<YoutubeThumbnailPanel project={project()} publishKit={k} />);
    const box = screen.getByLabelText('Set the title on the image');
    const tile = screen.getByRole('button', { name: 'Make the thumbnail from Shot 1 (Verse 1)' });
    expect(box).toBeDisabled();
    expect(tile).toBeDisabled();
    await act(async () => { fail(new Error('offline')); });
    expect(box).toBeEnabled();
    expect(box).toBeChecked();
    fireEvent.click(tile);
    expect(k.composeThumbnail).toHaveBeenCalledWith(expect.objectContaining({ lettering: true }));
  });

  it('makes the thumbnail from a tapped shot still, with the title', async () => {
    settingsApi.getSettings = () => Promise.resolve({});
    const k = hook();
    render(<YoutubeThumbnailPanel project={project()} publishKit={k} />);
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Make the thumbnail from Shot 1 (Verse 1)' }));
    expect(k.composeThumbnail).toHaveBeenCalledWith(expect.objectContaining({ source: { kind: 'image', filename: 'still-1.png' }, title: 'Example Song', lettering: true }));
  });

  it('uses bounded lettering for composition and painting without changing the release name', async () => {
    const k = hook();
    const name = 'Example show · S01E01 — Example episode · Opening titles · Final';
    const made = { filename: 'yt-1.jpg', source: { kind: 'thumbnail', filename: 'best.jpg' }, lettering: true };
    const release = { ...project({ youtubeThumbnail: made }), name };
    render(<YoutubeThumbnailPanel project={release} publishKit={k} />);
    fireEvent.click(screen.getByRole('button', { name: /YouTube thumbnail/ }));
    const title = screen.getByLabelText(/Title on the thumbnail/).value;
    expect(name.length).toBeGreaterThan(60);
    expect(title.length).toBeLessThanOrEqual(60);
    fireEvent.click(screen.getByRole('button', { name: /Make the thumbnail from Shot 1/ }));
    expect(k.composeThumbnail).toHaveBeenCalledWith(expect.objectContaining({ title, lettering: true }));
    fireEvent.click(screen.getByText('Paint the title with the image model'));
    await waitFor(() => expect(screen.getByRole('button', { name: '+ YouTube thumbnail brief' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /Paint the title into this image/ }));
    expect(k.paintThumbnail).toHaveBeenCalledWith(expect.objectContaining({ title }));
    expect(release.name).toBe(name);
  });

  it('keeps A/B testing enabled on load for long release names, updates counter and notices on edit, and explains dirty A/B lock', () => {
    const k = hook();
    const name = 'Example show · S01E01 — Example episode · Opening titles · Final';
    const made = { filename: 'yt-1.jpg', source: { kind: 'thumbnail', filename: 'best.jpg' }, lettering: true };
    render(<YoutubeThumbnailPanel project={{ ...project({ youtubeThumbnail: made }), name }} publishKit={k} />);
    fireEvent.click(screen.getByRole('button', { name: /YouTube thumbnail/ }));
    const input = screen.getByLabelText(/Title on the thumbnail/);
    const clamped = input.value;
    expect(clamped.length).toBeLessThanOrEqual(60);
    expect(screen.getByText(`${clamped.length}/60`)).toBeInTheDocument();
    expect(screen.getByText(/Artwork title shortened to fit/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add this one to the test' })).toBeEnabled();
    expect(screen.queryByText(/Apply your thumbnail changes before adding/)).toBeNull();

    fireEvent.change(input, { target: { value: 'Short Title' } });
    expect(screen.getByText('11/60')).toBeInTheDocument();
    expect(screen.queryByText(/Artwork title shortened to fit/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Add this one to the test' })).toBeDisabled();
    expect(screen.getByText(/Apply your thumbnail changes before adding/)).toBeInTheDocument();

    fireEvent.change(input, { target: { value: clamped } });
    expect(screen.getByText(`${clamped.length}/60`)).toBeInTheDocument();
    expect(screen.getByText(/Artwork title shortened to fit/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add this one to the test' })).toBeEnabled();
    expect(screen.queryByText(/Apply your thumbnail changes before adding/)).toBeNull();
  });

  it('omits hidden title when composing an already lettered thumbnail', () => {
    const k = hook();
    render(<YoutubeThumbnailPanel project={{ ...project({ youtubeThumbnail: { title: 'x'.repeat(62), lettering: false } }), name: 'y'.repeat(62) }} publishKit={k} />);
    fireEvent.click(screen.getByRole('button', { name: /Make the thumbnail from Shot 1/ }));
    expect(k.composeThumbnail).toHaveBeenCalledWith({
      source: { kind: 'image', filename: 'still-1.png' }, focusX: 0.5, focusY: 0.5, lettering: false,
    });
  });

  it('adds the made thumbnail to the A/B test until it holds three', () => {
    const k = hook();
    const made = { filename: 'yt-2.jpg', source: { kind: 'thumbnail', filename: 'best.jpg' }, title: 'Example Song', focusX: 0.5, focusY: 0.5, lettering: true };
    const { rerender } = render(<YoutubeThumbnailPanel project={project({ youtubeThumbnail: made, youtubeThumbnailTests: [{ filename: 'yt-1.jpg' }] })} publishKit={k} />);
    fireEvent.click(screen.getByRole('button', { name: /YouTube thumbnail/ })); // a made thumbnail folds the card
    fireEvent.click(screen.getByRole('button', { name: 'Add this one to the test' }));
    expect(k.addThumbnailTest).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove test thumbnail 1' }));
    expect(k.removeThumbnailTest).toHaveBeenCalledWith('yt-1.jpg');
    rerender(<YoutubeThumbnailPanel project={project({ youtubeThumbnail: made, youtubeThumbnailTests: [{ filename: 'a.jpg' }, { filename: 'b.jpg' }, { filename: 'c.jpg' }] })} publishKit={k} />);
    expect(screen.getByRole('button', { name: 'Add this one to the test' })).toBeDisabled();
  });

  it('paints the title into the picked image, showing the brief it adds before the send', async () => {
    const k = hook();
    const made = { filename: 'yt-1.jpg', source: { kind: 'thumbnail', filename: 'best.jpg' }, title: 'Example Song', lettering: true };
    render(<YoutubeThumbnailPanel project={project({ youtubeThumbnail: made })} publishKit={k} />);
    fireEvent.click(screen.getByRole('button', { name: /YouTube thumbnail/ }));
    fireEvent.click(screen.getByText('Paint the title with the image model'));
    await waitFor(() => expect(screen.getByRole('button', { name: '+ YouTube thumbnail brief' })).toBeTruthy());
    fireEvent.change(screen.getByLabelText('Lettering direction (optional)'), { target: { value: 'chrome letters' } });
    fireEvent.click(screen.getByRole('button', { name: /Paint the title into this image/ }));
    expect(k.paintThumbnail).toHaveBeenCalledWith({ source: { kind: 'thumbnail', filename: 'best.jpg' }, title: 'Example Song', notes: 'chrome letters' });
  });

  it('shows picker tiles as small WebP derivatives', () => {
    render(<YoutubeThumbnailPanel project={project()} publishKit={{}} />);
    const srcs = screen.getAllByRole('button', { name: /^Make the thumbnail from / }).map((b) => b.querySelector('img').getAttribute('src'));
    expect(srcs).toContain('/data/video-poster-thumbnails/best.webp');
    expect(srcs.some((s) => s.endsWith('.jpg'))).toBe(false);
  });

  const openPaint = async (kit, publishKit) => {
    render(<YoutubeThumbnailPanel project={project({ youtubeThumbnail: kit })} publishKit={publishKit} />);
    fireEvent.click(screen.getByRole('button', { name: /YouTube thumbnail/ }));
    fireEvent.click(screen.getByText('Paint the title with the image model'));
    await waitFor(() => expect(screen.getByRole('button', { name: '+ YouTube thumbnail brief' })).toBeTruthy());
  };

  it('disables Paint while the server still reports a live paint', async () => {
    const made = { filename: 'yt-1.jpg', source: { kind: 'thumbnail', filename: 'best.jpg' }, title: 'Example Song', lettering: true, pending: { requestId: 'r1', jobId: 'job-live', mode: 'codex' } };
    await openPaint(made, hook());
    expect(screen.getByRole('button', { name: 'Painting…' })).toBeDisabled();
    expect(screen.getByRole('status').textContent).toContain('Painting on codex');
  });

  it('enables Paint once a restart has cleared the pending paint', async () => {
    const made = { filename: 'yt-1.jpg', source: { kind: 'thumbnail', filename: 'best.jpg' }, title: 'Example Song', lettering: true, pending: null, lastError: 'interrupted by restart' };
    await openPaint(made, hook());
    expect(screen.getByRole('button', { name: 'Paint the title into this image' })).toBeEnabled();
    expect(screen.getByRole('alert').textContent).toBe('interrupted by restart');
  });

  it('disables Paint while the click is still queuing', async () => {
    const made = { filename: 'yt-1.jpg', source: { kind: 'thumbnail', filename: 'best.jpg' }, title: 'Example Song', lettering: true };
    await openPaint(made, hook({ paintingThumbnail: true }));
    expect(screen.getByRole('button', { name: 'Queuing…' })).toBeDisabled();
  });
});
