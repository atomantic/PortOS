import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { createDockPane } from '../../lib/dockLayout.js';
import { filmScript } from '../../lib/filmScript.js';

const timeline = vi.hoisted(() => ({ props: null }));
vi.mock('../../hooks/useSocketResource', () => ({ useSocketResource: () => ({ data: null }) }));
vi.mock('../musicVideo/shot/ShotTimeline', () => ({ default: (props) => { timeline.props = props; return null; } }));
vi.mock('./useFilmTakeShortfalls.js', () => ({ useFilmTakeFacts: () => ({ shortfalls: new Map(), models: new Map(), durations: new Map([['short.mp4', 3]]) }) }));
vi.mock('./useFilmPromptCast.js', () => ({ default: () => ({}) }));
vi.mock('./useFilmPrevizCatalog.js', () => ({ default: () => ({}) }));
vi.mock('../../hooks/useFilmPlayheadFrame.js', () => ({ default: () => null }));

const { default: FilmWorkspace } = await import('./FilmWorkspace.jsx');

const text = '[[SHOT a 4s]]\nOne.\n\n[[SHOT b 6s]]\nTwo.';

describe('Film Stage transport in one column (#27405)', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it.each(['dissolve', 'beat-toggle'])('previews a %s with the incoming shot frame and clears it on selection', (style) => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(390);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    const body = '[[SHOT a 4s]]\n[[TAKE long.mp4]]\nOne.\n\n[[SHOT b 6s]]\n[[TAKE long.mp4]]\nTwo.';
    render(
      <MemoryRouter>
        <FilmWorkspace workId="w1" title="T" body={body} plan={filmScript(body)} shotId={null} reading={false}
          onReplaceBody={vi.fn()} onChange={vi.fn()} onSave={vi.fn()} onView={vi.fn()} takes={{}} setTakes={vi.fn()}
          dockLayout={createDockPane('main', ['stage', 'timeline'], 'stage')} onDockLayoutChange={vi.fn()}
          soundtrack={{ tracks: [], voices: {}, clearOverrun: vi.fn() }}
          finishing={{ shots: { a: { cutEffect: { style, overlapSec: 1 } }, b: { clipStartSec: 7, mirror: true, framing: { fit: 'crop', x: 75, y: 50 } } } }} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('tab', { name: 'Timeline' }));
    act(() => timeline.props.onPreview(3.6, false));
    fireEvent.click(screen.getByRole('tab', { name: 'Stage' }));
    const incoming = screen.getByTestId('film-cut-incoming');
    expect(incoming).toHaveAttribute('src', '/data/video-poster-thumbnails/long.at-70.webp');
    expect(incoming).toHaveStyle({ objectFit: 'cover', objectPosition: '25% 50%', transform: 'scaleX(-1)' });
    fireEvent.error(incoming);
    expect(incoming.style.visibility).toBe('hidden');
    Object.defineProperties(incoming, { complete: { value: true }, naturalWidth: { value: 512 } });
    fireEvent.load(incoming);
    expect(incoming.style.visibility).toBe('visible');
    fireEvent.click(screen.getByRole('button', { name: 'Next shot' }));
    expect(screen.getByTestId('film-cut-incoming').style.visibility).toBe('hidden');
    expect(screen.getByRole('status', { name: 'Stage playhead time' })).toHaveTextContent('0:04 / 0:10');
  });

  // Selecting a shot lands on its first frame, half of which is the picture the shot before it ended on.
  it.each([
    ['clips from their start', 'one.mp4', {}, {}, '/data/video-poster-thumbnails/one.at-39.webp', '/data/video-poster-thumbnails/two.at-0.webp'],
    ['a clip that is not an MP4', 'one.webm', {}, {}, '/data/video-thumbnails/one.jpg', '/data/video-poster-thumbnails/two.at-0.webp'],
    ['a trimmed clip at half speed', 'one.mp4', { clipStartSec: 1, speedFps: -12 }, { clipStartSec: 2 }, '/data/video-poster-thumbnails/one.at-29.webp', '/data/video-poster-thumbnails/two.at-20.webp'],
    ['a clip that holds its last frame', 'short.mp4', { holdLastFrame: true }, {}, '/data/video-poster-thumbnails/short.at-29.webp', '/data/video-poster-thumbnails/two.at-0.webp'],
    ['reversed clips', 'one.mp4', { clipStartSec: 1.5, reverse: true }, { reverse: true }, '/data/video-poster-thumbnails/one.at-15.webp', '/data/video-poster-thumbnails/two.at-59.webp'],
  ])('blends the pictures on both sides of a dissolve when seeking to it: %s', (_name, file, a, b, endedOn, startsOn) => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(390);
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
    vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(true);
    vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(320);
    vi.spyOn(HTMLImageElement.prototype, 'naturalHeight', 'get').mockReturnValue(180);
    vi.spyOn(HTMLCanvasElement.prototype, 'getBoundingClientRect').mockReturnValue({ width: 320, height: 180 });
    const drawn = new Map();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function () {
      return { fillRect() {}, save() {}, restore() {}, translate() {}, scale() {}, drawImage: (source) => drawn.set(this, source) };
    });
    const body = `[[SHOT a 4s]]\n[[TAKE ${file}]]\nOne.\n\n[[SHOT b 6s]]\n[[TAKE two.mp4]]\nTwo.`;
    render(
      <MemoryRouter>
        <FilmWorkspace workId="w1" title="T" body={body} plan={filmScript(body)} shotId={null} reading={false}
          onReplaceBody={vi.fn()} onChange={vi.fn()} onSave={vi.fn()} onView={vi.fn()} takes={{}} setTakes={vi.fn()}
          dockLayout={createDockPane('main', ['stage', 'timeline'], 'stage')} onDockLayoutChange={vi.fn()}
          soundtrack={{ tracks: [], voices: {}, clearOverrun: vi.fn() }}
          finishing={{ shots: { a: { ...a, cutEffect: { style: 'dissolve', overlapSec: 1 } }, b } }} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('tab', { name: 'Timeline' }));
    act(() => timeline.props.onPreview(3.6, false));
    fireEvent.click(screen.getByRole('tab', { name: 'Stage' }));
    expect(screen.getByTestId('film-cut-incoming')).toHaveAttribute('src', startsOn);
    fireEvent.click(screen.getByRole('button', { name: 'Next shot' }));
    const outgoing = screen.getByTestId('film-cut-outgoing');
    expect(outgoing.style.visibility).toBe('visible');
    expect(Number(outgoing.style.opacity)).toBeCloseTo(0.5, 5);
    expect(drawn.get(drawn.get(outgoing)).getAttribute('src')).toBe(endedOn);
  });

  it('keeps the mobile Stage on the incoming cut while its video buffers and resumes the shared mix', () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(390);
    vi.useFakeTimers({ toFake: ['performance', 'requestAnimationFrame', 'cancelAnimationFrame'] });
    const body = '[[SHOT a 1s]]\n[[TAKE first.mp4]]\nFirst.\n\n[[SHOT b 3s]]\n[[TAKE second.mp4]]\nSecond.';
    const { container } = render(
      <MemoryRouter>
        <FilmWorkspace workId="w1" title="T" body={body} plan={filmScript(body)} shotId={null} reading={false}
          onReplaceBody={vi.fn()} onChange={vi.fn()} onSave={vi.fn()} onView={vi.fn()} takes={{}} setTakes={vi.fn()}
          dockLayout={createDockPane('main', ['stage', 'timeline'], 'stage')} onDockLayoutChange={vi.fn()}
          soundtrack={{ tracks: [{ role: 'score', filename: 'score.wav', label: 'Score', offsetSec: 0, gain: 1 }], voices: {}, clearOverrun: vi.fn() }} />
      </MemoryRouter>,
    );
    const [first, second] = container.querySelectorAll('[data-preview-picture] video');
    const audio = container.querySelector('audio[data-soundtrack="score"]');
    const setReady = (media, initial) => {
      let ready = initial;
      let paused = true;
      Object.defineProperties(media, {
        duration: { value: 10 },
        readyState: { get: () => ready },
        paused: { get: () => paused },
        play: { value: () => { paused = false; return Promise.resolve(); } },
        pause: { value: () => { paused = true; } },
      });
      return (value) => { ready = value; };
    };
    setReady(first, 4);
    setReady(audio, 4);
    const incomingReady = setReady(second, 1);
    const advance = (ms) => { for (let i = 0; i < ms; i += 50) act(() => vi.advanceTimersByTime(50)); };
    fireEvent.loadedData(first);
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    advance(1150);
    expect(container.querySelector('[data-preview-picture] video[aria-label]')).toBe(second);
    expect(screen.getByText('Buffering preview…')).toBeVisible();
    expect(first).toBeVisible();
    expect(second).not.toBeVisible();
    expect(audio.paused).toBe(true);
    const clock = screen.getByRole('status', { name: 'Stage playhead time' });
    expect(clock).toHaveTextContent('0:01 / 0:04');
    advance(2000);
    expect(clock).toHaveTextContent('0:01 / 0:04');
    incomingReady(4);
    fireEvent.loadedData(second);
    fireEvent.canPlay(second);
    advance(1150);
    expect(screen.queryByText('Buffering preview…')).not.toBeInTheDocument();
    expect(second).toBeVisible();
    expect(first).not.toBeInTheDocument();
    expect(clock).toHaveTextContent('0:02 / 0:04');
    expect(audio.paused).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    expect(audio.paused).toBe(true);
  });

  it('plays, pauses and steps shots on the Stage, on the same playback as the Timeline', () => {
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(390);
    vi.useFakeTimers();
    render(
      <MemoryRouter>
        <FilmWorkspace workId="w1" title="T" body={text} plan={filmScript(text)} shotId={null} reading={false}
          onReplaceBody={vi.fn()} onChange={vi.fn()} onSave={vi.fn()} onView={vi.fn()} takes={{}} setTakes={vi.fn()}
          dockLayout={createDockPane('main', ['stage', 'timeline'], 'stage')} onDockLayoutChange={vi.fn()}
          soundtrack={{ tracks: [], voices: {}, clearOverrun: vi.fn() }} />
      </MemoryRouter>,
    );
    const transport = () => screen.getByRole('group', { name: 'Stage transport' });
    const clock = () => screen.getByRole('status', { name: 'Stage playhead time' });
    const press = (name) => fireEvent.click(screen.getByRole('button', { name }));
    expect(transport().closest('[data-dock-single-column]')).not.toBeNull();

    press('Play');
    for (let i = 0; i < 21; i += 1) act(() => vi.advanceTimersByTime(100));
    expect(clock()).toHaveTextContent('0:02 / 0:10');

    // Opening the Timeline leaves the same clock running; pausing there shows on the Stage.
    fireEvent.click(screen.getByRole('tab', { name: 'Timeline' }));
    expect(timeline.props.songClock().playing).toBe(true);
    act(() => timeline.props.onPreview(3, false));
    fireEvent.click(screen.getByRole('tab', { name: 'Stage' }));
    expect(clock()).toHaveTextContent('0:03 / 0:10');

    // And the other way round.
    act(() => timeline.props.onPreview(3, true));
    press('Pause');
    expect(timeline.props.songClock().playing).toBe(false);

    press('Next shot');
    expect(clock()).toHaveTextContent('0:04 / 0:10');
    expect(screen.getByRole('button', { name: 'Next shot' })).toBeDisabled();
    press('Previous shot');
    expect(clock()).toHaveTextContent('0:00 / 0:10');
    expect(screen.getByRole('button', { name: 'Previous shot' })).toBeDisabled();
  });
});
