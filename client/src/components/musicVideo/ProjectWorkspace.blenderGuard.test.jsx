/** A Blender film's unsaved settings, shot notes and scripts survive step changes but not leaving the project (#23753). */
import { beforeAll, expect, it, vi } from 'vitest';
import { installMusicVideoPageHooks, MV_ROUTES, pushSocket, PROJECT_WITH_CLIP } from '../../test/musicVideoPageMocks.jsx';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from '../../lib/router/index.js';
import { getMusicVideoProject, musicVideoFilmApi } from '../../services/apiMusicVideo.js';

// The real hook, with its latest return captured so a test can stage drafts the way the film panel's editors do.
const live = vi.hoisted(() => ({ blender: null, stageProject: null, previewItems: null }));
vi.mock('../../hooks/useMusicVideoBlender.js', async (importOriginal) => {
  const { default: real } = await importOriginal();
  return { default: (...args) => { const result = real(...args); live.blender = result; return result; } };
});

vi.mock('./WorkspacePreviewDock.jsx', async (importOriginal) => {
  const { default: Dock } = await importOriginal();
  return { default: (props) => { live.stageProject = props.stageProject; return <Dock {...props} />; } };
});
vi.mock('../../hooks/useHydratedPreviewRoute.js', async (importOriginal) => {
  const { default: real } = await importOriginal();
  return { default: (items) => { live.previewItems = items; return real(items); } };
});
installMusicVideoPageHooks();
beforeAll(async () => { await import('./ProjectWorkspace.jsx'); });

const project = { ...PROJECT_WITH_CLIP, composition: { mode: 'blender' }, updatedAt: '2026-01-01T00:00:00Z' };
const OTHER = '/music-video/mv-2/board';

async function openDirty(stage) {
  getMusicVideoProject.mockResolvedValue(project);
  const router = createMemoryRouter([{ path: '*', element: MV_ROUTES }], { initialEntries: ['/music-video/mv-1/board'] });
  render(<RouterProvider router={router} />);
  await screen.findByRole('heading', { level: 2, name: project.name });
  await waitFor(() => expect(live.blender).not.toBeNull());
  act(() => stage(live.blender));
  return router;
}
const confirmRow = () => screen.queryByLabelText('Discard unsaved Blender film edits');

it.each([
  ['a shot note', (b) => b.editNote('s1', { note: 'slower dolly' })],
  ['a source script', (b) => b.editFile('src/film.py', 'print(1)\n')],
])('parks leaving the project with %s unsaved, and Keep editing stays put', async (_name, stage) => {
  const router = await openDirty(stage);
  await act(async () => { router.navigate(OTHER); });
  expect(router.state.location.pathname).toBe('/music-video/mv-1/board');
  expect(confirmRow()).not.toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
  expect(confirmRow()).toBeNull();
  expect(router.state.location.pathname).toBe('/music-video/mv-1/board');
});

it('discards the drafts and leaves when confirmed', async () => {
  const router = await openDirty((b) => { b.editNote('s1', { note: 'x' }); b.editFile('src/film.py', 'y'); });
  await act(async () => { router.navigate(OTHER); });
  fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
  await waitFor(() => expect(router.state.location.pathname).toBe(OTHER));
});

it('lets step changes inside the project through without a prompt', async () => {
  const router = await openDirty((b) => b.editNote('s1', { note: 'x' }));
  await act(async () => { router.navigate('/music-video/mv-1/produce'); });
  expect(router.state.location.pathname).toBe('/music-video/mv-1/produce');
  expect(confirmRow()).toBeNull();
});

it('does not prompt with nothing unsaved', async () => {
  const router = await openDirty(() => {});
  await act(async () => { router.navigate(OTHER); });
  expect(router.state.location.pathname).toBe(OTHER);
});

it('keeps stage and preview references stable across Blender job progress', async () => {
  musicVideoFilmApi.getMusicVideoBlender.mockResolvedValueOnce({ manifest: { shots: [] }, renders: {}, jobs: [] });
  await openDirty(() => {});
  await waitFor(() => expect(live.blender.state).not.toBeNull());
  const { stageProject, previewItems } = live;
  await pushSocket('music-video:blender', { projectId: project.id, kind: 'job', job: { id: 'job-1', progress: 25 } });
  expect(live.blender.state.jobs).toHaveLength(1);
  expect(live.stageProject).toBe(stageProject);
  expect(live.previewItems).toBe(previewItems);
});
