import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { filmCuePicture } from '../../../../server/lib/film/soundtrack/cuePicture.js';
import { filmScript } from '../../lib/filmScript.js';
import { createDockPane } from '../../lib/dockLayout.js';

const playback = vi.hoisted(() => ({ current: null, panel: null }));

vi.mock('../../hooks/useSocketResource', () => ({ useSocketResource: () => ({ data: null }) }));
vi.mock('../ui/Toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));
vi.mock('../ui/dock/DockWorkspace.jsx', () => ({ default: ({ panels }) => panels.find(panel => panel.id === playback.panel)?.content }));
vi.mock('../../services/apiImageVideo.js', () => ({ getVideoGenModelContext: async () => ({ usableBackends: [], models: [] }) }));
vi.mock('../../services/apiTakeRepairPins.js', () => ({ takeRepairPinApi: () => ({ read: async () => ({ pins: {} }) }) }));
vi.mock('../../lib/router/index.js', async original => ({ ...await original(), Link: ({ children }) => <a>{children}</a> }));
vi.mock('./useFilmTakeShortfalls.js', () => ({ useFilmTakeFacts: () => ({ shortfalls: new Map(), models: new Map() }) }));
vi.mock('./useFilmPromptCast.js', () => ({ default: () => ({}) }));
vi.mock('./useFilmPrevizCatalog.js', () => ({ default: () => ({}) }));
vi.mock('../../hooks/useFilmPlayheadFrame.js', () => ({ default: () => null }));
// Spy on the real hook's return so the test can read the registry and the alerts.
vi.mock('./useFilmPlayback', async () => {
  const actual = await vi.importActual('./useFilmPlayback.js');
  return { ...actual, default: (...args) => { playback.current = actual.default(...args); return playback.current; } };
});

const { default: FilmWorkspace } = await import('./FilmWorkspace.jsx');

const text = '[[SHOT a 4s]]\nOne.';
const track = { role: 'score', filename: 'score.wav', label: 'Score', offsetSec: 0, gain: 1, muted: false };

function mount(tracks) {
  const props = {
    workId: 'w1', title: 'T', body: text, plan: filmScript(text), shotId: null, reading: false,
    onReplaceBody: vi.fn(), onChange: vi.fn(), onSave: vi.fn(), onView: vi.fn(),
    dockLayout: createDockPane('main', ['timeline']), onDockLayoutChange: vi.fn(),
    takes: {}, setTakes: vi.fn(),
  };
  const soundtrack = (list) => ({ tracks: list, voices: {}, clearOverrun: vi.fn() });
  const view = render(<FilmWorkspace {...props} soundtrack={soundtrack(tracks)} />);
  return { ...view, setTracks: (list) => view.rerender(<FilmWorkspace {...props} soundtrack={soundtrack(list)} />) };
}

describe('Film soundtrack <audio> lifecycle (#24896)', () => {
  it('plays both tracks on one audio clock, boosts only the voice and releases its node when removed', () => {
    const gains = [];
    const opened = vi.fn();
    const createSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }));
    vi.stubGlobal('AudioContext', function Context() {
      opened();
      this.createGain = () => {
        const node = { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
        gains.push(node);
        return node;
      };
      this.createMediaElementSource = createSource;
    });
    try {
      const voice = { ...track, id: 'line', role: 'voiceover', filename: 'mic.wav', gain: 3.981 };
      const score = { ...track, gain: 0.35 };
      const { setTracks } = mount([score, voice]);
      const audio = playback.current.trackMedia.current.get('line');
      expect(audio.volume).toBe(1);
      expect(opened).not.toHaveBeenCalled();
      act(() => playback.current.preview(0, true));
      expect(opened).toHaveBeenCalledOnce();
      fireEvent.play(audio);
      expect(createSource).toHaveBeenCalledExactlyOnceWith(audio);
      const scoreAudio = playback.current.trackMedia.current.get('score');
      fireEvent.play(scoreAudio);
      expect(createSource).toHaveBeenLastCalledWith(scoreAudio);
      expect(opened).toHaveBeenCalledOnce();
      const [gain, scoreGain] = gains;
      expect(scoreGain.gain.value).toBe(0.35);
      expect(gain.gain.value).toBe(3.981);
      setTracks([score, { ...voice, gain: 0.5, muted: true }]);
      expect(audio.muted).toBe(true);
      expect(gain.gain.value).toBe(0.5);
      expect(gain.disconnect).not.toHaveBeenCalled();
      setTracks([score]);
      expect(gain.disconnect).toHaveBeenCalledOnce();
      expect(scoreGain.disconnect).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it('clears a track\'s missing-audio error once its metadata loads', () => {
    const { container } = mount([track]);
    const audio = container.querySelector('audio[data-soundtrack="score"]');
    fireEvent.error(audio);
    expect(playback.current.trackErrors['score.wav']).toBe(true);
    fireEvent.loadedMetadata(audio);
    expect(playback.current.trackErrors['score.wav']).toBeUndefined();
  });

  it('forgets a removed track\'s element', () => {
    const { setTracks } = mount([track]);
    expect(playback.current.trackMedia.current.has('score')).toBe(true);
    setTracks([]);
    expect(playback.current.trackMedia.current.has('score')).toBe(false);
  });

  it('keeps the replacement element when a track is rebound to another file', () => {
    const { container, setTracks } = mount([track]);
    setTracks([{ ...track, filename: 'other.wav' }]);
    const audio = container.querySelector('audio[data-soundtrack="score"]');
    expect(playback.current.trackMedia.current.get('score')).toBe(audio);
  });
});

it('loops only the overlapping film layers with the shot and leaves the Stage parked', async () => {
  const body = '[[SHOT pre 2s]]\nBefore.\n[[SHOT a 1s]]\n[[TAKE a.mp4]]\nOne.\n[[SHOT b 2s]]\nAfter.';
  const tracks = [
    { ...track, gain: 0.4 },
    { ...track, id: 'cue', role: 'effects', anchorShotId: 'a', offsetSec: 0.25, endSec: 0.5 },
    { ...track, id: 'later', role: 'effects', anchorShotId: 'b' },
    { ...track, id: 'quiet', role: 'effects', muted: true },
  ];
  playback.panel = 'stage';
  vi.useFakeTimers({ toFake: ['performance', 'requestAnimationFrame', 'cancelAnimationFrame'] });
  try {
    const { container } = render(<FilmWorkspace workId="w1" title="T" body={body} plan={filmScript(body)} shotId="a"
      reading={false} onReplaceBody={vi.fn()} onChange={vi.fn()} onSave={vi.fn()} onView={vi.fn()}
      dockLayout={createDockPane('main', ['stage'])} onDockLayoutChange={vi.fn()} takes={{}} setTakes={vi.fn()}
      soundtrack={{ tracks, voices: {}, clearOverrun: vi.fn() }} />);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Shot editor' })); });
    const dialog = screen.getByRole('dialog', { name: 'Shot editor' });
    const player = within(dialog);
    const video = dialog.querySelector('video[data-ready]');
    const layers = Array.from(container.querySelectorAll('audio[data-soundtrack]'));
    const [score, cue, later, quiet] = layers;
    for (const media of [video, ...layers]) {
      let paused = true;
      Object.defineProperties(media, {
        duration: { value: 10 }, readyState: { value: 4 }, paused: { get: () => paused },
        play: { value: vi.fn(async () => { paused = false; }) },
        pause: { value: vi.fn(() => { paused = true; }) },
      });
      fireEvent.loadedMetadata(media);
    }
    const tick = time => act(() => { video.currentTime = time; vi.advanceTimersByTime(20); });
    fireEvent.click(player.getByRole('button', { name: 'Play cut' }));
    expect(score.paused).toBe(false);
    expect(score.currentTime).toBeCloseTo(2);
    expect(cue.paused).toBe(true);
    tick(0.5);
    expect(cue.currentTime).toBeCloseTo(0.25);
    expect(cue.paused).toBe(false);
    tick(0.75);
    expect(cue.paused).toBe(true);
    tick(1);
    expect(score.currentTime).toBeCloseTo(2);
    expect(later.play).not.toHaveBeenCalled();
    expect(quiet.play).not.toHaveBeenCalled();
    expect(playback.current.read()).toEqual({ t: 2, playing: false });
    const mix = player.getByRole('checkbox', { name: 'Film audio' });
    fireEvent.click(mix);
    expect(score.paused).toBe(true);
    expect(video.paused).toBe(false);
    tick(0.4);
    fireEvent.click(mix);
    expect(score.currentTime).toBeCloseTo(2.4);
    expect(cue.currentTime).toBeCloseTo(0.15);
    fireEvent.click(player.getByRole('button', { name: 'Close' }));
    expect(layers.every(media => media.paused)).toBe(true);
  } finally {
    vi.useRealTimers();
    playback.panel = null;
  }
});

  it('auditions a generated cue through the real picture-clock player alongside the saved mix', () => {
    const body = '[[SHOT pre 2s]]\nBefore.\n[[SHOT a 5s]]\n[[TAKE a.mp4]]\nOne.';
    const plan = filmScript(body);
    const candidate = { id: 'generated', status: 'imported', role: 'effects', model: 'seed-audio-1.5', filename: 'cue.wav',
      picture: filmCuePicture(plan.scenes, {}, 'a', 'a'), prompt: 'sound', additions: [], durationSec: 4, size: 1024, credits: null };
    const soundtrack = { available: true, tracks: [track], voices: {}, audioCue: candidate, canAddCue: true, clearOverrun: vi.fn() };
    playback.panel = 'soundtrack';
    try {
      const { container } = render(<FilmWorkspace workId="w1" activeDraftId="draft" drafts={[{ id: 'draft', contentHash: 'hash' }]}
        title="T" body={body} plan={plan} shotId="a" reading={false} onReplaceBody={vi.fn()} onChange={vi.fn()} onSave={vi.fn()} onView={vi.fn()}
        dockLayout={createDockPane('main', ['soundtrack'])} onDockLayoutChange={vi.fn()} takes={{}} setTakes={vi.fn()} soundtrack={soundtrack} />);
      const section = within(screen.getByRole('region', { name: 'Generate audio for shot range' }));
      fireEvent.change(section.getByLabelText('Cue level'), { target: { value: '0.6' } });
      fireEvent.click(section.getByRole('button', { name: 'Audition with picture and mix' }));
      expect(playback.current.position).toEqual({ t: 2, playing: true });
      const audio = container.querySelector('audio[data-soundtrack="audition-generated"]');
      expect(audio.volume).toBe(0.6);
      expect(container.querySelector('audio[data-soundtrack="score"]')).toBeTruthy();
      expect(soundtrack.tracks).toEqual([track]);
      // The four-second cue stops at 6s, a second before the film ends, and fades like a saved one.
      // Parked rather than playing: this test runs on the real clock.
      act(() => playback.current.preview(5.75));
      expect(audio.volume).toBeCloseTo(0.3);
      fireEvent.click(section.getByRole('button', { name: 'Stop audition' }));
      expect(container.querySelector('audio[data-soundtrack="audition-generated"]')).toBeNull();
      expect(playback.current.position.playing).toBe(false);
    } finally { playback.panel = null; }
  });

// The export fades a stopped cue over its last half second (#28621).
it('fades a stopped cue on the Stage as the picture clock reaches its stop', () => {
  vi.useFakeTimers({ toFake: ['performance', 'requestAnimationFrame', 'cancelAnimationFrame'] });
  try {
    mount([{ ...track, gain: 0.8, endSec: 2 }, { ...track, id: 'open', role: 'effects', gain: 0.8 }]);
    const [stopped, open] = ['score', 'open'].map((key) => {
      const media = playback.current.trackMedia.current.get(key);
      let paused = true;
      Object.defineProperties(media, {
        duration: { value: 10 }, readyState: { value: 4 }, paused: { get: () => paused },
        play: { value: vi.fn(async () => { paused = false; }) },
        pause: { value: vi.fn(() => { paused = true; }) },
      });
      return media;
    });
    const advance = (ms) => act(() => { vi.advanceTimersByTime(ms); });
    act(() => playback.current.preview(1, true));
    expect(stopped.volume).toBe(0.8);
    advance(752);
    expect(stopped.paused).toBe(false);
    expect(stopped.volume).toBeCloseTo(0.4, 1);
    expect(open.volume).toBe(0.8);
    advance(320);
    expect(stopped.paused).toBe(true);
    // Seeking back before the fade restores the set level.
    act(() => playback.current.preview(0.5));
    expect(stopped.volume).toBe(0.8);
  } finally { vi.useRealTimers(); }
});
