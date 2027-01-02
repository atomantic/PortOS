import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import toast from '../ui/Toast';
import { formatDateTime } from '../../lib/formatters';
import VideoTimelineLibrary from './VideoTimelineLibrary';

vi.mock('../ui/Toast');

const tracks = [
  { filename: 'music-1 #.mp3', label: 'music-1', title: 'Morning Walk', artist: 'Studio Band', durationSec: 75 },
  { filename: 'music-2.mp3', label: 'Second file' },
];

const takes = [
  { id: 'take-1', filename: 'take 1.mp4', prompt: 'A ferry leaves', thumbnail: 'take-1.jpg', createdAt: '2026-01-02T03:04:00.000Z' },
  { id: 'take-2', filename: 'take-2.mp4', prompt: 'A ferry leaves', thumbnail: 'take-2.jpg', createdAt: '2026-01-02T03:09:00.000Z' },
];

function renderLibrary({ tab = 'audio', items = tab === 'clips' ? takes : [], collections = [], collectionId = '', monitor } = {}) {
  const addBed = vi.fn();
  const addClip = vi.fn();
  const playersRef = { current: { stopCut: vi.fn(), stopFit: vi.fn() } };
  const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});

  function LibraryHarness() {
    const [libraryTab, setLibraryTab] = useState(tab);
    const [clipQuery, setClipQuery] = useState('');
    return (
      <VideoTimelineLibrary
        library={{
          libraryTab,
          setLibraryTab,
          collections,
          collectionId,
          addBed,
          addClip,
          musicTracks: tracks,
          usedClipIds: new Set(),
          clipQuery,
          setClipQuery,
          clips: { items: items.map((data) => ({ kind: 'video', data })) },
          imageQuery: '',
          stills: { items: [] },
          musicStatus: { loadFailure: null, pending: false },
        }}
        playheadRef={{ current: 3 }}
        playersRef={playersRef}
        total={10}
        monitor={monitor}
      />
    );
  }

  const view = render(<LibraryHarness />);
  return { ...view, addBed, addClip, playersRef, play, pause, audio: view.container.querySelector('audio') };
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

  it('says why a collection with videos lists no clips', () => {
    const counts = { video: 1, image: 0 };
    renderLibrary({ tab: 'clips', items: [], collections: [{ id: 'cuts', name: 'Harbor film', counts }], collectionId: 'cuts' });
    expect(screen.getByText(/“Harbor film” holds only finished cuts or hidden videos/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Search clips'), { target: { value: 'ferry' } });
    expect(screen.getByText(/No clips match your search in “Harbor film”/)).toBeInTheDocument();
  });

  it('never shows the empty-gallery copy while stills load or fail', () => {
    const renderStills = (stills) => render(
      <VideoTimelineLibrary
        library={{
          libraryTab: 'stills', setLibraryTab: vi.fn(), collections: [], collectionId: '', addBed: vi.fn(), musicTracks: [],
          clipQuery: '', clips: { items: [] }, imageQuery: '', stills, musicStatus: { loadFailure: null, pending: false },
        }}
        playheadRef={{ current: 0 }}
        playersRef={{ current: {} }}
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

describe('Timeline clip library playback (#26655)', () => {
  const playName = (take) => `Play ${take.prompt}, ${formatDateTime(take.createdAt)}`;
  const start = (take) => fireEvent.click(screen.getByRole('button', { name: playName(take) }));
  const videos = (container) => [...container.querySelectorAll('video')];

  it('tells takes apart by their date and asks for no video before Play', () => {
    const { container } = renderLibrary({ tab: 'clips' });
    for (const take of takes) expect(screen.getByText(formatDateTime(take.createdAt))).toBeVisible();
    expect(videos(container)).toHaveLength(0);
  });

  it('plays one clip at a time in its tile and stops the cut', () => {
    const { container, play, pause, playersRef, addClip } = renderLibrary({ tab: 'clips' });
    start(takes[0]);
    const [first] = videos(container);
    expect(first).toHaveAttribute('src', '/data/videos/take%201.mp4');
    expect(first).toHaveAttribute('controls');
    expect(play.mock.instances).toEqual([first]);
    expect(playersRef.current.stopCut).toHaveBeenCalledTimes(1);

    start(takes[1]);
    expect(pause.mock.instances).toEqual([first]);
    expect(videos(container).map((video) => video.getAttribute('src'))).toEqual(['/data/videos/take-2.mp4']);
    expect(addClip).not.toHaveBeenCalled();
  });

  it.each([
    ['the cut', ({ playersRef }) => act(() => playersRef.current.stopLibrary())],
    ['a new search', () => fireEvent.change(screen.getByLabelText('Search clips'), { target: { value: 'f' } })],
    ['another tab', () => fireEvent.click(screen.getByRole('tab', { name: 'Audio' }))],
    ['adding the clip', () => fireEvent.click(screen.getAllByRole('button', { name: 'Add to timeline' })[0])],
    ['hiding the library', ({ unmount }) => unmount()],
  ])('stops for %s', (_, stop) => {
    const view = renderLibrary({ tab: 'clips' });
    start(takes[0]);
    const [video] = videos(view.container);
    stop(view);
    expect(view.pause.mock.instances).toContain(video);
    expect(videos(view.container)).toHaveLength(0);
  });

  it('shows the picture again and says so when the file does not load', () => {
    const { container } = renderLibrary({ tab: 'clips' });
    start(takes[0]);
    fireEvent.error(videos(container)[0]);
    expect(videos(container)).toHaveLength(0);
    expect(screen.getByRole('button', { name: playName(takes[0]) })).toBeVisible();
    expect(toast.error).toHaveBeenCalledWith('Could not play this video file.');
  });

  it('stops the cut for a song, and the song for the cut', () => {
    const { playersRef } = renderLibrary();
    fireEvent.click(screen.getByRole('button', { name: 'Play Morning Walk' }));
    expect(playersRef.current.stopCut).toHaveBeenCalledTimes(1);
    act(() => playersRef.current.stopLibrary());
    expect(screen.getByRole('button', { name: 'Play Morning Walk' })).toBeVisible();
  });

  it('plays only one of the cut, a clip, the source monitor and a fitted score at a time', () => {
    const { container, pause, playersRef } = renderLibrary({ tab: 'clips', monitor: {
      source: { clip: { ...takes[1], fps: 24, numFrames: 48 }, inSec: null, outSec: null, seek: null, matchedSec: null },
      markSource: vi.fn(), closeSource: vi.fn(), metaFor: vi.fn(), sourceEdit: {},
    } });
    const source = screen.getByLabelText(/^Source picture of/);
    start(takes[0]);
    expect(playersRef.current.stopFit).toHaveBeenCalledTimes(1);
    expect(pause.mock.instances).toContain(source);

    fireEvent.click(screen.getByRole('button', { name: 'Play source' }));
    expect(playersRef.current.stopCut).toHaveBeenCalledTimes(2);
    expect(playersRef.current.stopFit).toHaveBeenCalledTimes(2);
    expect([...container.querySelectorAll('video')]).toEqual([source]);

    // The cut and the fitted score both stop the library, which stops the source with it.
    act(() => playersRef.current.stopLibrary());
    expect(screen.getByRole('button', { name: 'Play source' })).toBeVisible();
  });

  it('uses the same bordered full-width Show more button on Clips and Stills tabs', () => {
    const loadMore = vi.fn();
    const { rerender } = render(
      <VideoTimelineLibrary
        library={{
          libraryTab: 'clips', setLibraryTab: vi.fn(), collections: [], collectionId: '', addBed: vi.fn(), addClip: vi.fn(),
          musicTracks: [], usedClipIds: new Set(), clipQuery: '', setClipQuery: vi.fn(),
          clips: { items: [{ kind: 'video', data: takes[0] }], hasMore: true, total: 10, loading: false, loadMore },
          imageQuery: '', stills: { items: [] }, musicStatus: { loadFailure: null, pending: false },
        }}
        playheadRef={{ current: 0 }}
        playersRef={{ current: {} }}
        total={10}
      />,
    );
    const clipsMore = screen.getByRole('button', { name: 'Show more (9 remaining)' });
    expect(clipsMore).toHaveClass('port-btn', 'port-btn-secondary', 'w-full', 'min-h-[44px]');
    fireEvent.click(clipsMore);
    expect(loadMore).toHaveBeenCalledTimes(1);

    rerender(
      <VideoTimelineLibrary
        library={{
          libraryTab: 'stills', setLibraryTab: vi.fn(), collections: [], collectionId: '', addBed: vi.fn(), addClip: vi.fn(),
          musicTracks: [], usedClipIds: new Set(), clipQuery: '', setClipQuery: vi.fn(),
          clips: { items: [] }, imageQuery: '',
          stills: { items: [{ filename: 'still-1.png' }], hasMore: true, total: 10, loading: false, loadMore },
          musicStatus: { loadFailure: null, pending: false },
        }}
        playheadRef={{ current: 0 }}
        playersRef={{ current: {} }}
        total={10}
      />,
    );
    const stillsMore = screen.getByRole('button', { name: 'Show more (9 remaining)' });
    expect(stillsMore).toHaveClass('port-btn', 'port-btn-secondary', 'w-full', 'min-h-[44px]');
  });
});
