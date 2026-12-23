// #25118: Compare look in the shared Film Look studio, driven by both editors' media lists.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

const compareLook = vi.fn();
vi.mock('../../services/apiImageVideo.js', async (importOriginal) => ({
  ...await importOriginal(),
  compareLook: (...args) => compareLook(...args),
}));

const { default: LookComparePanel } = await import('./LookComparePanel.jsx');
const { filmCompareMedia, musicVideoCompareMedia } = await import('../../lib/lookCompareMedia.js');

const stats = (over = {}) => ({ lumaP5: 0.1, lumaP50: 0.5, lumaP95: 0.9, lumaMean: 0.5, lumaRange: 0.8, chromaU: 0, chromaV: 0, chroma: 0, clipLowShare: 0, clipHighShare: 0.1, hueDeg: null, ...over });
const THUMB = 'data:image/jpeg;base64,AAAA';
const ok = (atSecs, extra = {}) => ({
  status: 'ok', stage: 'original', kind: 'video', cuts: [], unavailable: [],
  window: { startSec: 0, endSec: 3, durationSec: 3, trimmed: true },
  samples: atSecs.map((atSec) => ({ atSec, segment: 0, stats: stats(), palette: [], thumbnail: THUMB })),
  summary: { count: atSecs.length, mean: stats(), spread: { lumaMean: 0.3 }, acrossCut: false, segments: [] },
  vsTarget: {
    samples: atSecs.map((atSec) => ({ atSec, segment: 0, lumaP5: 0.06, lumaP50: -0.1, lumaP95: 0, hueShiftDeg: null })),
    start: { atSec: atSecs[0], lumaP50: -0.1 }, largest: { atSec: atSecs.at(-1), distance: 0.2 },
  },
  observations: [{ code: 'lifted-shadows', atSec: 1, text: 'Shadows sit 6.0 pts above the target.', check: 'Check for haze.' }],
  ...extra,
});
const result = (over = {}) => ({ version: 1, target: ok([0], { kind: 'image', window: null }), source: ok([0.5, 1.5]), candidate: null, ...over });

const media = [
  { id: 'a', label: 'Shot 1 · clip', ref: { kind: 'video', id: 'a.mp4' }, trim: { startSec: 1, endSec: 3 } },
  { id: 'b', label: 'Shot 1 · still', ref: { kind: 'image', id: 'b.png' }, trim: null },
  { id: 'c', label: 'Shot 2 · clip', ref: { kind: 'video', id: 'c.mp4' }, trim: null },
];
const choose = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

beforeEach(() => { compareLook.mockReset(); });

describe('Compare look', () => {
  it('measures a source against a target over the trim and shows times, units and observations', async () => {
    compareLook.mockResolvedValue(result());
    const onSeek = vi.fn();
    render(<LookComparePanel media={media} onSeek={onSeek} />);
    expect(screen.getByRole('button', { name: 'Measure' })).toBeDisabled();
    choose('Target', 'b');
    choose('Source', 'a');
    fireEvent.click(screen.getByRole('button', { name: 'Measure' }));
    await screen.findByText(/Shadows sit 6.0 pts/);
    expect(compareLook).toHaveBeenCalledWith({
      source: { kind: 'video', id: 'a.mp4', trim: { startSec: 1, endSec: 3 }, stage: 'original' },
      target: { kind: 'image', id: 'b.png', stage: 'original' },
    }, { silent: true });
    expect(screen.getByText(/Source: 0.0 s–3.0 s of 3.0 s \(trimmed\) · original media/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show 1.5 s' }));
    expect(onSeek).toHaveBeenCalledWith(1.5, expect.objectContaining({ status: 'ok' }));
    expect(screen.getByAltText('Frame at 1.5 s')).toBeTruthy();
  });

  it('discards a stale result when the target changes, and ignores a late response', async () => {
    let finish;
    compareLook.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    render(<LookComparePanel media={media} />);
    choose('Target', 'b');
    choose('Source', 'a');
    fireEvent.click(screen.getByRole('button', { name: 'Measure' }));
    choose('Target', 'c');
    await act(async () => { finish(result()); });
    expect(screen.queryByText(/Shadows sit/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Measure' })).not.toBeDisabled();
  });

  it('shows a missing source and offers a retry', async () => {
    compareLook.mockResolvedValueOnce(result({ source: { status: 'unavailable', code: 'MEDIA_NOT_FOUND', reason: 'Video a.mp4 was not found' } }));
    render(<LookComparePanel media={media} />);
    choose('Target', 'b');
    choose('Source', 'a');
    fireEvent.click(screen.getByRole('button', { name: 'Measure' }));
    await screen.findByText(/Source: Video a.mp4 was not found/);
    compareLook.mockResolvedValueOnce(result());
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText(/Shadows sit 6.0 pts/);
  });

  it('shows a failed request as recoverable', async () => {
    compareLook.mockRejectedValueOnce(new Error('network down'));
    render(<LookComparePanel media={media} />);
    choose('Target', 'b');
    choose('Source', 'a');
    fireEvent.click(screen.getByRole('button', { name: 'Measure' }));
    await screen.findByText('network down');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });
});

describe('both editors share one comparison', () => {
  it('sends the same request for the same clip and still from Film and Music Video', async () => {
    const film = filmCompareMedia([{ sceneId: 'S1', startSec: 0, endSec: 2, clipStartSec: 1, takes: [{ filename: 'a.mp4', video: true, label: 'Clip' }, { filename: 'b.png', label: 'Still' }] }]);
    const mv = musicVideoCompareMedia([
      { sceneId: 'S1', startSec: 0, endSec: 2, videoHistoryId: 'a.mp4' },
      { sceneId: 'S2', startSec: 2, endSec: 4, referenceImageId: 'b.png' },
    ]);
    expect(film.map((m) => m.ref)).toEqual([{ kind: 'video', id: 'a.mp4' }, { kind: 'image', id: 'b.png' }]);
    expect(film[0].trim).toEqual({ startSec: 1, endSec: 3 });
    expect(mv.map((m) => m.ref)).toEqual(film.map((m) => m.ref));
    const bodies = [];
    for (const list of [film, mv]) {
      compareLook.mockResolvedValueOnce(result());
      const { unmount } = render(<LookComparePanel media={list} />);
      choose('Target', list[1].id);
      choose('Source', list[0].id);
      fireEvent.click(screen.getByRole('button', { name: 'Measure' }));
      await screen.findByText(/Shadows sit 6.0 pts/);
      bodies.push(compareLook.mock.calls.at(-1)[0]);
      unmount();
    }
    expect(bodies[0].target).toEqual(bodies[1].target);
    expect(bodies[0].source.id).toEqual(bodies[1].source.id);
    expect(bodies[0].source.kind).toBe('video');
  });

  it('trims a Music Video clip to what the shot plays: offset, speed, reverse and a returning shot', () => {
    const shot = { startSec: 0, endSec: 2, videoHistoryId: 'a.mp4', beatAligned: true };
    const list = musicVideoCompareMedia([
      { ...shot, sceneId: 'offset', offsetFrames: 48 },
      { ...shot, sceneId: 'fast', speedFps: 24, offsetFrames: 24 },
      { ...shot, sceneId: 'back', reverse: true },
      { ...shot, sceneId: 'held', offsetFrames: -24 },
      { sceneId: 'again', startSec: 4, endSec: 6, beatAligned: true, sourceTake: { sceneId: 'offset', offsetSec: 3 } },
      // A shot that takes its length from its clip plays every frame after its offset.
      { sceneId: 'free', startSec: 0, endSec: 2, videoHistoryId: 'a.mp4', offsetFrames: 24 },
    ]);
    expect(list.map((m) => m.trim)).toEqual([
      { startSec: 2, endSec: 4 },
      { startSec: 1, endSec: 5 },
      { startSec: 0, endSec: 2, fromEnd: true },
      { startSec: 0, endSec: 1 },
      { startSec: 3, endSec: 5 },
      { startSec: 1 },
    ]);
    expect(list.at(-2).ref).toEqual({ kind: 'video', id: 'a.mp4' });
  });

  it('runs an authored span past a returning window\'s out-point, as the render does', () => {
    const owner = { sceneId: 'owner', startSec: 0, endSec: 2, videoHistoryId: 'a.mp4' };
    const again = { sceneId: 'again', startSec: 4, endSec: 6, beatAligned: true, speedFps: 24, sourceTake: { sceneId: 'owner', offsetSec: 3 } };
    expect(musicVideoCompareMedia([owner, again]).at(-1).trim).toEqual({ startSec: 3, endSec: 7 });
  });

  it('trims a shot before the song to the length it plays there, and never sends less than a frame', () => {
    const [cold] = musicVideoCompareMedia([{ sceneId: 'cold', videoHistoryId: 'a.mp4', offsetFrames: 24, preMusic: { durationSec: 3 } }]);
    expect(cold.trim).toEqual({ startSec: 1, endSec: 4 });
    const [slow] = filmCompareMedia([{ sceneId: 'S1', startSec: 0, endSec: 0.1, speedFps: -18, takes: [{ filename: 'a.mp4', video: true }] }]);
    expect(slow.trim).toEqual({ startSec: 0, endSec: 0.042 });
  });

  it('trims a sped-up Film shot to its whole source window', () => {
    const [film] = filmCompareMedia([{ sceneId: 'S1', startSec: 0, endSec: 2, clipStartSec: 1, speedFps: 24, takes: [{ filename: 'a.mp4', video: true }] }]);
    expect(film.trim).toEqual({ startSec: 1, endSec: 5 });
  });
});
