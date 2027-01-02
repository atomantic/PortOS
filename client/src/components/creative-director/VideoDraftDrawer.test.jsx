vi.mock('../../services/apiTracks.js', () => ({ listTrackSummaries: vi.fn(async () => []) }));
vi.mock('../../services/apiRunwayCatalog.js', async (importOriginal) => ({ ...await importOriginal(), loadRunwayCatalog: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../services/apiMusic.js', () => ({ listMusicEngines: vi.fn(() => Promise.resolve({ engines: [] })) }));
vi.mock('../../services/apiUniverseBuilder.js', () => ({ listUniverseNames: vi.fn(() => Promise.resolve([])) }));
vi.mock('../../services/apiPipeline.js', () => ({ listPipelineSeriesNames: vi.fn(() => Promise.resolve([])) }));
vi.mock('../../services/apiCatalog.js', () => ({ listCatalogIngredients: vi.fn(() => Promise.resolve([])) }));
import { it, expect, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../lib/router/index.js';
vi.mock('../../services/apiCreativeDirector.js', () => ({ createCreativeDirectorProject: vi.fn(), updateCreativeDirectorProject: vi.fn() }));
vi.mock('../../services/apiStoryboards.js', () => ({ startVideoFromStoryboard: vi.fn() }));
vi.mock('../../services/apiImageVideo.js', () => ({ listVideoModels: vi.fn(() => Promise.resolve([])) }));
vi.mock('../ui/Toast');
import { createCreativeDirectorProject, updateCreativeDirectorProject } from '../../services/apiCreativeDirector.js';
import { startVideoFromStoryboard } from '../../services/apiStoryboards.js';
import { listVideoModels } from '../../services/apiImageVideo.js';
import { listTrackSummaries } from '../../services/apiTracks.js';
import VideoDraftDrawer from './VideoDraftDrawer.jsx';
it('edits the same draft without changing workspace or losing source revisions', async () => {
  const user = userEvent.setup();
  const project = { id: 'draft-1', targetDurationSeconds: 30, workspace: 'video', name: 'Example', videoDraft: { sources: [{ kind: 'catalog', id: 'example', revision: 'r1' }], durationRange: { min: 20, max: 40 }, reviewPolicy: 'review', checkpoints: ['rough-cut'] } };
  updateCreativeDirectorProject.mockResolvedValue(project);
  const saved = vi.fn();
  render(<MemoryRouter><VideoDraftDrawer open project={project} onClose={vi.fn()} onSaved={saved} /></MemoryRouter>);
  expect(screen.getByText(/Exact target: 30 seconds/)).toBeInTheDocument();
  await user.clear(screen.getByLabelText('Name'));
  await user.type(screen.getByLabelText('Name'), 'Revised');
  await user.click(screen.getByRole('button', { name: 'Save draft' }));
  await waitFor(() => expect(saved).toHaveBeenCalledWith(project));
  expect(updateCreativeDirectorProject).toHaveBeenCalledWith('draft-1', expect.objectContaining({ name: 'Revised', targetDurationSeconds: 30, videoDraft: expect.objectContaining({ sources: project.videoDraft.sources, checkpoints: ['rough-cut'] }) }), { silent: true });
  expect(updateCreativeDirectorProject.mock.calls[0][1]).not.toHaveProperty('workspace');
  expect(createCreativeDirectorProject).not.toHaveBeenCalled();
});

it('restores and saves a Reactor pin even when the local model list is unavailable', async () => {
  const user = userEvent.setup();
  const project = { id: 'reactor-draft', name: 'Example reactor', workspace: 'video', modelId: 'saved-local', renderBackend: { image: { mode: 'local' }, video: { mode: 'reactor', modelId: 'fast-h3' } } };
  updateCreativeDirectorProject.mockResolvedValue(project);
  render(<MemoryRouter initialEntries={['/?videoDraftTab=production']}><VideoDraftDrawer open project={project} onClose={vi.fn()} onSaved={vi.fn()} /></MemoryRouter>);
  expect(screen.getByLabelText('Media backend')).toHaveValue('reactor');
  expect(screen.getByLabelText('Media model')).toHaveValue('fast-h3');
  await user.click(screen.getByRole('button', { name: 'Save draft' }));
  await waitFor(() => expect(updateCreativeDirectorProject).toHaveBeenCalledWith('reactor-draft', expect.objectContaining({ renderBackend: project.renderBackend }), { silent: true }));
});

it('says that the picked backend does not render the picked shape', async () => {
  const user = userEvent.setup();
  const project = { id: 'gemini-draft', name: 'Example gemini', workspace: 'video', aspectRatio: '1:1', renderBackend: { video: { mode: 'gemini' } } };
  render(<MemoryRouter initialEntries={['/?videoDraftTab=production']}><VideoDraftDrawer open project={project} onClose={vi.fn()} onSaved={vi.fn()} /></MemoryRouter>);
  expect(screen.getByLabelText('Media backend')).toHaveValue('gemini');
  expect(screen.getByRole('status')).toHaveTextContent('Gemini renders 16:9 or 9:16 video only, not 1:1.');
  expect(screen.getByText(/takes no negative prompt/)).toBeInTheDocument();
  await user.selectOptions(screen.getByLabelText('Aspect ratio'), '9:16');
  expect(screen.queryByRole('status')).not.toBeInTheDocument();
  await user.selectOptions(screen.getByLabelText('Media backend'), 'reactor');
  await user.selectOptions(screen.getByLabelText('Aspect ratio'), '1:1');
  expect(screen.queryByText(/takes no negative prompt|video only/)).not.toBeInTheDocument();
});

it('shows Quality for the local backend only, and keeps it through a hosted one', async () => {
  const user = userEvent.setup();
  updateCreativeDirectorProject.mockResolvedValue({ id: 'quality-draft' });
  render(<MemoryRouter initialEntries={['/?videoDraftTab=production']}><VideoDraftDrawer open project={{ id: 'quality-draft', name: 'Example', workspace: 'video', quality: 'high' }} onClose={vi.fn()} onSaved={vi.fn()} /></MemoryRouter>);
  expect(screen.getByLabelText('Quality')).toHaveValue('high');
  await user.selectOptions(screen.getByLabelText('Media backend'), 'grok');
  expect(screen.queryByLabelText('Quality')).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Save draft' }));
  await waitFor(() => expect(updateCreativeDirectorProject).toHaveBeenLastCalledWith('quality-draft', expect.objectContaining({ quality: 'high' }), { silent: true }));
  await user.selectOptions(screen.getByLabelText('Media backend'), 'local');
  expect(screen.getByLabelText('Quality')).toHaveValue('high');
});

it('defaults a new Video draft to native clip audio', async () => {
  render(<MemoryRouter initialEntries={['/?videoDraftTab=production']}><VideoDraftDrawer open onClose={vi.fn()} onSaved={vi.fn()} /></MemoryRouter>);
  expect(await screen.findByLabelText('Audio contract')).toHaveValue('native');
});

it('starts a draft from a storyboard with its panels as the shots, shown before saving', async () => {
  const user = userEvent.setup();
  const storyboard = { id: 'sb-example', name: 'Example board', logline: 'A girl comes home.', aspectRatio: '9:16', updatedAt: '2026-01-01T00:00:00.000Z', beats: [
    { id: 'beat-1', title: 'Arrival', panels: [{ id: 'panel-1', action: 'She steps off the bus', framing: 'wide', seconds: 4 }, { id: 'panel-2', action: 'The square', seconds: 12 }] },
  ] };
  const created = { id: 'cd-example', workspace: 'video' };
  startVideoFromStoryboard.mockResolvedValue({ project: created });
  const saved = vi.fn();
  render(<MemoryRouter><VideoDraftDrawer open storyboard={storyboard} onClose={vi.fn()} onSaved={saved} /></MemoryRouter>);
  expect(screen.getByLabelText('Name')).toHaveValue('Example board');
  expect(screen.getByText('She steps off the bus. Wide shot.')).toBeInTheDocument();
  expect(screen.getByText(/cut to 10 s/)).toBeInTheDocument();
  expect(screen.queryByLabelText('Minimum duration (seconds)')).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Save draft' }));
  await waitFor(() => expect(saved).toHaveBeenCalledWith(created));
  expect(startVideoFromStoryboard).toHaveBeenCalledWith('sb-example', { boardUpdatedAt: storyboard.updatedAt, project: expect.objectContaining({
    name: 'Example board', userStory: 'A girl comes home.', aspectRatio: '9:16', targetDurationSeconds: 14,
    videoDraft: expect.objectContaining({ durationRange: { min: 14, max: 14 } }),
  }) }, { silent: true });
  expect(createCreativeDirectorProject).not.toHaveBeenCalled();
});

it('shows each shot\'s drawing and saves the choice to start from them, off at first', async () => {
  const user = userEvent.setup();
  const storyboard = { id: 'sb-drawn', name: 'Drawn', updatedAt: '2026-01-01T00:00:00.000Z', beats: [{ id: 'beat-1', title: 'Arrival', panels: [
    { id: 'panel-1', action: 'Picked art', seconds: 4, takes: [{ id: 'take-1', image: 'old.png' }, { id: 'take-2', image: 'picked art.png' }], selectedTakeId: 'take-2' },
    { id: 'panel-2', action: 'Hand sketch', seconds: 4, takes: [{ id: 'take-3', source: 'sketch', sketchKey: 'sketch:example' }], selectedTakeId: 'take-3' },
  ] }] };
  startVideoFromStoryboard.mockResolvedValue({ project: { id: 'cd-drawn' } });
  render(<MemoryRouter><VideoDraftDrawer open storyboard={storyboard} onClose={vi.fn()} onSaved={vi.fn()} /></MemoryRouter>);
  expect(screen.getAllByRole('img').map((img) => img.getAttribute('src'))).toEqual(['/data/images/picked%20art.png']);
  const choice = screen.getByRole('checkbox', { name: 'Start each shot from its drawing' });
  expect(choice).not.toBeChecked();
  expect(screen.getByText(/1 of 2 shots has a drawing\. The drawings stay on the board/)).toBeInTheDocument();
  await user.click(choice);
  expect(screen.queryByText(/drawings stay on the board/)).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Save draft' }));
  await waitFor(() => expect(startVideoFromStoryboard).toHaveBeenLastCalledWith('sb-drawn', expect.objectContaining({ useDrawings: true }), { silent: true }));
});

it('holds a storyboard too short for a Video and says why', async () => {
  const storyboard = { id: 'sb-short', name: 'Short', updatedAt: 'x', beats: [{ id: 'beat-1', title: 'Blink', panels: [{ id: 'panel-1', action: 'A flash', seconds: 2 }] }] };
  render(<MemoryRouter><VideoDraftDrawer open storyboard={storyboard} onClose={vi.fn()} onSaved={vi.fn()} /></MemoryRouter>);
  await act(async () => {});
  expect(screen.getByRole('alert')).toHaveTextContent('needs at least 5 s');
  expect(screen.getByRole('button', { name: 'Save draft' })).toBeDisabled();
});

it('shows a retryable error beside a failed picker read and fills it on retry', async () => {
  const user = userEvent.setup();
  listVideoModels.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce([{ id: 'model-a', name: 'Model A' }]);
  listTrackSummaries.mockRejectedValueOnce(new Error('tracks down'));
  render(<MemoryRouter initialEntries={['/?videoDraftTab=production']}><VideoDraftDrawer open onClose={vi.fn()} onSaved={vi.fn()} /></MemoryRouter>);
  expect(await screen.findByText(/Could not load media models — boom/)).toBeInTheDocument();
  const calls = listTrackSummaries.mock.calls.length;
  await user.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByRole('option', { name: 'Model A' })).toBeInTheDocument();
  expect(screen.queryByText(/Could not load media models/)).not.toBeInTheDocument();
  expect(listTrackSummaries.mock.calls.length).toBe(calls);
});
