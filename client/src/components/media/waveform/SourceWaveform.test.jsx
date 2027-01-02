import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const peaks = { status: 'ready', spanSec: 60, silent: false, min: new Array(600).fill(-50), max: new Array(600).fill(50) };
vi.mock('../../../services/apiWaveform.js', () => ({ getMediaWaveform: vi.fn() }));
const mapping = vi.hoisted(() => ({ columns: vi.fn() }));
vi.mock('../../../lib/waveformMapping.js', async (importActual) => {
  const actual = await importActual();
  return { ...actual, waveformColumns: (...args) => { mapping.columns(); return actual.waveformColumns(...args); } };
});

import { getMediaWaveform } from '../../../services/apiWaveform.js';
import VideoTimelineTracks from '../../videoTimeline/VideoTimelineTracks.jsx';
import { TimelineAudioLayerRow, TimelineClipSoundRow } from '../../musicVideo/shot/ShotTimelineAudioLayers.jsx';
import SourceWaveform from './SourceWaveform.jsx';
import WaveformToggle from './WaveformToggle.jsx';
import { setWaveformsShown } from './waveformPreference.js';

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

// Only the elements a test names as on screen intersect.
function observeOnly(isOnScreen) {
  vi.stubGlobal('IntersectionObserver', class {
    constructor(callback) { this.callback = callback; }
    observe(target) { this.callback([{ target, isIntersecting: isOnScreen(target) }]); }
    disconnect() {}
  });
}

const Waveform = (props) => (
  <SourceWaveform kind="music" asset="bed.wav" sourceStart={0} sourceEnd={4} blockSec={4} widthPx={240} {...props} />
);

beforeEach(() => {
  observeOnly(() => true);
  getMediaWaveform.mockReset().mockResolvedValue(peaks);
  mapping.columns.mockClear();
  setWaveformsShown(true);
});
afterEach(() => vi.unstubAllGlobals());

describe('SourceWaveform', () => {
  it('loads once, draws the peaks and says when the block is muted', async () => {
    render(<><Waveform /><Waveform muted /></>);
    expect(screen.getAllByRole('img', { name: /Waveform loading/ })).toHaveLength(2);
    await settle();
    const wave = screen.getByRole('img', { name: 'Waveform' });
    expect(wave.querySelector('path').getAttribute('d')).toMatch(/^M0 0\.48/);
    expect(screen.getByRole('img', { name: 'Waveform (muted)' })).toHaveTextContent('muted');
    expect(getMediaWaveform).toHaveBeenCalledTimes(1);
  });

  it.each([
    [{ status: 'no-audio' }, 'No audio stream'],
    [{ ...peaks, silent: true }, 'Silent audio'],
    [{ status: 'missing' }, 'Audio file missing'],
    [{ status: 'failed' }, 'Waveform unavailable'],
  ])('tells %o apart', async (reply, name) => {
    getMediaWaveform.mockResolvedValue(reply);
    render(<Waveform />);
    await settle();
    expect(screen.getByRole('img', { name })).toBeInTheDocument();
  });

  it('cancels a request nothing wants and ignores its late reply', async () => {
    const replies = new Map();
    getMediaWaveform.mockImplementation(({ ref }, { signal }) => new Promise((resolve) => replies.set(ref, { resolve, signal })));
    const view = render(<Waveform asset="old.wav" />);
    await settle();
    view.rerender(<Waveform asset="new.wav" />);
    await settle();
    expect(replies.get('old.wav').signal.aborted).toBe(true);
    await act(async () => replies.get('old.wav').resolve({ status: 'no-audio' }));
    await settle();
    expect(screen.getByRole('img', { name: 'Waveform loading' })).toBeInTheDocument();
    await act(async () => replies.get('new.wav').resolve(peaks));
    expect(screen.getByRole('img', { name: 'Waveform' })).toBeInTheDocument();
  });

  it('can be switched off, which loads nothing, and remembers that', async () => {
    setWaveformsShown(false);
    render(<><WaveformToggle /><Waveform /></>);
    await settle();
    expect(screen.queryByRole('img')).toBeNull();
    expect(getMediaWaveform).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Waveforms' }));
    await settle();
    expect(screen.getByRole('img', { name: 'Waveform' })).toBeInTheDocument();
    expect(localStorage.getItem('portos-timeline-waveforms')).toBe('1');
  });
});

describe('Film and Music Video sound lanes', () => {
  it('draws an audio layer and a clip sound from their own files', async () => {
    const layer = { id: 'l1', filename: 'line.wav', label: 'Line', startSec: 2, durationSec: 8, inSec: 1, outSec: 5, volume: 1, muted: true };
    const scene = { sceneId: 'a', videoHistoryId: 'clip-1', startSec: 10, endSec: 14, clipSound: { volume: 1, musicLevel: 0.5 } };
    render(
      <>
        <TimelineAudioLayerRow layer={layer} pxPerSec={40} durationSec={60} selected={false} onSelect={() => {}} />
        <TimelineClipSoundRow shots={[{ scene, startSec: 10, endSec: 14 }]} pxPerSec={40} />
      </>,
    );
    await settle();
    expect(getMediaWaveform.mock.calls.map(([request]) => request)).toEqual([
      { kind: 'music', ref: 'line.wav', window: 0 }, { kind: 'video', ref: 'clip-1', window: 0 },
    ]);
    expect(screen.getByRole('img', { name: 'Waveform (muted)' })).toHaveStyle({ left: '80px', width: '160px' });
    expect(screen.getByRole('img', { name: 'Waveform' })).toHaveStyle({ left: '400px', width: '160px' });
  });
});

describe('a long cut', () => {
  // 200 clips of 3s under a 20-minute bed; only the first few blocks and the bed's first minute are on screen.
  const segments = Array.from({ length: 200 }, (_, i) => ({ _key: `s${i}`, type: 'clip', clipId: `clip-${i % 40}`, inSec: 0, outSec: 3 }));
  const bed = { _key: 'bed', assetKind: 'music', assetFile: 'long.wav', startSec: 0, offsetSec: 0, durationSec: 1200, volume: 1 };
  const onScreen = (target) => {
    const block = target.closest('[data-entry-key]')?.dataset.entryKey;
    return block === 'bed' ? target.dataset.window === '0' : Number(block?.slice(1)) < 5;
  };
  const noop = () => {};
  const props = {
    playSegments: segments, overlays: [], playTracks: [bed], selection: null, setSelection: noop, patchLane: noop,
    removeFromLane: noop, moveSegment: noop, playheadRef: { current: 0 }, playheadLineRef: { current: null }, rulerRef: { current: null },
    clipVolume: 1, metaFor: () => ({ prompt: 'Example clip' }), imageFor: () => null, isSegmentMissing: () => false,
    isOverlayMissing: () => false, isBedMissing: () => false, bedName: () => 'Example bed', total: 600, pxPerSec: 20,
    playheadSec: 0, playing: false, activeStartSec: 0, activeDurationSec: 3, laneRef: { current: null }, fps: 24, seek: noop,
  };

  it('decodes only what is on screen, and playback, selection and zoom ask for nothing again', async () => {
    observeOnly(onScreen);
    const view = render(<VideoTimelineTracks {...props} />);
    await settle();
    // Five visible clips and one of the bed's twenty windows.
    expect(getMediaWaveform).toHaveBeenCalledTimes(6);
    const drawn = mapping.columns.mock.calls.length;
    expect(drawn).toBe(6);

    for (let sec = 1; sec <= 30; sec += 1) view.rerender(<VideoTimelineTracks {...props} playheadSec={sec} playing />);
    view.rerender(<VideoTimelineTracks {...props} selection={{ lane: 'audio', key: 'bed' }} />);
    expect(mapping.columns.mock.calls.length).toBe(drawn);

    view.rerender(<VideoTimelineTracks {...props} pxPerSec={40} />);
    await settle();
    expect(mapping.columns.mock.calls.length).toBe(drawn * 2);
    expect(getMediaWaveform).toHaveBeenCalledTimes(6);
  });
});
