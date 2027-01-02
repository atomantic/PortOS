import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MockEventSource } from '../../test/mockEventSource.js';
import FilmPrevizPanel from './FilmPrevizPanel.jsx';

const api = vi.hoisted(() => ({ startFilmBlockingRender: vi.fn(), getFilmBlockingRender: vi.fn(), cancelFilmBlockingRender: vi.fn() }));
vi.mock('../../services/apiFilm', async (importOriginal) => ({ ...(await importOriginal()), ...api }));

const revision = { id: 'wr-draft-1', contentHash: 'a'.repeat(64), previz: { revision: 'p-1' } };
const base = { draftVersionId: 'wr-draft-1', expectedContentHash: revision.contentHash, expectedPrevizRevision: 'p-1' };
const blocked = { holderId: null, aimId: null, visibleIds: null, blocking: [], camera: [], set: null, viewShotId: null };
const shot = { sceneId: 'door', heading: 'door', startSec: 2, endSec: 6, takes: [] };
const next = { onStart: vi.fn(), onUseLayout: vi.fn(), onBorrowMotion: vi.fn() };

function panel({ scene = shot, shots = { door: blocked }, save = {}, ...props } = {}) {
  return (
    <FilmPrevizPanel scenes={[scene]} stableIds={new Set(['door'])} scene={scene} previz={{ cast: [], shots }}
      catalog={{ status: 'ready', characters: [], places: {}, placeIds: [], placeNames: {}, sets: [] }}
      problems={{ removedShotIds: [], provisionalShotIds: [], unresolvedShotIds: [], missingSets: [], missingViews: [], unresolvedCast: [] }}
      at={0.25} frameCamera={{ position: [0, 1, 3], target: [0, 1, 0], focalLengthMm: 35 }} commit={vi.fn()} available busy={false} error={null}
      onRetry={vi.fn()} loop={false} onToggleLoop={vi.fn()} save={{ workId: 'w', revision, blocked: null, ...next, ...save }} {...props} />
  );
}
const stillButton = () => screen.getByRole('button', { name: 'Save this frame as a layout' });
const clipButton = () => screen.getByRole('button', { name: 'Save as a rehearsal clip' });
const stream = () => MockEventSource.instances.at(-1);

beforeEach(() => {
  vi.clearAllMocks();
  api.startFilmBlockingRender.mockResolvedValue({ jobId: 'job-1' });
  api.getFilmBlockingRender.mockResolvedValue({ jobId: null });
  api.cancelFilmBlockingRender.mockResolvedValue({ ok: true });
  MockEventSource.reset();
  vi.stubGlobal('EventSource', MockEventSource);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('saves the frame at the playhead and offers it as the layout start frame once it is a take of the shot', async () => {
  const { rerender } = render(panel());
  await act(async () => fireEvent.click(stillButton()));
  expect(api.startFilmBlockingRender).toHaveBeenCalledExactlyOnceWith('w', 'door', { what: 'still', at: 0.25, ...base }, { silent: true });
  expect(next.onStart).toHaveBeenCalledOnce();
  expect(stream().url).toBe('/api/writers-room/works/w/film/shots/door/blocking-render/job-1/events');
  await act(async () => stream().emit({ type: 'complete', what: 'still', filename: 'layout.png' }));

  const use = screen.getByRole('button', { name: 'Use as layout start frame' });
  expect(use).toBeDisabled();
  rerender(panel({ scene: { ...shot, takes: [{ filename: 'layout.png', rehearsal: true, review: 'rejected' }] } }));
  fireEvent.click(use);
  expect(next.onUseLayout).toHaveBeenCalledExactlyOnceWith('door', 'layout.png');
});

it('draws the whole shot with progress and Cancel until it is filed, then offers its motion', async () => {
  render(panel({ scene: { ...shot, takes: [{ filename: 'walk.mp4', video: true, rehearsal: true, review: 'rejected' }] } }));
  await act(async () => fireEvent.click(clipButton()));
  expect(api.startFilmBlockingRender).toHaveBeenCalledExactlyOnceWith('w', 'door', { what: 'clip', ...base }, { silent: true });
  expect(clipButton()).toBeDisabled();
  expect(stillButton()).toBeDisabled();

  act(() => stream().emit({ type: 'progress', stage: 'Drawing frames', percent: 45 }));
  expect(screen.getByText('Drawing frames')).toBeInTheDocument();
  expect(screen.getByRole('progressbar', { name: '3D render progress' })).toHaveAttribute('aria-valuenow', '45');
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Cancel the 3D render' })));
  expect(api.cancelFilmBlockingRender).toHaveBeenCalledExactlyOnceWith('w', 'door', 'job-1', { silent: true });

  act(() => stream().emit({ type: 'progress', stage: 'Adding it to the shot', percent: 97, committing: true }));
  expect(screen.getByRole('button', { name: 'Cancel the 3D render' })).toBeDisabled();
  await act(async () => stream().emit({ type: 'complete', what: 'clip', filename: 'walk.mp4' }));
  fireEvent.click(screen.getByRole('button', { name: 'Borrow its motion' }));
  expect(next.onBorrowMotion).toHaveBeenCalledExactlyOnceWith('door', 'walk.mp4');
});

it('shows a refusal and a failure in words, and goes back to both buttons', async () => {
  api.startFilmBlockingRender.mockRejectedValueOnce(new Error('The saved 3D blocking changed. Reload it and try again.'));
  render(panel());
  await act(async () => fireEvent.click(stillButton()));
  expect(screen.getByRole('alert')).toHaveTextContent('The saved 3D blocking changed.');
  await act(async () => fireEvent.click(clipButton()));
  expect(screen.queryByRole('alert')).toBeNull();
  await act(async () => stream().emit({ type: 'error', error: 'The 3D render took too long and was stopped. Nothing was saved.' }));
  expect(screen.getByRole('alert')).toHaveTextContent('Nothing was saved.');
  expect(stillButton()).toBeEnabled();
  expect(screen.queryByRole('button', { name: 'Borrow its motion' })).toBeNull();
});

it('waits for what is not saved yet, limits a clip to 12 s, and offers nothing for a shot without blocking', async () => {
  const { rerender } = render(panel({ busy: true }));
  await act(async () => {});
  expect(stillButton()).toBeDisabled();
  expect(clipButton()).toHaveAttribute('title', 'Saving the blocking…');
  rerender(panel({ save: { blocked: 'Save the screenplay to draw this blocking.' } }));
  expect(stillButton()).toBeDisabled();
  expect(screen.getByText('Save the screenplay to draw this blocking.')).toBeInTheDocument();
  rerender(panel({ scene: { ...shot, endSec: 15 } }));
  expect(stillButton()).toBeEnabled();
  expect(clipButton()).toBeDisabled();
  expect(screen.getByText(/can be up to 12 s/)).toBeInTheDocument();
  rerender(panel({ shots: {} }));
  expect(screen.queryByRole('button', { name: 'Save as a rehearsal clip' })).toBeNull();
});

it('takes up a render of this shot that an earlier page started', async () => {
  api.getFilmBlockingRender.mockResolvedValue({ jobId: 'job-7' });
  render(panel());
  await act(async () => {});
  expect(stream().url).toMatch(/blocking-render\/job-7\/events$/);
  expect(stillButton()).toBeDisabled();
});
