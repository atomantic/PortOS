// A take that is one finished shot of a Code Animation film: the note that the shot was rendered again, and its new render in the cut (#28675).
import { useState } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { filmScript } from '../../lib/filmScript.js';
import { createDockPane } from '../../lib/dockLayout.js';
import { blenderFilmState } from '../../test/blenderFilmFixture.js';

const mocks = vi.hoisted(() => ({ readFilm: vi.fn(), publish: vi.fn(), history: vi.fn(), toastError: vi.fn() }));

vi.mock('../../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn(), emit: vi.fn(), connected: false } }));
vi.mock('../ui/Toast', () => ({ default: { error: mocks.toastError, success: vi.fn() } }));
vi.mock('../../services/apiCodeAnimation.js', async (original) => {
  const actual = await original();
  return { ...actual, publishFilmShot: mocks.publish, codeAnimationFilmApi: { ...actual.codeAnimationFilmApi, getMusicVideoBlender: mocks.readFilm } };
});
vi.mock('../../services/apiImageVideo.js', async (original) => ({ ...(await original()), getGalleryImages: async () => [], getVideoHistoryByIds: mocks.history }));
vi.mock('../../hooks/useClipTravelAdvice.js', () => ({ default: () => new Map() }));
vi.mock('../ui/dock/DockWorkspace.jsx', () => ({
  default: ({ panels }) => <div>{panels.find((panel) => panel.id === 'inspector').content}</div>,
}));
vi.mock('./useFilmPlayback', () => ({
  default: (plan) => ({
    shot: plan.scenes[0], position: { t: 0, playing: false }, read: () => null, preview: vi.fn(),
    trackErrors: {}, trackMedia: { current: new Map() }, voice: { current: null }, video: { current: null },
  }),
}));
vi.mock('./useFilmPromptCast.js', () => ({ default: () => ({}) }));
vi.mock('./useFilmPrevizCatalog.js', () => ({ default: () => ({}) }));
vi.mock('../../hooks/useFilmPlayheadFrame.js', () => ({ default: () => null }));

const { default: FilmWorkspace } = await import('./FilmWorkspace.jsx');

const SAVED_AT = '2026-10-01T10:20:00.000Z';
const row = (id, finishedAt) => ({ id, filename: `${id}.mp4`, modelId: 'code-animation-film', codeAnimation: { projectId: 'film-1', kind: 'shot', shotId: 's010', finishedAt } });
const filmWith = (final) => {
  const state = blenderFilmState();
  Object.assign(state.renders.s010.final, final);
  return state;
};
const BODY = 'INT. LAB\n\n[[SHOT a 4s]]\n[[TAKE old.mp4 | Gallery | approved]]\nOne.';
const onChange = vi.fn();

// The page applies each edit at once, as Film does.
function Film() {
  const [body, setBody] = useState(BODY);
  return (
    <MemoryRouter>
      <FilmWorkspace workId="w1" title="T" body={body} plan={filmScript(body)} shotId="a" reading={false}
        onReplaceBody={vi.fn()} onChange={(next, ...rest) => { onChange(next, ...rest); setBody(next); }} onSave={vi.fn()} onView={vi.fn()}
        dockLayout={createDockPane('main', ['inspector'])} onDockLayoutChange={vi.fn()}
        soundtrack={{ tracks: [], voices: {}, clearOverrun: vi.fn() }} takes={{}} setTakes={vi.fn()} />
    </MemoryRouter>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.history.mockImplementation(async (ids) => [row('old', SAVED_AT), row('new', '2026-10-02T09:00:00.000Z')].filter(({ id }) => ids.includes(id)));
});

it('links a take to its 3D shot, without a note while that render is the newest', async () => {
  mocks.readFilm.mockResolvedValue(filmWith({ finishedAt: SAVED_AT }));
  render(<Film />);
  expect(await screen.findByRole('link', { name: 'Open the 3D shot' })).toHaveAttribute('href', '/code-animation/production/films/film-1/shots/s010');
  expect(mocks.readFilm).toHaveBeenCalledWith('film-1', { silent: true });
  expect(screen.queryByText('The 3D shot was rendered again')).toBeNull();
});

it('says the 3D shot was rendered again, and puts the new render in the cut beside the old take', async () => {
  mocks.readFilm.mockResolvedValue(filmWith({ finishedAt: '2026-10-02T09:00:00.000Z' }));
  mocks.publish.mockResolvedValue(row('new', '2026-10-02T09:00:00.000Z'));
  render(<Film />);
  expect(await screen.findByText('The 3D shot was rendered again')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Use the new render' }));
  expect(screen.getByRole('button', { name: 'Saving…' })).toBeDisabled();
  await waitFor(() => expect(onChange).toHaveBeenCalledTimes(1));
  expect(mocks.publish).toHaveBeenCalledExactlyOnceWith('film-1', 's010', { silent: true });
  // One edit, and only of the take lines: the shot's settings are not touched.
  const [body, label, options] = onChange.mock.calls[0];
  expect(body).toBe('INT. LAB\n\n[[SHOT a 4s]]\n[[TAKE new.mp4 | New 3D render]]\n[[TAKE old.mp4 | Gallery | approved]]\nOne.');
  expect(label).toBe('Use the new render');
  expect(options?.settings).toBeUndefined();
  await waitFor(() => expect(screen.queryByText('The 3D shot was rendered again')).toBeNull());
});

it('leaves the script alone when the new render cannot be saved', async () => {
  mocks.readFilm.mockResolvedValue(filmWith({ finishedAt: '2026-10-02T09:00:00.000Z' }));
  mocks.publish.mockRejectedValue(new Error('Shot s010 changed since its final render.'));
  render(<Film />);
  fireEvent.click(await screen.findByRole('button', { name: 'Use the new render' }));
  await waitFor(() => expect(mocks.toastError).toHaveBeenCalledWith('Could not use the new render: Shot s010 changed since its final render.'));
  expect(onChange).not.toHaveBeenCalled();
});

it('says nothing when the film is not on this machine', async () => {
  mocks.readFilm.mockRejectedValue(Object.assign(new Error('Film not found'), { status: 404 }));
  render(<Film />);
  await waitFor(() => expect(mocks.readFilm).toHaveBeenCalled());
  await act(async () => {});
  expect(screen.queryByRole('link', { name: 'Open the 3D shot' })).toBeNull();
  expect(mocks.toastError).not.toHaveBeenCalled();
});
