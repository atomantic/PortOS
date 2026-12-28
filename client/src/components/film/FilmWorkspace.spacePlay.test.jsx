import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { filmScript } from '../../lib/filmScript.js';
import { createDockPane, createDockSplit } from '../../lib/dockLayout.js';

const preview = vi.hoisted(() => vi.fn());

vi.mock('../../hooks/useSocketResource', () => ({ useSocketResource: () => ({ data: null, refetch: () => {}, updateData: () => {} }) }));
vi.mock('../ui/dock/DockWorkspace.jsx', () => ({
  default: ({ panels }) => <div>{panels.filter((panel) => ['shots', 'timeline'].includes(panel.id)).map((panel) => <div key={panel.id}>{panel.content}</div>)}</div>,
}));
vi.mock('./useFilmPlayback', () => ({
  default: (plan) => ({
    shot: plan.scenes[0] ?? null, position: { t: 0, playing: false }, read: () => null, preview,
    trackErrors: {}, trackMedia: { current: new Map() }, voice: { current: null }, video: { current: null },
  }),
}));
vi.mock('./FilmLookStudioPanel.jsx', () => ({ default: () => null }));
vi.mock('./FilmPrevizPanel.jsx', () => ({ default: () => null }));
vi.mock('./useFilmTakeShortfalls.js', () => ({ default: () => new Map() }));
vi.mock('./useFilmPromptCast.js', () => ({ default: () => ({}) }));
vi.mock('./useFilmPrevizCatalog.js', () => ({ default: () => ({}) }));
vi.mock('../../hooks/useFilmPlayheadFrame.js', () => ({ default: () => null }));

const { default: FilmWorkspace } = await import('./FilmWorkspace.jsx');

const body = '[[SHOT a 4s]]\nOne.\n\n[[SHOT b 6s]]\nTwo.';

describe('Film workspace Space after a mouse click (#27392)', () => {
  it('plays after a shot was clicked, instead of pressing that control again', async () => {
    const user = userEvent.setup();
    const onView = vi.fn();
    render(
      <FilmWorkspace workId="w1" title="T" body={body} plan={filmScript(body)} shotId={null} reading={false}
        onReplaceBody={vi.fn()} onChange={vi.fn()} onSave={vi.fn()} onView={onView} onDockLayoutChange={vi.fn()}
        dockLayout={createDockSplit('root', 'row', [createDockPane('main', ['timeline']), createDockPane('side', ['shots'])])}
        soundtrack={{ tracks: [], voices: {}, clearOverrun: vi.fn() }} takes={{}} setTakes={vi.fn()} />,
    );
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
});
