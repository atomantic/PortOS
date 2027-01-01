import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../lib/router/index.js';
import { filmScript } from '../../lib/filmScript.js';
import { createDockPane, createDockSplit } from '../../lib/dockLayout.js';

const preview = vi.hoisted(() => vi.fn());

vi.mock('../../hooks/useSocketResource', () => ({ useSocketResource: () => ({ data: null, refetch: () => {}, updateData: () => {} }) }));
vi.mock('../../services/apiImageVideo.js', () => ({ getVideoGenModelContext: async () => ({ usableBackends: ['grok'], models: [] }) }));
vi.mock('../../services/apiTakeRepairPins.js', () => ({
  takeRepairPinApi: () => ({ read: async () => ({ pins: {} }), write: vi.fn(), check: vi.fn() }),
}));
vi.mock('../ui/dock/DockWorkspace.jsx', () => ({
  default: ({ panels }) => <div>{panels.filter((panel) => ['shots', 'stage', 'timeline'].includes(panel.id)).map((panel) => <div key={panel.id}>{panel.content}</div>)}</div>,
}));
vi.mock('./useFilmPlayback', () => ({
  default: (plan) => ({
    shot: plan.scenes[0] ?? null, position: { t: 0, playing: false }, read: () => ({ t: 0, playing: false }), preview,
    trackErrors: {}, trackMedia: { current: new Map() }, voice: { current: null }, video: { current: null },
  }),
}));
vi.mock('./FilmLookStudioPanel.jsx', () => ({ default: () => null }));
vi.mock('./FilmPrevizPanel.jsx', () => ({ default: () => null }));
vi.mock('./FilmPrevizView.jsx', () => ({ default: () => null }));
vi.mock('./useFilmTakeShortfalls.js', () => ({ default: () => new Map(), useFilmTakeFacts: () => ({ shortfalls: new Map(), models: new Map() }) }));
vi.mock('./useFilmPromptCast.js', () => ({ default: () => ({}) }));
vi.mock('./useFilmPrevizCatalog.js', () => ({ default: () => ({}) }));
vi.mock('../../hooks/useFilmPlayheadFrame.js', () => ({ default: () => null }));

const { default: FilmWorkspace } = await import('./FilmWorkspace.jsx');

const body = '[[SHOT a 4s]]\nOne.\n\n[[SHOT b 6s]]\nTwo.';

function renderWorkspace(onView = vi.fn()) {
  render(
    <MemoryRouter>
      <FilmWorkspace workId="w1" title="T" body={body} plan={filmScript(body)} shotId={null} reading={false}
        onReplaceBody={vi.fn()} onChange={vi.fn()} onSave={vi.fn()} onView={onView} onDockLayoutChange={vi.fn()}
        dockLayout={createDockSplit('root', 'row', [createDockPane('main', ['stage', 'timeline']), createDockPane('side', ['shots'])])}
        soundtrack={{ tracks: [], voices: {}, clearOverrun: vi.fn() }} takes={{}} setTakes={vi.fn()} />
    </MemoryRouter>,
  );
}

const stageView = () => within(screen.getByRole('group', { name: 'Stage view' }));
const stageEditor = () => stageView().getByRole('button', { name: 'Shot editor' });
const shotDialog = () => screen.queryByRole('dialog', { name: 'Shot editor' });

describe('Film workspace Space after a mouse click', () => {
  it('plays after a shot was clicked, instead of pressing that control again', async () => {
    const user = userEvent.setup();
    const onView = vi.fn();
    renderWorkspace(onView);
    const shotButtons = screen.getAllByRole('button', { name: /\bb\b/ });
    for (const button of shotButtons) {
      await user.click(button);
      preview.mockClear();
      onView.mockClear();
      await user.keyboard(' ');
      expect(preview).toHaveBeenCalledTimes(1);
      expect(preview.mock.calls[0][1]).toBe(true);
      expect(onView).not.toHaveBeenCalled();
    }
  });

  it.each(['Escape', 'Close'])('plays after the Stage Shot editor is dismissed with %s', async (dismiss) => {
    const user = userEvent.setup();
    renderWorkspace();
    await user.click(stageEditor());
    expect(shotDialog()).toBeInTheDocument();
    if (dismiss === 'Escape') await user.keyboard('{Escape}');
    else await user.click(within(shotDialog()).getByRole('button', { name: 'Close' }));
    expect(shotDialog()).not.toBeInTheDocument();

    preview.mockClear();
    await user.keyboard(' ');
    expect(preview).toHaveBeenCalledExactlyOnceWith(0, true);
    expect(shotDialog()).not.toBeInTheDocument();
  });

  it.each([' ', '{Enter}'])('restores focus to the Stage opener after keyboard activation with %j', async (key) => {
    const user = userEvent.setup();
    renderWorkspace();
    stageView().getByRole('button', { name: 'Take' }).focus();
    await user.tab({ shift: true });
    expect(stageEditor()).toHaveFocus();

    await user.keyboard(key);
    expect(shotDialog()).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(shotDialog()).not.toBeInTheDocument();
    expect(stageEditor()).toHaveFocus();
  });

  it('leaves Space available after clicking Take, 3D and the Stage transport', async () => {
    const user = userEvent.setup();
    renderWorkspace();
    const transport = () => within(screen.getByRole('group', { name: 'Stage transport' }));
    for (const button of [
      () => stageView().getByRole('button', { name: '3D' }),
      () => stageView().getByRole('button', { name: 'Take' }),
      () => transport().getByRole('button', { name: 'Next shot' }),
      () => transport().getByRole('button', { name: 'Play' }),
    ]) {
      const control = button();
      await user.click(control);
      expect(control).not.toHaveFocus();
      preview.mockClear();
      await user.keyboard(' ');
      expect(preview).toHaveBeenCalledExactlyOnceWith(0, true);
    }
  });
});
