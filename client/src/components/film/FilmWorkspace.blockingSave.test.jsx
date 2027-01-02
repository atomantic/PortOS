// What a saved 3D frame or rehearsal leads to on the page: the clip form that starts from it, or the form that borrows its motion (#28668).
import { expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { filmScript, filmShotStatus } from '../../lib/filmScript.js';
import { createDockPane } from '../../lib/dockLayout.js';
import { MockEventSource } from '../../test/mockEventSource.js';

const api = vi.hoisted(() => ({
  startFilmBlockingRender: vi.fn(async () => ({ jobId: 'job-1' })), getFilmBlockingRender: vi.fn(async () => ({ jobId: null })),
  getFilmClipRefinementOptions: vi.fn(async () => ({ source: { filename: 'walk.mp4' }, draft: {}, models: [], references: [] })),
}));
vi.mock('../../services/apiFilm', async (importOriginal) => ({ ...(await importOriginal()), ...api }));
vi.mock('./refine/FilmReferenceTake.jsx', () => ({ default: ({ source }) => <p>Motion from {source}</p> }));
vi.mock('../../hooks/useSocketResource', () => ({ useSocketResource: () => ({ data: null, refetch: () => {}, updateData: () => {} }) }));
vi.mock('../../services/apiImageVideo.js', () => ({
  getVideoGenModelContext: async () => ({ usableBackends: [], models: [] }), getGalleryImages: async () => [], getVideoHistoryByIds: async () => [],
}));
vi.mock('../../services/apiTakeRepairPins.js', () => ({ takeRepairPinApi: () => ({ read: async () => ({ pins: {} }), write: vi.fn(), check: vi.fn() }) }));
vi.mock('../ui/dock/DockWorkspace.jsx', () => ({
  default: ({ panels }) => <div>{panels.find((panel) => panel.id === 'inspector').content}</div>,
}));
vi.mock('./useFilmTakeShortfalls.js', () => ({ useFilmTakeFacts: () => ({ shortfalls: new Map(), models: new Map() }) }));
vi.mock('./useFilmPromptCast.js', () => ({ default: () => ({}) }));
vi.mock('./useFilmPrevizCatalog.js', () => ({
  default: () => ({ status: 'ready', characters: [], places: {}, placeIds: [], placeNames: {}, sets: [] }),
}));
vi.mock('../../hooks/useFilmPlayheadFrame.js', () => ({ default: () => null }));

const { default: FilmWorkspace } = await import('./FilmWorkspace.jsx');

const BODY = 'INT. LAB\n\n[[SHOT a 4s]]\n[[TAKE a.png | First still]]\nOne.';
const FILED = BODY.replace('\nOne.', '\n[[TAKE layout.png | 3D rehearsal 1 #rehearsal | rejected]]\n[[TAKE walk.mp4 | 3D rehearsal 2 #rehearsal | rejected]]\nOne.');
const draft = { id: 'wr-draft-1', contentHash: 'a'.repeat(64), previz: { revision: 'p-1' } };
const previz = {
  previz: { cast: [], shots: { a: { set: { kind: 'builtin', id: 'floor' }, holderId: null, aimId: null, visibleIds: null, viewShotId: null, blocking: [], camera: [] } } },
  available: true, busy: false, error: null, commit: vi.fn(), retry: vi.fn(),
};

async function saveAndFile(button, done) {
  vi.stubGlobal('EventSource', MockEventSource);
  MockEventSource.reset();
  const patchShot = vi.fn();
  const page = (body) => (
    <MemoryRouter>
      <FilmWorkspace workId="w1" title="T" body={body} plan={filmScript(body)} shotId={null} reading={false} drafts={[draft]} activeDraftId="wr-draft-1"
        onReplaceBody={vi.fn()} onChange={vi.fn()} onSave={vi.fn()} onView={vi.fn()} previz={previz}
        finishing={{ shots: {}, available: true, patchShot, settleShot: vi.fn(), previewShot: vi.fn(), holdShots: vi.fn() }}
        dockLayout={createDockPane('main', ['inspector'])} onDockLayoutChange={vi.fn()}
        soundtrack={{ tracks: [], voices: {}, clearOverrun: vi.fn() }} takes={{}} setTakes={vi.fn()} />
    </MemoryRouter>
  );
  const view = render(page(BODY));
  await act(async () => {});
  await act(async () => fireEvent.click(screen.getByRole('tab', { name: /Blocking/ })));
  await act(async () => fireEvent.click(screen.getByRole('button', { name: button })));
  await act(async () => MockEventSource.instances.at(-1).emit({ type: 'complete', ...done }));
  view.rerender(page(FILED));
  return patchShot;
}

it('opens the clip form on the saved layout, with the layout switch on, and leaves the cut alone', async () => {
  const patchShot = await saveAndFile('Save this frame as a layout', { what: 'still', filename: 'layout.png' });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Use as layout start frame' })));
  expect(patchShot).toHaveBeenCalledExactlyOnceWith('a', { startFrameLayout: true });
  const start = await screen.findByLabelText('Start frame');
  expect(start).toHaveValue('layout.png');
  expect([...start.options].map((option) => option.textContent)).toEqual(['3D rehearsal 1', 'First still']);
  // The sent-here still is used once: a form opened later starts from the shot's own still again.
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  fireEvent.click(screen.getByRole('button', { name: 'Render new clip' }));
  expect(screen.getByLabelText('Start frame')).toHaveValue('a.png');
  const [before, after] = [BODY, FILED].map((body) => filmScript(body).scenes[0]);
  expect(filmShotStatus(after)).toEqual(filmShotStatus(before));
});

it('opens the clip drawer on borrowing the motion of the saved rehearsal', async () => {
  await saveAndFile('Save as a rehearsal clip', { what: 'clip', filename: 'walk.mp4' });
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Borrow its motion' })));
  expect(await screen.findByText('Motion from walk.mp4')).toBeInTheDocument();
  expect(api.getFilmClipRefinementOptions).toHaveBeenCalledWith('w1', 'a', 'walk.mp4', { silent: true });
});
