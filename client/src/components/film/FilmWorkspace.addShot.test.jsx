import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { filmScript } from '../../lib/filmScript.js';
import { createDockPane } from '../../lib/dockLayout.js';

const toastError = vi.hoisted(() => vi.fn());

vi.mock('../../hooks/useSocketResource', () => ({ useSocketResource: () => ({ data: null }) }));
vi.mock('../ui/Toast', () => ({ default: { error: toastError, success: vi.fn() } }));
vi.mock('../ui/dock/DockWorkspace.jsx', () => ({
  default: ({ panels }) => <div>{panels.find((panel) => panel.id === 'shots').content}</div>,
}));
vi.mock('./FilmStillsBatch.jsx', () => ({ default: () => null }));
vi.mock('./FilmClipsBatch.jsx', () => ({ default: () => null }));
vi.mock('./useFilmPlayback', () => ({
  default: (plan, shotId) => ({
    shot: plan.scenes.find((item) => item.sceneId === shotId) ?? plan.scenes[0] ?? null, position: { t: 0, playing: false }, read: () => null, preview: vi.fn(),
    trackErrors: {}, trackMedia: { current: new Map() }, voice: { current: null }, video: { current: null },
  }),
}));
vi.mock('./useFilmTakeShortfalls.js', () => ({ default: () => new Map() }));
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
    expect(onReplaceBody).toHaveBeenCalledWith('INT. LAB\n\n[[SHOT a 4s]]\nOne.\n[[TAKE a.png]]\n\n[[SHOT shot-3 5s]]\n\n[[SHOT b 6s]]\nTwo.');
    expect(onView).toHaveBeenCalledWith('shot-3', true);
  });

  it('is withheld while the script is disabled', () => {
    mount(body, { disabled: true });
    expect(screen.queryByRole('button', { name: 'Add shot' })).toBeNull();
  });
});
