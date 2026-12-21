import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import { filmScript } from '../../lib/filmScript.js';
import { createDockPane } from '../../lib/dockLayout.js';

const playback = vi.hoisted(() => ({ current: null }));

vi.mock('../../hooks/useSocketResource', () => ({ useSocketResource: () => ({ data: null }) }));
vi.mock('../ui/Toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));
vi.mock('../ui/dock/DockWorkspace.jsx', () => ({ default: () => null }));
vi.mock('./useFilmTakeShortfalls.js', () => ({ default: () => new Map() }));
vi.mock('./useFilmPromptCast.js', () => ({ default: () => ({}) }));
vi.mock('./useFilmPrevizCatalog.js', () => ({ default: () => ({}) }));
vi.mock('../../hooks/useFilmPlayheadFrame.js', () => ({ default: () => null }));
// Spy on the real hook's return so the test can read the registry and the alerts.
vi.mock('./useFilmPlayback', async () => {
  const actual = await vi.importActual('./useFilmPlayback.js');
  return { default: (...args) => { playback.current = actual.default(...args); return playback.current; } };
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
