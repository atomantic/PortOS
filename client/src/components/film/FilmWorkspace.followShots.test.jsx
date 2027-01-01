import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { createDockPane } from '../../lib/dockLayout.js';
import { filmScript } from '../../lib/filmScript.js';
import { followShotsLayout, followShotsPieces } from '../../../../server/lib/film/soundtrack/followShots.js';
import { buildFilmFollowShots } from '../../services/apiFilm';

const timeline = vi.hoisted(() => ({ props: null }));
vi.mock('../../services/apiFilm', async original => ({ ...await original(), buildFilmFollowShots: vi.fn() }));
vi.mock('../../hooks/useSocketResource', () => ({ useSocketResource: () => ({ data: null }) }));
vi.mock('../ui/Toast', () => ({ default: { error: vi.fn(), success: vi.fn() } }));
vi.mock('../musicVideo/shot/ShotTimeline', () => ({ default: (props) => { timeline.props = props; return null; } }));
vi.mock('../ui/dock/DockWorkspace.jsx', () => ({
  default: ({ panels }) => <div>{['soundtrack', 'timeline'].map(id => <div key={id}>{panels.find(panel => panel.id === id).content}</div>)}</div>,
}));
vi.mock('./useFilmTakeShortfalls.js', () => ({ default: () => new Map(), useFilmTakeFacts: () => ({ shortfalls: new Map(), models: new Map() }) }));
vi.mock('./useFilmPromptCast.js', () => ({ default: () => ({}) }));
vi.mock('./useFilmPrevizCatalog.js', () => ({ default: () => ({}) }));
vi.mock('../../hooks/useFilmPlayheadFrame.js', () => ({ default: () => null }));

const { default: FilmWorkspace } = await import('./FilmWorkspace.jsx');

const script = (...ids) => ids.map(id => `[[SHOT ${id} 2s]]\nLine.`).join('\n');
const track = { role: 'effects', filename: 'sound.wav', label: 'Sound', offsetSec: 1.5, gain: 1, muted: false,
  followShots: { pieces: followShotsPieces(filmScript(script('a', 'b')), null) } };
const layout = (...ids) => followShotsLayout(filmScript(script(...ids)), null, track.followShots);
const answer = (body, extra) => ({ tracks: [{ key: 'effects', source: 'sound.wav', layout: layout(...body), ...extra }] });
const patch = vi.fn();
const splitShot = vi.fn();

function view(ids, { contentHash = 'h1', dirty = false, item = track } = {}) {
  const text = script(...ids);
  return (
    <MemoryRouter>
      <FilmWorkspace workId="w1" title="T" body={text} plan={filmScript(text)} dirty={dirty} shotId={null} reading={false}
        drafts={[{ id: 'd1', contentHash, soundtrack: { revision: 'r1' } }]} activeDraftId="d1"
        onReplaceBody={vi.fn()} onChange={vi.fn()} onSave={vi.fn()} onView={vi.fn()} dockLayout={createDockPane('main', ['soundtrack', 'timeline'])}
        onDockLayoutChange={vi.fn()} takes={{}} setTakes={vi.fn()}
        soundtrack={{ available: true, tracks: [item], voices: {}, clearOverrun: vi.fn(), patch, splitShot }} />
    </MemoryRouter>
  );
}
const playing = (container) => container.querySelector('audio[data-soundtrack="effects"]')?.getAttribute('src') ?? null;

describe('Film Follow shots in the editor (#25765)', () => {
  beforeEach(() => { patch.mockClear(); splitShot.mockClear(); vi.mocked(buildFilmFollowShots).mockReset(); });

  it('plays the built file, names the shots without sound, and never an older layout', async () => {
    vi.mocked(buildFilmFollowShots).mockResolvedValue(answer(['b', 'new', 'a'], { filename: 'built-1.wav' }));
    const { container, rerender } = render(view(['b', 'new', 'a']));
    expect(playing(container)).toBeNull();
    expect(screen.getByText('Building the sound for these shots…')).toBeInTheDocument();
    await waitFor(() => expect(playing(container)).toContain('built-1.wav'));
    expect(screen.getByText('Follows shots')).toBeInTheDocument();
    expect(screen.queryByLabelText('Effects start in seconds')).toBeNull();
    expect(screen.getByText(/1 shot has no sound in this track/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'new' })).toHaveAttribute('href', '/film/w1/shot/new');

    // An unsaved reorder: the server still holds the old order, so its build is not played.
    rerender(view(['a', 'new', 'b'], { dirty: true }));
    expect(playing(container)).toBeNull();
    expect(screen.getByText(/Save your shot changes/)).toBeInTheDocument();

    vi.mocked(buildFilmFollowShots).mockResolvedValue(answer(['a', 'new', 'b'], { filename: 'built-2.wav' }));
    rerender(view(['a', 'new', 'b'], { contentHash: 'h2' }));
    await waitFor(() => expect(playing(container)).toContain('built-2.wav'));
  });

  it('shows why a build failed and plays nothing until it works', async () => {
    vi.mocked(buildFilmFollowShots).mockResolvedValueOnce(answer(['a', 'b'], { error: 'FFmpeg is not installed.' }))
      .mockResolvedValue(answer(['a', 'b'], { filename: 'built.wav' }));
    const { container } = render(view(['a', 'b']));
    expect(await screen.findByText('FFmpeg is not installed.')).toBeInTheDocument();
    expect(playing(container)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(playing(container)).toContain('built.wav'));
  });

  it('turns on from the saved shots, and off only after a confirmation', async () => {
    vi.mocked(buildFilmFollowShots).mockResolvedValue({ tracks: [] });
    const { followShots: _followShots, ...plain } = track;
    const { rerender } = render(view(['a', 'b'], { item: plain }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Effects follows shots' }));
    expect(patch).toHaveBeenLastCalledWith('effects', { followShots: {} });
    rerender(view(['a', 'b'], { item: plain, dirty: true }));
    expect(screen.getByRole('checkbox', { name: 'Effects follows shots' })).toBeDisabled();
    rerender(view(['a', 'b'], { item: { ...plain, anchorShotId: 'a', id: 'cue' } }));
    expect(screen.queryByRole('checkbox', { name: /follows shots/ })).toBeNull();
    patch.mockClear();
    rerender(view(['a', 'b']));
    fireEvent.click(screen.getByRole('button', { name: 'Turn off Follow shots for Effects' }));
    expect(patch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Stop following shots for Effects' }));
    expect(patch).toHaveBeenLastCalledWith('effects', { followShots: undefined });
    await act(async () => {});
  });

  it('stays at the film start on the timeline, and carries its sound over a split', async () => {
    vi.mocked(buildFilmFollowShots).mockResolvedValue(answer(['a', 'b'], { filename: 'built.wav' }));
    const { container } = render(view(['a', 'b']));
    await waitFor(() => expect(playing(container)).toContain('built.wav'));
    const [layer] = timeline.props.project.audioLayers;
    expect(layer.startSec).toBe(0);
    act(() => timeline.props.onEditAudioLayers([{ ...layer, startSec: 3 }]));
    expect(patch).not.toHaveBeenCalled();
    act(() => timeline.props.onSplitShot('b', 3));
    expect(splitShot).toHaveBeenCalledWith(expect.objectContaining({ sceneId: 'b', startSec: 0, endSec: 2 }), undefined, { toId: 'b-2', firstSec: 1 });
  });
});
