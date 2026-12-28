import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { createDockPane } from '../../lib/dockLayout.js';
import { filmScript } from '../../lib/filmScript.js';

const timeline = vi.hoisted(() => ({ props: null }));
vi.mock('../../hooks/useSocketResource', () => ({ useSocketResource: () => ({ data: null }) }));
vi.mock('../musicVideo/shot/ShotTimeline', () => ({ default: (props) => { timeline.props = props; return null; } }));
vi.mock('./useFilmTakeShortfalls.js', () => ({ default: () => new Map() }));
vi.mock('./useFilmPromptCast.js', () => ({ default: () => ({}) }));
vi.mock('./useFilmPrevizCatalog.js', () => ({ default: () => ({}) }));
vi.mock('../../hooks/useFilmPlayheadFrame.js', () => ({ default: () => null }));

const { default: FilmWorkspace } = await import('./FilmWorkspace.jsx');

const text = '[[SHOT a 4s]]\nOne.\n\n[[SHOT b 6s]]\nTwo.';

describe('Film Stage transport in one column (#27405)', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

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
