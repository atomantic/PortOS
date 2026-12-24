import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import VideoTimelineLibrary from './VideoTimelineLibrary';

const tracks = [
  { filename: 'music-1 #.mp3', label: 'music-1', title: 'Morning Walk', artist: 'Studio Band', durationSec: 75 },
  { filename: 'music-2.mp3', label: 'Second file' },
];

function renderLibrary() {
  const addBed = vi.fn();
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});

  function LibraryHarness() {
    const [libraryTab, setLibraryTab] = useState('audio');
    return (
      <VideoTimelineLibrary
        library={{
          libraryTab,
          setLibraryTab,
          addBed,
          musicTracks: tracks,
          clipQuery: '',
          clips: { items: [] },
          imageQuery: '',
          stills: { items: [] },
          musicStatus: { loadFailure: null, pending: false },
        }}
        playheadRef={{ current: 3 }}
        total={10}
      />
    );
  }

  const view = render(<LibraryHarness />);
  return { ...view, addBed, play, pause, audio: view.container.querySelector('audio') };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('Timeline audio library', () => {
  it('pairs each library tab with the active panel when selected', () => {
    renderLibrary();
    const tabs = within(screen.getByRole('tablist', { name: 'Clip library' }));
    for (const [name, content] of [
      ['Audio', 'Morning Walk'],
      ['Clips', 'No clips. Generate some on the Video page.'],
      ['Stills', 'No images. Generate some on the Image page.'],
    ]) {
      fireEvent.click(tabs.getByRole('tab', { name }));
      const tab = tabs.getByRole('tab', { name, selected: true });
      const panel = screen.getByRole('tabpanel', { name });
      expect(tab).toHaveAttribute('aria-controls', panel.id);
      expect(panel).toHaveAttribute('aria-labelledby', tab.id);
      expect(within(panel).getByText(content)).toBeInTheDocument();
      expect(screen.getAllByRole('tabpanel')).toEqual([panel]);
    }
  });

  it('shows track metadata and auditions either row on the same audio element', () => {
    const { audio, container, play, pause } = renderLibrary();
    expect(screen.getByText('Morning Walk').parentElement).toHaveAttribute('title', `Morning Walk\n${tracks[0].filename}`);
    expect(screen.getByText('Studio Band')).toBeVisible();
    expect(screen.getByText('1:15')).toBeVisible();
    expect(screen.getByText('Second file')).toBeVisible();

    const first = screen.getByRole('button', { name: 'Play Morning Walk' });
    expect(first.className).toContain('pointer-coarse:min-h-11');
    expect(first.className).toContain('pointer-coarse:min-w-11');
    fireEvent.click(first);
    expect(audio).toHaveAttribute('src', '/data/music/music-1%20%23.mp3');
    expect(play.mock.instances[0]).toBe(audio);
    pause.mockClear();

    fireEvent.click(screen.getByRole('button', { name: 'Play Second file' }));
    expect(pause.mock.instances[0]).toBe(audio);
    expect(audio).toHaveAttribute('src', '/data/music/music-2.mp3');
    expect(play.mock.instances[1]).toBe(audio);
    expect(container.querySelectorAll('audio')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Play Morning Walk' })).toBeVisible();

    pause.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Pause Second file' }));
    expect(pause.mock.instances[0]).toBe(audio);
    expect(screen.getByRole('button', { name: 'Play Second file' })).toBeVisible();
  });

  it('stops when adding, leaving the Audio tab, and unmounting the library', () => {
    const { audio, container, addBed, pause, unmount } = renderLibrary();
    const start = () => fireEvent.click(screen.getByRole('button', { name: 'Play Morning Walk' }));
    start();
    pause.mockClear();
    fireEvent.click(screen.getAllByRole('button', { name: 'Add' })[0]);
    expect(pause.mock.instances[0]).toBe(audio);
    expect(addBed).toHaveBeenCalledWith(tracks[0], 3, 10);

    start();
    pause.mockClear();
    fireEvent.click(screen.getByRole('tab', { name: 'Clips' }));
    expect(pause.mock.instances).toContain(audio);
    expect(container.querySelector('audio')).toBeNull();

    fireEvent.click(screen.getByRole('tab', { name: 'Audio' }));
    start();
    const reopenedAudio = container.querySelector('audio');
    pause.mockClear();
    unmount();
    expect(pause.mock.instances).toContain(reopenedAudio);
  });

  it('reads an unknown length from the file before adding it, once per file', async () => {
    const readers = [];
    vi.stubGlobal('Audio', class { constructor() { readers.push(this); } });
    const { addBed } = renderLibrary();
    const [known, unknown] = screen.getAllByRole('button', { name: 'Add' });

    fireEvent.click(known);
    expect(addBed).toHaveBeenLastCalledWith(tracks[0], 3, 10);
    expect(readers).toHaveLength(0);

    fireEvent.click(unknown);
    fireEvent.click(unknown);
    expect(readers).toHaveLength(1);
    expect(readers[0].src).toBe('/data/music/music-2.mp3');
    await act(async () => { readers[0].duration = 162.63; readers[0].onloadedmetadata(); });
    expect(addBed).toHaveBeenCalledTimes(2);
    expect(addBed).toHaveBeenLastCalledWith({ ...tracks[1], durationSec: 162.63 }, 3, 10);

    // Unreadable: added without a length, so the editor uses its default.
    fireEvent.click(unknown);
    await act(async () => { readers[1].onerror(); });
    expect(addBed).toHaveBeenLastCalledWith(tracks[1], 3, 10);
  });

  it('filters audio tracks by title, filename, or artist', () => {
    renderLibrary();
    fireEvent.change(screen.getByLabelText('Search audio'), { target: { value: 'studio' } });
    expect(screen.getByText('Morning Walk')).toBeVisible();
    expect(screen.queryByText('Second file')).toBeNull();

    fireEvent.change(screen.getByLabelText('Search audio'), { target: { value: 'nothing-here' } });
    expect(screen.getByText('No audio matches your search.')).toBeVisible();
  });

  it('never shows the empty-gallery copy while stills load or fail', () => {
    const renderStills = (stills) => render(
      <VideoTimelineLibrary
        library={{
          libraryTab: 'stills', setLibraryTab: vi.fn(), addBed: vi.fn(), musicTracks: [],
          clipQuery: '', clips: { items: [] }, imageQuery: '', stills, musicStatus: { loadFailure: null, pending: false },
        }}
        playheadRef={{ current: 0 }}
        total={10}
      />,
    );
    const { unmount } = renderStills({ items: [], loading: true });
    expect(screen.getByText('Loading images…')).toBeVisible();
    expect(screen.queryByText('No images. Generate some on the Image page.')).toBeNull();
    unmount();

    renderStills({ items: [], loading: false, error: new Error('down'), retry: vi.fn() });
    expect(screen.queryByText('No images. Generate some on the Image page.')).toBeNull();
    expect(screen.queryByRole('button', { name: /Show more/ })).toBeNull();
  });
});
