import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render } from '@testing-library/react';
import { filmScript } from '../../lib/filmScript.js';
import { createDockPane, createDockSplit } from '../../lib/dockLayout.js';

const timeline = vi.hoisted(() => ({ props: null }));
const toastError = vi.hoisted(() => vi.fn());

vi.mock('../../hooks/useSocketResource', () => ({ useSocketResource: () => ({ data: null }) }));
vi.mock('../ui/Toast', () => ({ default: { error: toastError, success: vi.fn() } }));
vi.mock('../musicVideo/shot/ShotTimeline', () => ({ default: (props) => { timeline.props = props; return null; } }));
vi.mock('../ui/dock/DockWorkspace.jsx', () => ({
  default: ({ panels }) => <div>{panels.find((panel) => panel.id === 'timeline').content}</div>,
}));
vi.mock('./useFilmPlayback', () => ({
  default: (plan) => ({
    shot: plan.scenes[0] ?? null, position: { t: 0, playing: false }, read: () => null, preview: vi.fn(),
    trackErrors: {}, trackMedia: { current: new Map() }, voice: { current: null }, video: { current: null },
  }),
}));
vi.mock('./useFilmTakeShortfalls.js', () => ({ default: () => new Map() }));
vi.mock('./useFilmPromptCast.js', () => ({ default: () => ({}) }));
vi.mock('./useFilmPrevizCatalog.js', () => ({ default: () => ({}) }));
vi.mock('../../hooks/useFilmPlayheadFrame.js', () => ({ default: () => null }));

const { default: FilmWorkspace } = await import('./FilmWorkspace.jsx');

const body = '[[SHOT a 4s]]\nOne.\n\n[[SHOT b 6s]]\nTwo.';
const provisional = 'INT. LAB\n\nHe waits.';

function mount(text, extra = {}) {
  const onReplaceBody = vi.fn();
  const onDockLayoutChange = vi.fn();
  const layout = createDockSplit('root', 'row', [
    createDockPane('main', ['timeline']), createDockPane('side', ['effects', 'look'], 'look'),
  ]);
  render(
    <FilmWorkspace workId="w1" title="T" body={text} plan={filmScript(text)} shotId={null} reading={false}
      onReplaceBody={onReplaceBody} onChange={vi.fn()} onSave={vi.fn()} onView={vi.fn()} dockLayout={layout}
      onDockLayoutChange={onDockLayoutChange} soundtrack={{ tracks: [], voices: {}, clearOverrun: vi.fn() }}
      takes={{}} setTakes={vi.fn()} {...extra} />,
  );
  return { onReplaceBody, onDockLayoutChange, layout };
}

describe('Film timeline editing (#24805)', () => {
  beforeEach(() => { timeline.props = null; toastError.mockClear(); });

  it('rolls a dragged cut into the script as an unsaved edit', () => {
    const { onReplaceBody } = mount(body);
    timeline.props.onMoveCut('a', 'end', 5);
    expect(onReplaceBody).toHaveBeenCalledWith(body.replace('a 4s', 'a 5s').replace('b 6s', 'b 5s'), 'Move cut');
  });

  it('splits the shot under the playhead', () => {
    const { onReplaceBody } = mount(body);
    timeline.props.onSplitShot('b', 7);
    expect(onReplaceBody.mock.calls[0][0]).toContain('[[SHOT b-2 3s]]');
  });

  it('carries the picture, the fade and the blocking onto the second half', () => {
    const withTake = '[[SHOT a 4s]]\nOne.\n[[TAKE a.mp4 | Wide]]\n\n[[SHOT b 6s]]\nTwo.';
    const splitShot = vi.fn();
    const commit = vi.fn();
    const shot = { set: { kind: 'builtin', id: 'floor' }, blocking: [] };
    const { onReplaceBody } = mount(withTake, {
      finishing: { available: true, shots: {}, splitShot },
      previz: { previz: { cast: [], shots: { a: shot } }, available: true, busy: false, commit },
    });
    timeline.props.onSplitShot('a', 1);
    expect(filmScript(onReplaceBody.mock.calls[0][0]).scenes[1].takes[0].filename).toBe('a.mp4');
    expect(splitShot).toHaveBeenCalledWith('a', 'a-2', 1, { video: true });
    expect(commit.mock.calls[0][0]({ cast: [], shots: { a: shot } }).shots['a-2']).toEqual(shot);
  });

  it('explains why a provisional shot cannot be moved or split', () => {
    const { onReplaceBody } = mount(provisional);
    timeline.props.onMoveCut('auto-1', 'end', 5);
    timeline.props.onSplitShot('auto-1', 4);
    expect(onReplaceBody).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledTimes(2);
    expect(toastError.mock.calls[1][0]).toMatch(/explicit \[\[SHOT\]\] note/);
  });

  it('reorders explicit shots within a scene as an unsaved edit and explains a refused move', () => {
    const { onReplaceBody } = mount(body);
    timeline.props.onReorder(0, 1);
    expect(onReplaceBody).toHaveBeenCalledWith('[[SHOT b 6s]]\nTwo.\n\n[[SHOT a 4s]]\nOne.', 'Reorder shot');
    const scenes = 'INT. LAB\n\n[[SHOT a 4s]]\nOne.\n\nINT. HALL\n\n[[SHOT b 6s]]\nTwo.';
    const crossing = mount(scenes);
    timeline.props.onReorder(0, 1);
    expect(crossing.onReplaceBody).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError.mock.calls[0][0]).toMatch(/explicit \[\[SHOT\]\] notes within the same scene/);
    const provisionalMount = mount(provisional);
    timeline.props.onReorder(0, 1);
    expect(provisionalMount.onReplaceBody).not.toHaveBeenCalled();
    expect(toastError).toHaveBeenCalledTimes(2);
  });

  it('focuses the docked Effects tab and withholds editing while disabled', () => {
    const { onDockLayoutChange, layout } = mount(body);
    timeline.props.onOpenEffects();
    expect(layout.children[1].activeTab).toBe('look');
    const apply = onDockLayoutChange.mock.calls.at(-1)[0];
    expect(apply(layout).children[1].activeTab).toBe('effects');
    mount(body, { disabled: true });
    expect(timeline.props.onMoveCut).toBeNull();
    expect(timeline.props.onSplitShot).toBeNull();
    expect(timeline.props.onReorder).toBeNull();
  });
});
