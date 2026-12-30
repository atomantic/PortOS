import { describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import useFilmSoundtrack from './useFilmSoundtrack.js';
import { uploadMusicLibraryFile } from '../../services/apiTracks';
import { saveWritersRoomSoundtrack } from '../../services/apiFilm';

vi.mock('../../services/apiSystem.js', () => ({ getSettings: vi.fn(async () => ({ videoAudioTrackLimit: 2 })) }));
vi.mock('../../services/apiFilm', () => ({
  saveWritersRoomSoundtrack: vi.fn(),
  renderFilmVoiceLines: vi.fn(async () => ({ soundtrack: { revision: 2, tracks: [] }, lineCount: 3, overruns: [{ sceneId: 's1' }] })),
}));
vi.mock('../../services/apiTracks', () => ({ uploadMusicLibraryFile: vi.fn() }));
vi.mock('../ui/Toast', () => ({ default: Object.assign(vi.fn(), { error: vi.fn(), dismiss: vi.fn() }) }));

const workFor = (activeDraftVersionId) => ({
  id: 'example', activeDraftVersionId,
  drafts: [{ id: 'a', contentHash: 'h', soundtrack: { revision: 1 } }, { id: 'b', contentHash: 'h2', soundtrack: { revision: 1 } }],
});

it('allows another film cue after removing a track at the configured limit', async () => {
  const work = workFor('a');
  const tracks = ['first', 'second'].map(id => ({ id, filename: 'line.wav', role: 'voiceover' }));
  work.drafts[0].soundtrack.tracks = tracks;
  const { result, rerender } = renderHook(({ work }) => useFilmSoundtrack({ work, onChange: vi.fn() }), { initialProps: { work } });
  await waitFor(() => expect(result.current.limitReason).toContain('limit reached (2)'));
  expect(result.current.canAddCue).toBe(false);
  rerender({ work: workFor('a') });
  expect(result.current.canAddCue).toBe(true);
  expect(result.current.limitReason).toBe('');
});

describe('useFilmSoundtrack voiceReport', () => {
  it('drops the previous draft\'s report when the active draft changes', async () => {
    const { result, rerender } = renderHook(({ work }) => useFilmSoundtrack({ work, onChange: vi.fn() }), { initialProps: { work: workFor('a') } });
    await act(async () => { await result.current.renderVoices(); });
    await waitFor(() => expect(result.current.voiceReport?.overruns).toHaveLength(1));
    rerender({ work: workFor('b') });
    expect(result.current.voiceReport).toBeNull();
  });
});

describe('useFilmSoundtrack level drag (#24926)', () => {
  it('previews gain while dragging and saves once on settle', async () => {
    vi.mocked(saveWritersRoomSoundtrack).mockResolvedValue({ revision: 2, tracks: [] });
    const track = { role: 'score', filename: 'a.mp3', label: 'a', offsetSec: 0, gain: 1, muted: false };
    const work = { id: 'example', activeDraftVersionId: 'a', drafts: [{ id: 'a', contentHash: 'h', soundtrack: { revision: 1, tracks: [track] } }] };
    const { result } = renderHook(() => useFilmSoundtrack({ work, onChange: vi.fn() }));
    act(() => { result.current.preview('score', { gain: 0.6 }); });
    act(() => { result.current.preview('score', { gain: 0.3 }); });
    expect(result.current.tracks[0].gain).toBe(0.3);
    expect(saveWritersRoomSoundtrack).not.toHaveBeenCalled();
    act(() => { result.current.settle(); });
    act(() => { result.current.settle(); });
    await waitFor(() => expect(saveWritersRoomSoundtrack).toHaveBeenCalledTimes(1));
    expect(vi.mocked(saveWritersRoomSoundtrack).mock.calls[0][2].tracks[0].gain).toBe(0.3);
  });
});

describe('useFilmSoundtrack conflicts and library epoch', () => {
  it.each(['FILM_VOICE_LINES_STALE', 'SOUNDTRACK_CONFLICT'])('resyncs the slot when a render fails with %s', async (code) => {
    const { renderFilmVoiceLines } = await import('../../services/apiFilm');
    renderFilmVoiceLines.mockRejectedValueOnce(Object.assign(new Error('stale'), { code }));
    const onConflict = vi.fn();
    const { result } = renderHook(() => useFilmSoundtrack({ work: workFor('a'), onChange: vi.fn(), onConflict }));
    await act(async () => { await result.current.renderVoices(); });
    expect(onConflict).toHaveBeenCalledTimes(1);
  });

  it('bumps the library epoch after a successful voice render', async () => {
    const { result } = renderHook(() => useFilmSoundtrack({ work: workFor('a'), onChange: vi.fn() }));
    const before = result.current.libraryEpoch;
    await act(async () => { await result.current.renderVoices(); });
    expect(result.current.libraryEpoch).toBe(before + 1);
  });

  it('bumps the library epoch after an upload', async () => {
    const { uploadMusicLibraryFile } = await import('../../services/apiTracks');
    const { saveWritersRoomSoundtrack } = await import('../../services/apiFilm');
    saveWritersRoomSoundtrack.mockResolvedValue({ soundtrack: { revision: 2, tracks: [] } });
    uploadMusicLibraryFile.mockResolvedValueOnce({ filename: 'new.wav' });
    const { result } = renderHook(() => useFilmSoundtrack({ work: workFor('a'), onChange: vi.fn() }));
    const before = result.current.libraryEpoch;
    await act(async () => { await result.current.upload('score', { name: 'new.wav' }); });
    expect(result.current.libraryEpoch).toBe(before + 1);
  });
});

describe('Film timeline recordings', () => {
  it('saves an adjusted recording and the raw microphone take together at the playhead without duplicating the raw upload on retry', async () => {
    const work = workFor('a');
    const { result } = renderHook(() => useFilmSoundtrack({ work, onChange: vi.fn() }));
    uploadMusicLibraryFile.mockResolvedValueOnce({ filename: 'source.wav' })
      .mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce({ filename: 'edited.wav' });
    saveWritersRoomSoundtrack.mockResolvedValueOnce({ revision: 2 });
    const original = new File(['raw'], 'Voiceover.wav');
    const add = () => result.current.addLayer(new File(['edit'], 'Line.wav'), 2.25, { original, durationSec: 3 });
    await act(async () => { await expect(add()).rejects.toThrow('unchanged'); });
    expect(saveWritersRoomSoundtrack).not.toHaveBeenCalled();
    await act(async () => { await add(); });
    expect(uploadMusicLibraryFile.mock.calls.map(([file]) => file.name)).toEqual(['Line (original).wav', 'Line.wav', 'Line.wav']);
    expect(saveWritersRoomSoundtrack).toHaveBeenCalledTimes(1);
    expect(saveWritersRoomSoundtrack.mock.calls[0][2].tracks).toEqual([{
      id: expect.any(String), role: 'voiceover', filename: 'edited.wav', origin: 'microphone', label: 'Line',
      offsetSec: 2.25, durationSec: 3, gain: 1, muted: false,
      takes: [{ filename: 'source.wav', label: 'Line (original)', durationSec: 3, origin: 'microphone' }],
    }]);
  });

  it('does not overwrite a different take chosen while a touch-up was open', async () => {
    const work = workFor('a');
    work.drafts[0].soundtrack.tracks = [{ id: 'line', role: 'voiceover', filename: 'new.wav' }];
    const { result } = renderHook(() => useFilmSoundtrack({ work, onChange: vi.fn() }));
    uploadMusicLibraryFile.mockResolvedValueOnce({ filename: 'edited.wav' });
    await act(async () => {
      await expect(result.current.addLayer(new File(['edit'], 'Line.wav'), 1, {
        target: { key: 'line', sourceFilename: 'old.wav' }, durationSec: 2,
      })).rejects.toThrow('unchanged');
    });
    expect(saveWritersRoomSoundtrack).not.toHaveBeenCalled();
  });

  it('adds a cue at the playhead alongside a master, keeping its pending save on failure and retrying without another upload', async () => {
    const work = workFor('a');
    const master = { role: 'master', filename: 'mix.wav', offsetSec: 0, gain: 1 };
    work.drafts[0].soundtrack.tracks = [master];
    const { result } = renderHook(() => useFilmSoundtrack({ work, onChange: vi.fn() }));
    uploadMusicLibraryFile.mockResolvedValueOnce({ filename: 'take.wav' });
    saveWritersRoomSoundtrack.mockRejectedValueOnce(new Error('Save failed')).mockResolvedValueOnce({ revision: 2 });
    let adding;
    act(() => { adding = result.current.addLayer(new File(['test'], 'Narration.wav'), 4.125); });
    await waitFor(() => expect(result.current.error).toBe('Save failed'));
    const cue = result.current.tracks[1];
    expect(cue).toMatchObject({ role: 'voiceover', filename: 'take.wav', offsetSec: 4.125, muted: false, gain: 1 });
    await act(async () => {
      result.current.retry();
      await expect(adding).resolves.toEqual({ id: cue.id });
    });
    expect(uploadMusicLibraryFile).toHaveBeenCalledTimes(1);
    expect(saveWritersRoomSoundtrack).toHaveBeenLastCalledWith('example', 'a', { tracks: [master, cue], baseRevision: 1 }, { silent: true });
  });

  it('never attaches an upload to a different draft', async () => {
    const upload = Promise.withResolvers();
    uploadMusicLibraryFile.mockReturnValueOnce(upload.promise);
    const { result, rerender } = renderHook(({ work }) => useFilmSoundtrack({ work, onChange: vi.fn() }), { initialProps: { work: workFor('a') } });
    const saves = saveWritersRoomSoundtrack.mock.calls.length;
    let adding;
    act(() => { adding = result.current.addLayer(new File(['test'], 'Take.wav'), 1); });
    rerender({ work: workFor('b') });
    await act(async () => {
      upload.resolve({ filename: 'take.wav' });
      await expect(adding).rejects.toThrow('Could not attach');
    });
    expect(saveWritersRoomSoundtrack).toHaveBeenCalledTimes(saves);
  });
});

it('refuses a delayed candidate response after a newer candidate or soundtrack revision has arrived', async () => {
  const initial = workFor('a');
  initial.drafts[0].audioCue = { revision: 'cue-1', candidate: { id: 'first', status: 'imported' } };
  const onChange = vi.fn();
  const onCueConflict = vi.fn();
  const { result, rerender } = renderHook(({ work }) => useFilmSoundtrack({ work, onChange, onCueConflict }), { initialProps: { work: initial } });
  await act(async () => {});
  const delayed = result.current.applyAudioCue;
  const next = workFor('a');
  next.drafts[0].audioCue = { revision: 'cue-3', candidate: { id: 'second', status: 'preview' } };
  next.drafts[0].soundtrack.revision = 3;
  rerender({ work: next });
  act(() => delayed({ candidate: null, candidateRevision: 'cue-2', previousCandidateRevision: 'cue-1', soundtrack: { revision: 2, tracks: [] } }));
  expect(onChange).not.toHaveBeenCalled();
  expect(onCueConflict).toHaveBeenCalledWith('a');
  expect(result.current.audioCue.id).toBe('second');
  expect(result.current.revision).toBe(3);
});

it('applies a generation response after its own intermediate submitting event', async () => {
  const initial = workFor('a');
  initial.drafts[0].audioCue = { revision: 'preview', candidate: { id: 'first', status: 'preview' } };
  const onChange = vi.fn();
  const onCueConflict = vi.fn();
  const { result, rerender } = renderHook(({ work }) => useFilmSoundtrack({ work, onChange, onCueConflict }), { initialProps: { work: initial } });
  await act(async () => {});
  const delayed = result.current.applyAudioCue;
  const next = workFor('a');
  next.drafts[0].audioCue = { revision: 'submitting', candidate: { id: 'first', status: 'submitting' } };
  rerender({ work: next });
  const running = { id: 'first', status: 'running' };
  act(() => delayed({ candidate: running, candidateRevision: 'running', previousCandidateRevision: 'submitting' }));
  expect(onCueConflict).not.toHaveBeenCalled();
  expect(onChange.mock.calls[0][0](next).drafts[0].audioCue).toEqual({ revision: 'running', candidate: running });
});

it('gives the second half of a split shot the rest of its followed sound', async () => {
  vi.mocked(saveWritersRoomSoundtrack).mockReset().mockResolvedValue({ revision: 2, tracks: [] });
  const piece = { shotId: 'door', inSec: 4, durationSec: 3, clipStartSec: 0 };
  const track = { role: 'effects', filename: 'a.wav', label: 'a', offsetSec: 0, gain: 1, muted: false, followShots: { pieces: [piece] } };
  const work = { id: 'example', activeDraftVersionId: 'a', drafts: [{ id: 'a', contentHash: 'h', soundtrack: { revision: 1, tracks: [track] } }] };
  const { result } = renderHook(() => useFilmSoundtrack({ work, onChange: vi.fn() }));
  act(() => { result.current.splitShot({ sceneId: 'door', startSec: 0, endSec: 3, takes: [] }, undefined, { toId: 'door-2', firstSec: 1 }); });
  await waitFor(() => expect(saveWritersRoomSoundtrack).toHaveBeenCalledTimes(1));
  expect(vi.mocked(saveWritersRoomSoundtrack).mock.calls[0][2].tracks[0].followShots.pieces)
    .toEqual([piece, { shotId: 'door-2', inSec: 5, durationSec: 2, clipStartSec: 1 }]);
});
