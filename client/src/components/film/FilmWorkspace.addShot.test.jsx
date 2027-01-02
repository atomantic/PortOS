import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { filmScript } from '../../lib/filmScript.js';
import { createDockPane } from '../../lib/dockLayout.js';

const toastError = vi.hoisted(() => vi.fn());

vi.mock('../../hooks/useSocketResource', () => ({ useSocketResource: () => ({ data: null, refetch: () => {} }) }));
vi.mock('../ui/Toast', () => ({ default: { error: toastError, success: vi.fn() } }));
vi.mock('../ui/dock/DockWorkspace.jsx', () => ({
  default: ({ panels, layout }) => <div>{panels.find((panel) => panel.id === (layout?.activeTab ?? 'shots')).content}</div>,
}));
vi.mock('./FilmStillsBatch.jsx', () => ({ default: () => null }));
vi.mock('./FilmClipsBatch.jsx', () => ({ default: () => null }));
vi.mock('./useFilmPlayback', () => ({
  default: (plan, shotId) => ({
    shot: plan.scenes.find((item) => item.sceneId === shotId) ?? plan.scenes[0] ?? null, position: { t: 0, playing: false }, read: () => null, preview: vi.fn(),
    trackErrors: {}, trackMedia: { current: new Map() }, voice: { current: null }, video: { current: null },
  }),
}));
vi.mock('./useFilmTakeShortfalls.js', () => ({ useFilmTakeFacts: () => ({ shortfalls: new Map(), models: new Map() }) }));
vi.mock('./useFilmPromptCast.js', () => ({ default: () => ({}) }));
vi.mock('./useFilmPrevizCatalog.js', () => ({ default: () => ({}) }));
vi.mock('../../hooks/useFilmPlayheadFrame.js', () => ({ default: () => null }));

const { default: FilmWorkspace } = await import('./FilmWorkspace.jsx');

const body = 'INT. LAB\n\n[[SHOT a 4s]]\nOne.\n[[TAKE a.png]]\n\n[[SHOT b 6s]]\nTwo.';

function mount(text, extra = {}) {
  const onReplaceBody = vi.fn();
  const onView = vi.fn();
  render(
    <FilmWorkspace workId="w1" title="T" body={text} plan={filmScript(text)} shotId="a" reading={false}
      onReplaceBody={onReplaceBody} onChange={vi.fn()} onSave={vi.fn()} onView={onView}
      dockLayout={createDockPane('main', ['shots'])} onDockLayoutChange={vi.fn()}
      soundtrack={{ tracks: [], voices: {}, clearOverrun: vi.fn() }} takes={{}} setTakes={vi.fn()} {...extra} />,
  );
  return { onReplaceBody, onView };
}

describe('Film Add shot (#24807)', () => {
  beforeEach(() => toastError.mockClear());

  it('inserts an explicit shot after the open one without touching its takes, then opens it in Script', () => {
    const { onReplaceBody, onView } = mount(body);
    fireEvent.click(screen.getByRole('button', { name: 'Add shot' }));
    expect(onReplaceBody).toHaveBeenCalledWith('INT. LAB\n\n[[SHOT a 4s]]\nOne.\n[[TAKE a.png]]\n\n[[SHOT shot-3 5s]]\n\n[[SHOT b 6s]]\nTwo.', 'Add shot', { save: true });
    expect(onView).toHaveBeenCalledWith('shot-3', true);
  });

  it('is withheld while the script is disabled', () => {
    mount(body, { disabled: true });
    expect(screen.queryByRole('button', { name: 'Add shot' })).toBeNull();
  });
});

describe('Film Add shot and Split reuse no removed shot id (#24981)', () => {
  const two = 'INT. LAB\n\n[[SHOT shot-1 4s]]\nOne.\n[[TAKE a.png]]\n\n[[SHOT shot-2 6s]]\nTwo.';

  it('skips ids that a removed shot left in finishing, blocking or render jobs', () => {
    const finishing = { shots: { 'shot-3': { prompt: 'old', transitionIn: 'fade' } }, available: true, filmLook: null, frame: undefined };
    const { onReplaceBody } = mount(two, {
      shotId: 'shot-1', finishing, previz: { previz: { cast: [], shots: { 'shot-3-2': {} } }, available: true, busy: false, commit: vi.fn() },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add shot' }));
    expect(onReplaceBody.mock.calls[0][0]).toContain('[[SHOT shot-3-3 5s]]');
  });

  it('skips the id of a removed shot whose render failed', () => {
    const stillJobs = { rendering: new Set(), failed: new Map([['shot-3', { shotId: 'shot-3' }]]), add: vi.fn() };
    const { onReplaceBody } = mount(two, { shotId: 'shot-1', stillJobs });
    fireEvent.click(screen.getByRole('button', { name: 'Add shot' }));
    expect(onReplaceBody.mock.calls[0][0]).toContain('[[SHOT shot-3-2 5s]]');
  });

  it('offers to remove settings kept for removed shots', () => {
    const pruneShots = vi.fn();
    const finishing = { shots: { gone: { prompt: 'old' }, 'shot-1': { prompt: 'x' } }, available: true, filmLook: null, pruneShots };
    mount(two, { shotId: 'shot-1', finishing, dockLayout: createDockPane('main', ['inspector']), inspectorSectionRequest: { sectionId: 'effects', sequence: 1 } });
    expect(screen.getByText('Settings kept for 1 removed shot.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Remove them' }));
    expect(pruneShots).toHaveBeenCalledWith(['shot-1', 'shot-2']);
  });
});

const openShotMenu = () => fireEvent.click(screen.getByRole('button', { name: 'More shot actions' }));

describe('Film Merge shot', () => {
  beforeEach(() => toastError.mockClear());

  it('folds the next shot into the open one, its takes kept as alternates, as one undoable script edit', () => {
    const { onReplaceBody } = mount('INT. LAB\n\n[[SHOT a 4s]]\n[[TAKE a.png]]\nOne.\n\n[[SHOT b 6s]]\n[[TAKE b.mp4]]\nTwo.');
    openShotMenu();
    expect(screen.getByRole('menuitem', { name: 'Merge with previous' })).toBeDisabled();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Merge with next' }));
    expect(onReplaceBody).toHaveBeenCalledWith('INT. LAB\n\n[[SHOT a 10s]]\n[[TAKE a.png]]\n[[TAKE b.mp4]]\nOne.\n\nTwo.', 'Merge with next shot', { save: true, settings: undefined });
  });

  it('extends the open shot back over the previous one', () => {
    const { onReplaceBody } = mount(body, { shotId: 'b' });
    openShotMenu();
    expect(screen.getByRole('menuitem', { name: 'Merge with next' })).toBeDisabled();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Merge with previous' }));
    expect(onReplaceBody).toHaveBeenCalledWith('INT. LAB\n\n[[SHOT b 10s]]\n[[TAKE a.png]]\nOne.\n\nTwo.', 'Merge with previous shot', { save: true, settings: undefined });
  });

  it('is withheld while the script is disabled', () => {
    mount(body, { disabled: true });
    expect(screen.queryByRole('button', { name: 'More shot actions' })).toBeNull();
  });
});

describe('Film Remove shot', () => {
  it('deletes the open shot as one undoable script edit and opens the shot that took its place', () => {
    const { onReplaceBody, onView } = mount(body);
    openShotMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Remove shot' }));
    expect(onReplaceBody).toHaveBeenCalledWith('INT. LAB\n\n[[SHOT b 6s]]\nTwo.', 'Remove shot', { save: true });
    expect(onView).toHaveBeenCalledWith('b', expect.anything());
  });

  it('is disabled for the only shot', () => {
    mount('INT. LAB\n\n[[SHOT a 4s]]\nOne.');
    openShotMenu();
    expect(screen.getByRole('menuitem', { name: 'Remove shot' })).toBeDisabled();
  });

  it('offers Add credits card in More shot actions when credits saving is enabled', () => {
    mount(body, { onSaveCredits: vi.fn() });
    expect(screen.queryByRole('button', { name: 'Add credits card' })).toBeNull();
    openShotMenu();
    expect(screen.getByRole('menuitem', { name: 'Add credits card' })).toBeEnabled();
  });
});
