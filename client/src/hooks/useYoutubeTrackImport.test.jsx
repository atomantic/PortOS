import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import useYoutubeTrackImport from './useYoutubeTrackImport.js';
import { MockEventSource, lastEventSource } from '../test/mockEventSource';
import toast from '../components/ui/Toast';

vi.mock('../components/ui/Toast');
vi.mock('../services/apiTracks.js', () => ({
  importTrackFromYoutube: vi.fn(async () => ({ jobId: 'yt-1' })),
  importTrackFromSuno: vi.fn(async () => ({ jobId: 'suno-1' })),
  cancelTrackImport: vi.fn(),
  trackImportEventsUrl: (id) => `/events/${id}`,
}));

const ID = '11111111-2222-4333-8444-555555555555';
const track = { id: 'track-kept', title: 'Airplane Mode' };

beforeEach(() => {
  vi.clearAllMocks();
  MockEventSource.reset();
  vi.stubGlobal('EventSource', MockEventSource);
});
afterEach(() => { vi.unstubAllGlobals(); });

async function finish(frame) {
  const onComplete = vi.fn();
  const { result } = renderHook(() => useYoutubeTrackImport({ onComplete }));
  await act(async () => { result.current.start(`https://suno.com/song/${ID}`); });
  await act(async () => { lastEventSource().emit(frame); });
  return onComplete;
}

describe('useYoutubeTrackImport progress and failure', () => {
  it('hands on the tab to sign in on until the next import', async () => {
    const { result } = renderHook(() => useYoutubeTrackImport());
    await act(async () => { result.current.start(`https://suno.com/song/${ID}`); });
    await act(async () => { lastEventSource().emit({ type: 'error', error: 'Signed out of Suno', livePath: '/browser/live/TAB1' }); });
    expect(result.current).toMatchObject({ error: 'Signed out of Suno', livePath: '/browser/live/TAB1' });
    await act(async () => { result.current.start(`https://suno.com/song/${ID}`); });
    expect(result.current).toMatchObject({ error: '', livePath: null });
  });

  it('hands on the line of the running step, then keeps the reason in place until the next import', async () => {
    const onError = vi.fn();
    const { result } = renderHook(() => useYoutubeTrackImport({ onError }));
    const url = `https://suno.com/song/${ID}`;
    await act(async () => { result.current.start(url); });
    await act(async () => { lastEventSource().emit({ type: 'progress', percent: 40, message: 'Suno is preparing the WAV' }); });
    expect(result.current).toMatchObject({ active: true, message: 'Suno is preparing the WAV', error: '' });

    await act(async () => { lastEventSource().emit({ type: 'error', error: 'The song was not imported: the WAV did not arrive from Suno.' }); });
    expect(result.current).toMatchObject({ active: false, message: '', error: 'The song was not imported: the WAV did not arrive from Suno.' });
    expect(result.current.livePath).toBeNull();
    expect(onError).toHaveBeenCalledExactlyOnceWith('The song was not imported: the WAV did not arrive from Suno.');
    expect(toast.error).not.toHaveBeenCalled();

    await act(async () => { result.current.start(url); });
    expect(result.current).toMatchObject({ active: true, error: '' });
  });
});

describe('useYoutubeTrackImport Suno reuse', () => {
  it('says the song is already in the library and still hands the track over', async () => {
    const onComplete = await finish({ type: 'complete', track, renderId: 'render-1', source: 'suno', reused: true });
    expect(onComplete).toHaveBeenCalledWith(track, `https://suno.com/song/${ID}`, 'render-1');
    expect(toast.success).toHaveBeenCalledWith('Already in your library');
  });

  it('keeps the imported toast when the song is new', async () => {
    await finish({ type: 'complete', track, source: 'suno' });
    expect(toast.success).toHaveBeenCalledWith('Imported "Airplane Mode" from Suno');
  });
});
