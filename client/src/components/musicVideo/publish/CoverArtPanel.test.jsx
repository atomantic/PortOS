/**
 * Cover art panel: any image in history (or an upload) can be the cover, and a
 * cover finished elsewhere is used as it is, with no second title set on it.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { previewMusicVideoCoverArt, previewMusicVideoCoverDesign } from '../../../services/apiMusicVideo.js';
import CoverArtPanel, { coverArtSources } from './CoverArtPanel.jsx';

// Lettering data (fonts, artist styles) loads from the server; this suite is about the cover's source and lettering switch.
vi.mock('../../../hooks/useMusicVideoCoverLettering.js', () => ({ default: () => ({ fonts: [], styles: [], fontState: 'ready', styleState: 'ready', uploading: false }) }));
vi.mock('../../imageGen/GalleryImagePicker', () => ({
  default: ({ open, onSelect, allowUpload }) => (open ? (
    <button type="button" data-upload={String(allowUpload)} onClick={() => onSelect({ filename: 'history-example.png' })}>Pick history-example</button>
  ) : null),
}));

vi.mock('../../../services/apiMusicVideo.js', async (importOriginal) => ({
  ...await importOriginal(),
  previewMusicVideoCoverDesign: vi.fn(async (_id, body) => ({
    prompt: `Example design prompt${body.direction ? ` + ${body.direction}` : ''}`,
    promptAdditions: [{ id: 'cover-design-facts', label: 'Song facts', text: 'Song title: Example Song' }],
  })),
  previewMusicVideoCoverArt: vi.fn(async (_id, body) => ({
    prompt: `Example cover prompt${body.notes ? ` + ${body.notes}` : ''}`,
    promptAdditions: [{ id: 'cover-art-brief', label: 'Cover photo brief', text: 'Example brief' }],
    referenceImage: { filename: body.reference?.filename || 'sheet.png', source: body.reference ? 'chosen' : 'cast-and-sets', label: body.reference ? 'The current cover image' : 'The Cast & Sets character sheet' },
    needsInitialDesign: true,
  })),
}));

const kit = (over = {}) => ({ composeCover: vi.fn(), designCover: vi.fn(), generateCover: vi.fn(), composing: false, designing: false, requestingImage: false, ...over });
const project = (coverArt = {}) => ({ id: 'mv-1', name: 'Example Song', publishKit: { thumbnails: ['t1.jpg'], coverArt } });

describe('CoverArtPanel', () => {
  it('borders the chosen picture tile and dims a disabled one', () => {
    const release = project({ source: { kind: 'thumbnail', filename: 't1.jpg' } });
    release.publishKit.thumbnails = ['t1.jpg', 't2.jpg'];
    render(<CoverArtPanel project={release} publishKit={kit()} />);
    expect(screen.getByRole('button', { name: 'Make the cover from Video frame 1' })).toHaveClass('border-port-accent', 'disabled:opacity-60');
    expect(screen.getByRole('button', { name: 'Make the cover from Video frame 2' })).toHaveClass('border-transparent', 'disabled:opacity-60');
  });

  it('makes the cover from an image picked in history, with upload offered in the same picker', () => {
    const publishKit = kit();
    render(<CoverArtPanel project={project()} publishKit={publishKit} />);
    fireEvent.click(screen.getByRole('button', { name: /Choose from image history or upload/ }));
    const pick = screen.getByRole('button', { name: 'Pick history-example' });
    expect(pick).toHaveAttribute('data-upload', 'true');
    fireEvent.click(pick);
    expect(publishKit.composeCover).toHaveBeenCalledWith(expect.objectContaining({ source: { kind: 'image', filename: 'history-example.png' }, title: 'Example Song', lettering: true }));
  });

  it('uses a bounded editable title for a long timeline release name', () => {
    const name = 'Example show · S01E01 — Example episode · Opening titles · Final';
    const publishKit = kit();
    const release = { ...project(), name };
    render(<CoverArtPanel project={release} publishKit={publishKit} />);
    const title = screen.getByLabelText('Title on the cover').value;
    expect(name.length).toBeGreaterThan(60);
    expect(title.length).toBeLessThanOrEqual(60);
    expect(title).toBeTruthy();
    expect(screen.getByText(/Artwork title shortened to fit/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Choose from image history or upload/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Pick history-example' }));
    expect(publishKit.composeCover).toHaveBeenCalledWith(expect.objectContaining({ title, lettering: true }));
    expect(release.name).toBe(name);
  });

  it('updates the live character counter and clears the truncation notice on custom edits', () => {
    const name = 'Example show · S01E01 — Example episode · Opening titles · Final';
    render(<CoverArtPanel project={{ ...project(), name }} publishKit={kit()} />);
    const input = screen.getByLabelText('Title on the cover');
    const clamped = input.value;
    expect(screen.getByText(`${clamped.length}/60`)).toBeInTheDocument();
    expect(screen.getByText(/Artwork title shortened to fit/)).toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'Short Cover' } });
    expect(screen.getByText('11/60')).toBeInTheDocument();
    expect(screen.queryByText(/Artwork title shortened to fit/)).toBeNull();

    fireEvent.change(input, { target: { value: clamped } });
    expect(screen.getByText(`${clamped.length}/60`)).toBeInTheDocument();
    expect(screen.getByText(/Artwork title shortened to fit/)).toBeInTheDocument();
  });

  it('does not send hidden title or artist fields for a finished cover from a long release', () => {
    const publishKit = kit();
    render(<CoverArtPanel project={{ ...project({ title: 'x'.repeat(62), lettering: false }), name: 'y'.repeat(62) }} publishKit={publishKit} />);
    fireEvent.click(screen.getByRole('button', { name: /Choose from image history or upload/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Pick history-example' }));
    expect(publishKit.composeCover).toHaveBeenCalledWith({
      source: { kind: 'image', filename: 'history-example.png' }, focusX: 0.5, lettering: false,
    });
  });

  it('uses a finished cover bare: no title or artist fields, and no title needed', () => {
    const publishKit = kit();
    render(<CoverArtPanel project={project({ source: { kind: 'image', filename: 'finished.png' } })} publishKit={publishKit} />);
    fireEvent.change(screen.getByLabelText('Title on the cover'), { target: { value: '' } });
    fireEvent.click(screen.getByLabelText(/Set the title and artist on the image/));
    expect(screen.queryByLabelText('Title on the cover')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Apply to the cover' }));
    expect(publishKit.composeCover).toHaveBeenCalledWith(expect.objectContaining({ lettering: false }));
  });

  it('turns the switch back on when a restyle or a new photo re-letters the cover on the server', () => {
    const publishKit = kit();
    const { rerender } = render(<CoverArtPanel project={project({ source: { kind: 'image', filename: 'finished.png' }, lettering: false })} publishKit={publishKit} />);
    expect(screen.getByLabelText(/Set the title and artist on the image/)).not.toBeChecked();
    rerender(<CoverArtPanel project={project({ source: { kind: 'image', filename: 'finished.png' }, lettering: true })} publishKit={publishKit} />);
    expect(screen.getByLabelText(/Set the title and artist on the image/)).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Apply to the cover' }));
    expect(publishKit.composeCover).toHaveBeenCalledWith(expect.objectContaining({ lettering: true }));
  });

  it('keeps an image picked from history among the sources, marked as the current one', () => {
    const sources = coverArtSources(project({ source: { kind: 'image', filename: 'history-example.png' } }));
    expect(sources[0]).toMatchObject({ kind: 'image', filename: 'history-example.png', label: 'Current cover image' });
  });

  it('shows each picker tile as its small WebP rather than the full original', () => {
    render(<CoverArtPanel project={project({ source: { kind: 'image', filename: 'history-example.png' } })} publishKit={kit()} />);
    const srcs = screen.getAllByRole('button', { name: /^Make the cover from / }).map((b) => b.querySelector('img').getAttribute('src'));
    expect(srcs).toContain('/data/image-thumbnails/history-example.webp');
    expect(srcs).toContain('/data/video-poster-thumbnails/t1.webp');
    expect(srcs.some((s) => /\/data\/images\//.test(s))).toBe(false);
  });

  it('offers every shot still of a 60-shot board, under a Shot stills heading', () => {
    const scenes = Array.from({ length: 60 }, (_, i) => ({ sceneId: `s${i}`, referenceImageId: `still-${i}.png` }));
    render(<CoverArtPanel project={{ ...project({}), scenes }} publishKit={kit()} />);
    expect(screen.getByText('Shot stills')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^Make the cover from Shot / })).toHaveLength(60);
  });

  it('shows the server-composed prompt, its labeled additions and the reference image before Make a new image', async () => {
    render(<CoverArtPanel project={project({ source: { kind: 'image', filename: 'current.png' } })} publishKit={kit()} />);
    fireEvent.click(screen.getByText('What "Make a new image" will send'));
    await waitFor(() => expect(screen.getByRole('button', { name: '+ Cover photo brief' })).toBeTruthy());
    expect(screen.getByText(/Reference image sent: The Cast & Sets character sheet/)).toBeTruthy();
    expect(screen.getByText(/A cover design is drafted first/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show full prompt' }));
    expect(screen.getByText('Example cover prompt')).toBeTruthy();
  });

  it('refreshes the preview when the notes are committed and when the current image becomes the reference', async () => {
    render(<CoverArtPanel project={project({ source: { kind: 'image', filename: 'current.png' } })} publishKit={kit()} />);
    fireEvent.click(screen.getByText('What "Make a new image" will send'));
    await waitFor(() => expect(previewMusicVideoCoverArt).toHaveBeenCalledTimes(1));
    const notes = screen.getByLabelText(/Style direction for this song/);
    fireEvent.change(notes, { target: { value: 'Warmer light' } });
    fireEvent.blur(notes);
    await waitFor(() => expect(previewMusicVideoCoverArt).toHaveBeenLastCalledWith('mv-1', { notes: 'Warmer light' }, { silent: true }));
    fireEvent.click(screen.getByLabelText('Start from the current image'));
    await waitFor(() => expect(previewMusicVideoCoverArt).toHaveBeenLastCalledWith('mv-1', { notes: 'Warmer light', reference: { kind: 'image', filename: 'current.png' } }, { silent: true }));
    await waitFor(() => expect(screen.getByText(/Reference image sent: The current cover image/)).toBeTruthy());
  });

  it('shows the exact Restyle prompt with its labeled additions, refreshed as the direction changes', async () => {
    render(<CoverArtPanel project={project({ design: { layout: 'top-center' } })} publishKit={kit()} />);
    fireEvent.click(screen.getByText('What "Restyle the lettering" will send'));
    expect(await screen.findByRole('button', { name: '+ Song facts' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Adjust the style or the image/), { target: { value: 'Bigger title' } });
    await waitFor(() => expect(previewMusicVideoCoverDesign).toHaveBeenLastCalledWith('mv-1', { direction: 'Bigger title' }, { silent: true }));
    fireEvent.click(screen.getByRole('button', { name: 'Show full prompt' }));
    expect(screen.getByText('Example design prompt + Bigger title')).toBeTruthy();
  });
});
