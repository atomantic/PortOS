import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { useRef } from 'react';
import ShotTimeline from './ShotTimeline.jsx';
import useAudioLayerPlayback, { fadeEnvelope } from '../useAudioLayerPlayback.js';
import usePreviewSounds from '../usePreviewSounds.js';
import { getVideoHistoryItem } from '../../../services/apiImageVideo.js';

vi.mock('../../../services/apiImageVideo.js', async (importOriginal) => ({ ...(await importOriginal()), getVideoHistoryItem: vi.fn() }));
vi.mock('../../../../../server/lib/musicVideo/musicVideoGlitchCanvas.js', () => ({ createMusicVideoGlitchPainter: () => () => {} }));

const voice = { id: 'layer-1', filename: 'music-example.wav', label: 'sky line', startSec: 4, durationSec: 2, volume: 1, muted: false };
const project = {
  id: 'mv-1',
  audioAnalysis: { durationSec: 20 },
  lyricCues: [{ id: 'c1', text: 'An example line', startSec: 9, endSec: 11 }],
  scenes: [{ sceneId: 's1', order: 0, startSec: 0, endSec: 20 }],
  audioLayers: [voice],
};

// The view is 400 px wide, so 20 s fits at 20 px a second.
let clientWidth;
beforeEach(() => {
  clientWidth = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(400);
});
afterEach(() => clientWidth.mockRestore());

const renderTimeline = (props = {}) => render(
  <ShotTimeline project={project} shotName={(scene) => `Shot ${scene.sceneId}`} onOpenShot={() => {}} onSeek={() => {}} {...props} />,
);

describe('ShotTimeline audio layers', () => {
  it('draws each layer at its time and as long as its file, and drags it onto a nearby lyric line', async () => {
    const onEditAudioLayers = vi.fn(async () => {});
    renderTimeline({ onEditAudioLayers });
    const block = screen.getByRole('slider', { name: 'Audio layer sky line' });
    expect([block.style.left, block.style.width]).toEqual(['80px', '40px']);

    fireEvent.pointerDown(block, { clientX: 100, pointerId: 1, button: 0 });
    // 98 px right is 4.9 s later: 8.9 s, within 6 px of the lyric line at 9 s.
    fireEvent.pointerMove(block, { clientX: 198, pointerId: 1 });
    expect(block.style.left).toBe('180px');
    fireEvent.pointerUp(block, { clientX: 198, pointerId: 1 });
    await act(async () => {});
    expect(onEditAudioLayers).toHaveBeenCalledWith([{ ...voice, startSec: 9 }]);

    // Arrow keys nudge a frame.
    fireEvent.keyDown(block, { key: 'ArrowLeft' });
    expect(onEditAudioLayers).toHaveBeenLastCalledWith([{ ...voice, startSec: 3.958 }]);
  });

  it('places audio on the picture clock while saving song-relative offsets and blocking moves into the opening', async () => {
    const onEditAudioLayers = vi.fn();
    const audioLayerTools = { onSplit: vi.fn(), onDuplicate: vi.fn() };
    const onAddAudioLayer = vi.fn();
    const onOpenShot = vi.fn();
    const first = { sceneId: 'intro', preMusic: { durationSec: 5, clipVolume: 0.5 }, videoHistoryId: 'vh-0' };
    const second = { ...project.scenes[0], videoHistoryId: 'vh-1', clipSound: { volume: 1 } };
    let t = 1;
    renderTimeline({ project: { ...project, scenes: [first, second] }, onEditAudioLayers, audioLayerTools, onAddAudioLayer, onOpenShot,
      songClock: () => ({ t, playing: false }) });
    const [opening, song] = within(screen.getByRole('group', { name: 'Clip sound' })).getAllByRole('button');
    expect([opening.style.left, song.style.left]).toEqual(['0px', '80px']);
    fireEvent.click(opening);
    expect(onOpenShot).toHaveBeenCalledWith(first);
    const block = screen.getByRole('slider', { name: 'Audio layer sky line' });
    expect(block.style.left).toBe('144px');
    expect(block).toHaveAttribute('aria-valuenow', '9');
    fireEvent.keyDown(block, { key: 'Enter' });
    const start = screen.getByRole('spinbutton', { name: 'Starts at (seconds)' });
    expect(start).toHaveValue(9);
    expect(start).toHaveAttribute('min', '5');
    fireEvent.change(start, { target: { value: '10' } });
    fireEvent.blur(start);
    expect(onEditAudioLayers).toHaveBeenCalledWith([{ ...voice, startSec: 5 }]);
    const split = screen.getByRole('button', { name: 'Split at playhead' });
    const duplicate = screen.getByRole('button', { name: 'Duplicate' });
    const move = screen.getByRole('button', { name: 'Move to playhead' });
    expect(split).toBeDisabled();
    expect(duplicate).toBeDisabled();
    expect(move).toBeDisabled();
    t = 10.25;
    await waitFor(() => expect(move).toBeEnabled());
    fireEvent.click(move);
    fireEvent.click(split);
    fireEvent.click(duplicate);
    expect(onEditAudioLayers).toHaveBeenLastCalledWith([{ ...voice, startSec: 5.25 }]);
    expect(audioLayerTools.onSplit).toHaveBeenCalledWith(voice.id, 5.25);
    expect(audioLayerTools.onDuplicate).toHaveBeenCalledWith(voice.id, 5.25);
    const file = new File(['RIFF'], 'clip.wav', { type: 'audio/wav' });
    fireEvent.change(screen.getByLabelText('Add an audio layer at the playhead'), { target: { files: [file] } });
    await act(async () => {});
    expect(onAddAudioLayer).toHaveBeenCalledWith(file, 5.25);
  });

  it('aligns a Film score cue marker with its already resolved layer without shifting the film or the other tracks', () => {
    const score = { ...voice, id: 'song', role: 'score', label: 'Song', startSec: 5, durationSec: 15 };
    const effects = { ...voice, id: 'foley', role: 'effects', label: 'Foley', startSec: 1 };
    renderTimeline({ soundtrack: true, project: { id: 'film', scenes: project.scenes, audioLayers: [score, effects] } });
    const ruler = screen.getByRole('slider', { name: 'Seek' });
    expect(ruler).toHaveAttribute('aria-valuemax', '20');
    expect(screen.getByText('Music starts at 0:05.00')).toBeInTheDocument();
    expect(ruler.querySelectorAll('[data-music-cue]')).toHaveLength(1);
    expect(ruler.querySelector('[data-music-cue="song"]').style.left).toBe('100px');
    expect(screen.getByRole('slider', { name: 'Audio layer Song' }).style.left).toBe('100px');
    expect(screen.getByRole('slider', { name: 'Audio layer Foley' }).style.left).toBe('20px');
    expect(screen.queryByText('Pre-music')).not.toBeInTheDocument();
  });

  it('opens a tapped layer\'s controls to change its level, mute it and remove it', () => {
    const onEditAudioLayers = vi.fn();
    renderTimeline({ onEditAudioLayers });
    const block = screen.getByRole('slider', { name: 'Audio layer sky line' });
    fireEvent.pointerDown(block, { clientX: 90, pointerId: 1, button: 0 });
    fireEvent.pointerUp(block, { clientX: 90, pointerId: 1 });

    const level = screen.getByLabelText('Gain (0 dB)');
    fireEvent.change(level, { target: { value: '12' } });
    // The level saves once the slider is let go, not at every step.
    expect(onEditAudioLayers).not.toHaveBeenCalled();
    fireEvent.pointerUp(level);
    expect(onEditAudioLayers).toHaveBeenLastCalledWith([{ ...voice, volume: 3.981 }]);

    fireEvent.click(screen.getByRole('button', { name: 'Mute' }));
    expect(onEditAudioLayers).toHaveBeenLastCalledWith([{ ...voice, muted: true }]);

    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove layer' }));
    expect(onEditAudioLayers).toHaveBeenLastCalledWith([]);
  });

  it('trims a layer by dragging either end, keeping the rest where it sounds', async () => {
    const onEditAudioLayers = vi.fn(async () => {});
    renderTimeline({ onEditAudioLayers });
    const drag = async (handle, from, to) => {
      fireEvent.pointerDown(handle, { clientX: from, pointerId: 2, button: 0 });
      fireEvent.pointerMove(handle, { clientX: to, pointerId: 2 });
      fireEvent.pointerUp(handle, { clientX: to, pointerId: 2 });
      await act(async () => {});
    };
    // 20 px back from the end is a second off the tail.
    await drag(screen.getByRole('slider', { name: 'Trim the end of sky line' }), 120, 100);
    expect(onEditAudioLayers).toHaveBeenLastCalledWith([{ ...voice, startSec: 4, inSec: null, outSec: 1 }]);
    // 10 px in from the start trims half a second off the opening; the rest stays put.
    await drag(screen.getByRole('slider', { name: 'Trim the start of sky line' }), 80, 90);
    expect(onEditAudioLayers).toHaveBeenLastCalledWith([{ ...voice, startSec: 4.5, inSec: 0.5, outSec: null }]);
    // An edge stops short of the other one.
    await drag(screen.getByRole('slider', { name: 'Trim the end of sky line' }), 120, 0);
    expect(onEditAudioLayers).toHaveBeenLastCalledWith([{ ...voice, startSec: 4, inSec: null, outSec: 0.1 }]);
  });

  it('drags a trimmed edge back out as far as the file goes, shows the whole file, and restores it in one tap', async () => {
    const trimmed = { ...voice, startSec: 4.5, inSec: 0.5, outSec: 1.5 };
    const onEditAudioLayers = vi.fn(async () => {});
    renderTimeline({ project: { ...project, audioLayers: [trimmed] }, onEditAudioLayers });
    const block = screen.getByRole('slider', { name: 'Audio layer sky line' });
    expect([block.style.left, block.style.width]).toEqual(['90px', '20px']);

    const end = screen.getByRole('slider', { name: 'Trim the end of sky line' });
    fireEvent.pointerDown(end, { clientX: 110, pointerId: 3, button: 0 });
    fireEvent.pointerMove(end, { clientX: 300, pointerId: 3 });
    // Past the file's end it stops at the file's end.
    expect(block.style.width).toBe('30px');
    fireEvent.pointerUp(end, { clientX: 300, pointerId: 3 });
    await act(async () => {});
    expect(onEditAudioLayers).toHaveBeenLastCalledWith([{ ...trimmed, outSec: null }]);

    // The drag left it selected, which outlines the whole file.
    const file = screen.getByTestId('audio-layer-file-layer-1');
    expect([file.style.left, file.style.width]).toEqual(['80px', '40px']);
    fireEvent.click(screen.getByRole('button', { name: 'Full length' }));
    expect(onEditAudioLayers).toHaveBeenLastCalledWith([{ ...trimmed, inSec: null, outSec: null, startSec: 4 }]);
  });

  it('draws each shot whose clip sound plays over the music on a Clip sound row, and opens the shot from it', () => {
    const onOpenShot = vi.fn();
    const scenes = [
      { sceneId: 's1', order: 0, startSec: 0, endSec: 10 },
      { sceneId: 's2', order: 1, startSec: 10, endSec: 20, videoHistoryId: 'vh-1', clipSound: { volume: 1, musicLevel: 0.5, fadeInSec: 1 } },
      { sceneId: 's3', order: 2, startSec: 20, endSec: 20, videoHistoryId: 'vh-2' },
    ];
    renderTimeline({ project: { ...project, scenes }, onOpenShot });
    const row = screen.getByRole('group', { name: 'Clip sound' });
    const block = within(row).getByRole('button', { name: 'Open Shot s2: Clip sound 100% · music 50% · fade 1s in' });
    expect([block.style.left, block.style.width]).toEqual(['200px', '200px']);
    expect(within(row).getAllByRole('button')).toHaveLength(1);
    fireEvent.click(block);
    expect(onOpenShot).toHaveBeenCalledWith(scenes[1]);
  });

  it('has no Clip sound row when no shot plays its clip sound', () => {
    renderTimeline();
    expect(screen.queryByRole('group', { name: 'Clip sound' })).toBeNull();
  });

  it('adds a chosen audio file at the playhead and selects the new layer', async () => {
    const added = { ...voice, id: 'layer-2', label: 'giggle' };
    const onAddAudioLayer = vi.fn(async () => added);
    const { rerender } = renderTimeline({ onAddAudioLayer, onEditAudioLayers: () => {} });
    const file = new File(['RIFF'], 'giggle.wav', { type: 'audio/wav' });
    fireEvent.change(screen.getByLabelText('Add an audio layer at the playhead'), { target: { files: [file] } });
    expect(onAddAudioLayer).toHaveBeenCalledWith(file, 0);
    rerender(<ShotTimeline project={{ ...project, audioLayers: [voice, added] }} shotName={(scene) => `Shot ${scene.sceneId}`}
      onOpenShot={() => {}} onSeek={() => {}} onAddAudioLayer={onAddAudioLayer} onEditAudioLayers={() => {}} />);
    await waitFor(() => expect(screen.getByRole('region', { name: 'Audio layer giggle' })).toBeInTheDocument());
  });
});

describe('ShotTimeline audio layer tools', () => {
  const tools = (extra = {}) => ({ onSplit: vi.fn(), onDuplicate: vi.fn(), onIsolate: vi.fn(), onUseOriginal: vi.fn(), isolation: { active: false }, ...extra });
  const open = (props) => {
    renderTimeline({ onEditAudioLayers: () => {}, ...props });
    const block = screen.getByRole('slider', { name: /^Audio layer sky line/ });
    fireEvent.pointerDown(block, { clientX: 90, pointerId: 1, button: 0 });
    fireEvent.pointerUp(block, { clientX: 90, pointerId: 1 });
  };

  it('splits and duplicates the layer at the playhead and starts voice isolation', () => {
    const audioLayerTools = tools();
    open({ audioLayerTools });
    fireEvent.click(screen.getByRole('button', { name: /Split at playhead/ }));
    expect(audioLayerTools.onSplit).toHaveBeenCalledWith('layer-1', 0);
    fireEvent.click(screen.getByRole('button', { name: /Duplicate/ }));
    expect(audioLayerTools.onDuplicate).toHaveBeenCalledWith('layer-1', 0);
    fireEvent.click(screen.getByRole('button', { name: /Isolate voice/ }));
    expect(audioLayerTools.onIsolate).toHaveBeenCalledWith('layer-1');
    expect(screen.queryByRole('button', { name: /Use original/ })).toBeNull();
    expect(screen.queryByText('voice only')).toBeNull();
  });

  it('shows the layer\'s isolation progress with Cancel, and holds other layers back while it runs', () => {
    const cancel = vi.fn();
    const running = { active: true, context: { layerId: 'layer-1' }, stage: 'separating', percent: 40, stageLabel: 'Isolating the voice…', jobId: 'job-1', cancel };
    open({ audioLayerTools: tools({ isolation: running }) });
    const button = screen.getByRole('button', { name: /Isolating the voice… 40%/ });
    expect(button).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(cancel).toHaveBeenCalled();
  });

  it('disables Isolate voice on a layer while another layer\'s job runs', () => {
    open({ audioLayerTools: tools({ isolation: { active: true, context: { layerId: 'other' }, stageLabel: 'Isolating the voice…' } }) });
    expect(screen.getByRole('button', { name: /Isolate voice/ })).toBeDisabled();
  });

  it('marks a layer on its isolated stem "voice only" and offers Use original', () => {
    const isolated = { ...voice, filename: 'stem-vocals.wav', originalFilename: voice.filename, originalDurationSec: 2 };
    const audioLayerTools = tools();
    open({ project: { ...project, audioLayers: [isolated] }, audioLayerTools });
    expect(screen.getByRole('slider', { name: 'Audio layer sky line (voice only)' })).toBeInTheDocument();
    expect(screen.getAllByText('voice only').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: /Isolate voice/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Use original/ }));
    expect(audioLayerTools.onUseOriginal).toHaveBeenCalledWith('layer-1');
  });

  it('shows no edit tools without them', () => {
    open({});
    expect(screen.queryByRole('button', { name: /Split at playhead/ })).toBeNull();
  });
});

// A stand-in for the preview's song player: a media element marked as the song's clock.
// It plays what the preview plays: the project's layers and its clip-sound shots.
function Dock({ layers = [], scenes = [], enabled = true, songRef }) {
  const rootRef = useRef(null);
  useAudioLayerPlayback(rootRef, usePreviewSounds({ audioLayers: layers, scenes }), enabled);
  return <div ref={rootRef}><audio ref={songRef} data-song-clock="0" /></div>;
}

describe('useAudioLayerPlayback', () => {
  let made;
  beforeEach(() => {
    made = [];
    vi.useFakeTimers();
    vi.stubGlobal('Audio', vi.fn(function FakeAudio(src) {
      const el = { src, paused: true, currentTime: 0, duration: 2, volume: 1, playbackRate: 1,
        play: vi.fn(async () => { el.paused = false; }), pause: vi.fn(() => { el.paused = true; }),
        removeAttribute: vi.fn(), load: vi.fn() };
      made.push(el);
      return el;
    }));
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

  const songAt = (song, t, playing) => {
    Object.defineProperty(song, 'currentTime', { configurable: true, value: t });
    Object.defineProperty(song, 'paused', { configurable: true, value: !playing });
    fireEvent(song, new Event(playing ? 'play' : 'pause'));
  };

  it('stops a playing clip and restores the song when a paused opening takes over the clock', async () => {
    getVideoHistoryItem.mockResolvedValue({ filename: 'take-1.mp4' });
    const songRef = { current: null };
    const shot = { sceneId: 's', startSec: 0, endSec: 3, videoHistoryId: 'vh-1', clipSound: { volume: 1, musicLevel: 0.5 } };
    render(<Dock songRef={songRef} scenes={[shot]} />);
    await act(async () => {});
    const song = songRef.current;
    song.dataset.songStart = '-3';
    song.volume = 0.8;
    songAt(song, 1, true);
    expect(song.volume).toBeCloseTo(0.4);
    const opening = document.createElement('audio');
    opening.dataset.songClock = '-3';
    opening.volume = 0.6;
    song.after(opening);
    delete song.dataset.songClock;
    songAt(song, 1, false);
    expect(made[0].paused).toBe(true);
    expect(song.volume).toBeCloseTo(0.8);
    expect(opening.volume).toBeCloseTo(0.6);
  });

  it('starts a layer when the song reaches it, from the right point in its file, and stops it with the song', () => {
    const songRef = { current: null };
    render(<Dock songRef={songRef} layers={[{ ...voice, volume: 0.5 }, { ...voice, id: 'muted', muted: true }]} />);
    expect(made).toHaveLength(1);
    const [layer] = made;
    expect(layer.src).toBe('/data/music/music-example.wav');

    songAt(songRef.current, 3, true);
    expect(layer.play).not.toHaveBeenCalled();
    // A second later the song reaches the layer and the cue fires.
    Object.defineProperty(songRef.current, 'currentTime', { configurable: true, value: 4 });
    act(() => { vi.advanceTimersByTime(1000); });
    expect(layer.play).toHaveBeenCalled();
    expect(layer.volume).toBe(0.5);

    songAt(songRef.current, 5, true);
    expect(layer.currentTime).toBe(1);
    songAt(songRef.current, 5, false);
    expect(layer.paused).toBe(true);
  });

  it('prepares the next line during playback, mixes the overlap and stops just the trimmed line at its out point', () => {
    const songRef = { current: null };
    const second = { ...voice, id: 'second', startSec: 5, filename: 'music-next.wav' };
    render(<Dock songRef={songRef} layers={[{ ...voice, outSec: 1.2 }, second, { ...voice, id: 'later', startSec: 15 }]} />);
    const [first, next, later] = made;
    expect(next.preload).toBe('none');
    const song = songRef.current;
    songAt(song, 4.5, true);
    expect(next.preload).toBe('auto');
    expect(later.preload).toBe('none');
    expect(next.play).not.toHaveBeenCalled();
    Object.defineProperty(song, 'currentTime', { configurable: true, value: 5 });
    act(() => { vi.advanceTimersByTime(500); });
    expect([first.paused, next.paused, song.volume]).toEqual([false, false, 1]);
    Object.defineProperty(song, 'currentTime', { configurable: true, value: 5.21 });
    act(() => { vi.advanceTimersByTime(210); });
    expect([first.paused, next.paused, song.volume]).toEqual([true, false, 1]);
    expect(next.play).toHaveBeenCalledTimes(1);
  });

  it('applies voice cleanup and gain to this layer without ducking the song', () => {
    const node = () => ({ connect: vi.fn(), disconnect: vi.fn() });
    const source = node();
    const gain = { ...node(), gain: { value: 0 } };
    const filter = { ...node(), frequency: { value: 0 } };
    const compressor = { ...node(), threshold: {}, knee: {}, ratio: {}, attack: {}, release: {} };
    vi.stubGlobal('AudioContext', function Context() {
      this.destination = node();
      this.createMediaElementSource = () => source;
      this.createGain = () => gain;
      this.createBiquadFilter = () => filter;
      this.createDynamicsCompressor = () => compressor;
    });
    const songRef = { current: null };
    const { rerender } = render(<Dock songRef={songRef} layers={[{ ...voice, voiceEnhance: true }]} />);
    const song = songRef.current;
    song.volume = 0.8;
    songAt(song, 4.3, true);
    expect([filter.type, filter.frequency.value, compressor.ratio.value]).toEqual(['highpass', 85, 3]);
    expect(source.connect).toHaveBeenLastCalledWith(filter);
    // The compressor already supplies 9.6 dB of the intended 12 dB makeup.
    expect(gain.gain.value).toBeCloseTo(1.318);
    expect(song.volume).toBe(0.8);
    rerender(<Dock songRef={songRef} layers={[voice]} />);
    expect(source.connect).toHaveBeenLastCalledWith(gain);
    expect(gain.gain.value).toBe(1);
    expect(song.volume).toBe(0.8);
  });

  it('plays a trimmed layer from its in point for its trimmed span', () => {
    const songRef = { current: null };
    render(<Dock songRef={songRef} layers={[{ ...voice, inSec: 0.5, outSec: 1.5 }]} />);
    const [layer] = made;
    songAt(songRef.current, 4.25, true);
    expect(layer.play).toHaveBeenCalled();
    expect(layer.currentTime).toBe(0.75);
    songAt(songRef.current, 5.2, true);
    expect(layer.paused).toBe(true);
  });

  it('stays silent while the preview plays a render, which has the layers mixed in', () => {
    const songRef = { current: null };
    render(<Dock songRef={songRef} layers={[voice]} enabled={false} />);
    songAt(songRef.current, 4.5, true);
    expect(made).toHaveLength(0);
  });
  it('plays a shot\'s clip sound from its clip, fading in and dipping the song, and restores the song after', async () => {
    getVideoHistoryItem.mockResolvedValue({ filename: 'take-1.mp4' });
    const songRef = { current: null };
    const shot = { sceneId: 's2', startSec: 10, endSec: 14, videoHistoryId: 'vh-1', clipSound: { volume: 0.8, musicLevel: 0.5, fadeInSec: 2 } };
    const reversed = { ...shot, sceneId: 's3', videoHistoryId: 'vh-2', reverse: true };
    render(<Dock songRef={songRef} scenes={[shot, reversed]} />);
    await act(async () => {});
    expect(getVideoHistoryItem).toHaveBeenCalledWith('vh-1', { silent: true });
    expect(made.map((el) => el.src)).toEqual(['/data/videos/take-1.mp4']);
    const [clip] = made;
    Object.defineProperty(clip, 'duration', { configurable: true, value: 8 });

    songRef.current.volume = 1;
    songAt(songRef.current, 11, true);
    // One second into the shot: one second into its clip, half way up its fade, the song half way down its dip.
    expect(clip.play).toHaveBeenCalled();
    expect(clip.currentTime).toBe(1);
    expect(clip.volume).toBeCloseTo(0.4);
    expect(songRef.current.volume).toBeCloseTo(0.75);

    songAt(songRef.current, 12.5, true);
    expect(clip.volume).toBeCloseTo(0.8);
    expect(songRef.current.volume).toBeCloseTo(0.5);

    songAt(songRef.current, 15, true);
    expect(clip.paused).toBe(true);
    expect(songRef.current.volume).toBe(1);
  });
});

describe('fadeEnvelope', () => {
  it('rises over the fade in, holds, falls over the fade out, and is silent outside the sound', () => {
    expect(fadeEnvelope(0.5, 4, 1, 2)).toBe(0.5);
    expect(fadeEnvelope(1.5, 4, 1, 2)).toBe(1);
    expect(fadeEnvelope(3, 4, 1, 2)).toBe(0.5);
    expect(fadeEnvelope(2, 4)).toBe(1);
    expect(fadeEnvelope(-0.1, 4)).toBe(0);
    expect(fadeEnvelope(4.1, 4)).toBe(0);
  });
});

