import { expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { filmScript } from '../../lib/filmScript.js';
import { createDockPane } from '../../lib/dockLayout.js';

const player = vi.hoisted(() => ({ tick: () => {} }));

vi.mock('../../hooks/useSocketResource', () => ({ useSocketResource: () => ({ data: null, refetch: () => {}, updateData: () => {} }) }));
vi.mock('../../services/apiImageVideo.js', () => ({
  getVideoGenModelContext: async () => ({ usableBackends: [], models: [] }), getGalleryImages: async () => [], getVideoHistoryByIds: async () => [],
}));
vi.mock('../../services/apiTakeRepairPins.js', () => ({ takeRepairPinApi: () => ({ read: async () => ({ pins: {} }), write: vi.fn(), check: vi.fn() }) }));
vi.mock('../ui/dock/DockWorkspace.jsx', () => ({
  default: ({ panels }) => <div>{panels.find((panel) => panel.id === 'inspector').content}</div>,
}));
// A film that is playing: each tick moves to the next shot, until a preview stops it on one.
vi.mock('./useFilmPlayback', async () => {
  const { useState } = await import('react');
  return {
    default: (plan) => {
      const [at, setAt] = useState({ index: 0, playing: true });
      player.tick = () => setAt((now) => (now.playing ? { ...now, index: 1 } : now));
      return {
        shot: plan.scenes[at.index], position: { t: 0, playing: at.playing }, read: () => ({ t: 0, playing: at.playing }),
        preview: (sec, playing = false) => setAt({ index: plan.scenes.findIndex((scene) => scene.startSec === sec), playing }),
        trackErrors: {}, trackMedia: { current: new Map() }, voice: { current: null }, video: { current: null },
      };
    },
  };
});
vi.mock('./useFilmTakeShortfalls.js', () => ({ default: () => new Map(), useFilmTakeFacts: () => ({ shortfalls: new Map(), models: new Map() }) }));
vi.mock('./useFilmPromptCast.js', () => ({ default: () => ({}) }));
vi.mock('./useFilmPrevizCatalog.js', () => ({ default: () => ({}) }));
vi.mock('../../hooks/useFilmPlayheadFrame.js', () => ({ default: () => null }));

const { default: FilmWorkspace } = await import('./FilmWorkspace.jsx');

it('stays on the shot whose still is being edited when the film was playing', async () => {
  const body = 'INT. LAB\n\n[[SHOT a 4s]]\n[[TAKE a.png | First still]]\nOne.\n\n[[SHOT b 6s]]\n[[TAKE b.png | Second still]]\nTwo.';
  render(
    <MemoryRouter>
      <FilmWorkspace workId="w1" title="T" body={body} plan={filmScript(body)} shotId={null} reading={false}
        onReplaceBody={vi.fn()} onChange={vi.fn()} onSave={vi.fn()} onView={vi.fn()}
        dockLayout={createDockPane('main', ['inspector'])} onDockLayoutChange={vi.fn()}
        soundtrack={{ tracks: [], voices: {}, clearOverrun: vi.fn() }} takes={{}} setTakes={vi.fn()} />
    </MemoryRouter>,
  );
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: 'Edit still' }));
  await act(async () => player.tick());
  const editor = within(screen.getByRole('dialog', { name: 'Shot editor' }));
  expect(editor.getByRole('heading', { name: /Shot editor · a/ })).toBeInTheDocument();
  expect(await editor.findByRole('button', { name: /^Render edited/ })).toBeInTheDocument();
});
