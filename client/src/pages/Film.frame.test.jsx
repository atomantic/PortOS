import { expect, it } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { draft, fullCutButton, openFilm, openPanel, openPromptTools, panel, projectSummary, savedWork, stillsButton } from '../test/filmPageMocks.jsx';
import { listFilmCuts, saveWritersRoomFinishing, updateFilmCut } from '../services/apiFilm.js';

const projectFrame = size => screen.getByRole('button', { name: `Project frame ${size}` });
const renderMenu = () => fireEvent.click(screen.getByRole('button', { name: 'Render & export' }));

it('explains why an unsaved screenplay has no editable project frame', async () => {
  await openFilm(draft);
  fireEvent.click(projectFrame('16:9 · 1920×1080'));
  expect(projectSummary().parentElement.open).toBe(true);
  expect(screen.getByLabelText('Aspect ratio')).toBeDisabled();
  expect(screen.getByText('Save the script before setting the frame.')).toBeInTheDocument();
});

it('edits the active version from the header, serializes changes and keeps Film Look and export in sync', async () => {
  const shots = { pier: { holdLastFrame: true } };
  const saving = Promise.withResolvers();
  saveWritersRoomFinishing.mockReturnValueOnce(saving.promise).mockImplementationOnce(async (_work, _draft, body) => ({ ...body, revision: 'f3' }));
  await openFilm(savedWork({ contentHash: 'script', finishing: { revision: 'f1', shots } }));
  fireEvent.click(projectFrame('16:9 · 1920×1080'));
  const aspect = screen.getByLabelText('Aspect ratio');
  expect(aspect).toHaveFocus();
  fireEvent.change(aspect, { target: { value: '4:3' } });
  fireEvent.change(screen.getByLabelText('Frame height'), { target: { value: '720' } });
  renderMenu();
  fireEvent.click(screen.getByText('Advanced · Separate timeline and export', { selector: 'summary' }));
  expect(fullCutButton()).toBeDisabled();
  expect(saveWritersRoomFinishing).toHaveBeenCalledTimes(1);
  const frame = { aspect: '4:3', height: 1080 };
  expect(saveWritersRoomFinishing).toHaveBeenCalledWith('example', 'one', expect.objectContaining({ baseRevision: 'f1', frame, shots }), { silent: true });
  await act(async () => saving.resolve({ revision: 'f2', frame, shots }));
  await waitFor(() => expect(fullCutButton()).toBeEnabled());
  expect(saveWritersRoomFinishing).toHaveBeenLastCalledWith('example', 'one',
    expect.objectContaining({ baseRevision: 'f2', frame: { aspect: '4:3', height: 720 }, shots }), { silent: true });
  expect(projectFrame('4:3 · 960×720')).toBeInTheDocument();
  expect(screen.getByText('4:3 · 960×720')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Edit frame' }));
  expect(aspect).toHaveFocus();
  fireEvent.click(projectSummary());
  await act(async () => openPanel('look'));
  expect(panel('look').getByLabelText('Aspect')).toHaveValue('4:3');
  expect(panel('look').getByLabelText('Height')).toHaveValue('720');
});

it('waits for a new frame to save before offering generation and passes that size and the original still to Video Gen', async () => {
  const saving = Promise.withResolvers();
  saveWritersRoomFinishing.mockReturnValueOnce(saving.promise);
  await openFilm(savedWork({ contentHash: 'script' }), '/film/example/shot/pier');
  openPromptTools();
  const video = screen.getByRole('button', { name: 'Open Video Gen' });
  const clips = panel('shots').getByRole('button', { name: /Clips for shots with a still/ });
  fireEvent.click(projectFrame('16:9 · 1920×1080'));
  fireEvent.change(screen.getByLabelText('Aspect ratio'), { target: { value: '4:3' } });
  expect(stillsButton(1)).toBeDisabled();
  expect(clips).toBeDisabled();
  expect(video).toBeDisabled();
  await act(async () => saving.resolve({ revision: 'saved', frame: { aspect: '4:3', height: 1080 } }));
  expect(stillsButton(1)).toBeEnabled();
  expect(clips).toBeEnabled();
  expect(video).toBeEnabled();
  fireEvent.click(video);
  expect(await screen.findByText(/^\/media\/video\?width=1440&height=1080&.*sourceImageFile=pier.png/)).toBeInTheDocument();
});

it('retains a wide source while switching from a 4:3 cut to a cropped portrait cut', async () => {
  const saving = Promise.withResolvers();
  const frame = { aspect: '4:3', height: 1080 };
  saveWritersRoomFinishing.mockReturnValueOnce(saving.promise).mockImplementationOnce(async (_work, _draft, body) => ({ ...body, revision: 'third' }));
  await openFilm(savedWork({ contentHash: 'script', finishing: { revision: 'first', frame } }), '/film/example/shot/pier');
  openPromptTools();
  const video = screen.getByRole('button', { name: 'Open Video Gen' });
  fireEvent.click(projectFrame('4:3 · 1440×1080'));
  fireEvent.change(screen.getByLabelText('New footage'), { target: { value: '16:9' } });
  expect(video).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Framing'), { target: { value: 'crop' } });
  fireEvent.change(screen.getByLabelText('Aspect ratio'), { target: { value: '9:16' } });
  await act(async () => saving.resolve({ revision: 'second', frame: { ...frame, sourceAspect: '16:9' } }));
  await waitFor(() => expect(video).toBeEnabled());
  expect(saveWritersRoomFinishing).toHaveBeenLastCalledWith('example', 'one', expect.objectContaining({
    baseRevision: 'second', frame: { aspect: '9:16', height: 1920, sourceAspect: '16:9', fit: 'crop' },
  }), { silent: true });
  expect(projectFrame('9:16 · 1080×1920')).toBeInTheDocument();
  fireEvent.click(video);
  expect(await screen.findByText(/^\/media\/video\?width=1920&height=1080&.*sourceImageFile=pier.png/)).toBeInTheDocument();
});

it('keeps generation blocked when the director switches back before the first source preference saves', async () => {
  const saving = Promise.withResolvers();
  const frame = { aspect: '4:3', height: 1080 };
  saveWritersRoomFinishing.mockReturnValueOnce(saving.promise).mockImplementationOnce(async (_work, _draft, body) => ({ ...body, revision: 'back' }));
  await openFilm(savedWork({ contentHash: 'script', finishing: { revision: 'initial', frame } }));
  fireEvent.click(projectFrame('4:3 · 1440×1080'));
  const select = screen.getByLabelText('New footage');
  fireEvent.change(select, { target: { value: '16:9' } });
  fireEvent.change(select, { target: { value: '' } });
  expect(stillsButton(1)).toBeDisabled();
  await act(async () => saving.resolve({ revision: 'wide', frame: { ...frame, sourceAspect: '16:9' } }));
  await waitFor(() => expect(stillsButton(1)).toBeEnabled());
  expect(saveWritersRoomFinishing).toHaveBeenLastCalledWith('example', 'one', expect.objectContaining({ baseRevision: 'wide', frame }), { silent: true });
});

it('retries the complete frame shown after a height edit arrives during a failed aspect save', async () => {
  const saving = Promise.withResolvers();
  saveWritersRoomFinishing.mockReturnValueOnce(saving.promise).mockImplementationOnce(async (_work, _draft, body) => ({ ...body, revision: 'saved' }));
  await openFilm(savedWork({ contentHash: 'script' }));
  fireEvent.click(projectFrame('16:9 · 1920×1080'));
  fireEvent.change(screen.getByLabelText('Aspect ratio'), { target: { value: '4:3' } });
  fireEvent.change(screen.getByLabelText('Frame height'), { target: { value: '720' } });
  await act(async () => saving.reject(new Error('Connection lost')));
  expect(screen.getByRole('alert')).toHaveTextContent('Finishing not saved');
  expect(projectFrame('4:3 · 960×720')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  expect(saveWritersRoomFinishing).toHaveBeenLastCalledWith('example', 'one',
    expect.objectContaining({ baseRevision: null, frame: { aspect: '4:3', height: 720 } }), { silent: true });
  expect(projectFrame('4:3 · 960×720')).toBeInTheDocument();
});

it('keeps a same-size MP4 out of Publish when changing the framing failed to save', async () => {
  const canvas = { width: 1440, height: 1080 };
  listFilmCuts.mockResolvedValueOnce([{
    projectId: 'first', name: 'Harbor', draftId: 'one', contentHash: 'script', finishingRevision: 'f1',
    createdAt: '2026-01-01T00:00:00.000Z', canvas, lastRender: { historyId: 'mp4', filename: 'fit.mp4', canvas },
  }]);
  await openFilm(savedWork({ contentHash: 'script', finishing: { revision: 'f1', frame: { aspect: '4:3', height: 1080 } } }));
  renderMenu();
  expect(screen.getByRole('link', { name: 'Publish Harbor' })).toBeInTheDocument();
  saveWritersRoomFinishing.mockRejectedValueOnce(new Error('Offline'));
  fireEvent.change(screen.getByLabelText('Framing'), { target: { value: 'crop' } });
  expect(await screen.findByRole('alert')).toHaveTextContent('Finishing not saved');
  expect(screen.queryByRole('link', { name: 'Publish Harbor' })).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Download older MP4 of Harbor' })).toBeInTheDocument();
});

it('keeps the previous widescreen export visible but out of Publish after a cut is updated to the project frame', async () => {
  const wide = { width: 1920, height: 1080 };
  const canvas = { width: 1440, height: 1080 };
  const source = { draftId: 'one', contentHash: 'script' };
  const cut = { name: 'Harbor', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
  // A cut prepared without passing a finishing revision can have the right content and the wrong size.
  listFilmCuts.mockResolvedValueOnce([{ ...source, ...cut, projectId: 'first', canvas: wide, lastRender: { historyId: 'mp4', filename: 'wide.mp4', canvas: wide } }]);
  updateFilmCut.mockResolvedValueOnce({ project: { ...cut, source, id: 'first', canvas }, overlaysPastEnd: [] });
  await openFilm(savedWork({ contentHash: 'script', finishing: { revision: 'f2', frame: { aspect: '4:3', height: 1080 } } }));
  renderMenu();
  expect(screen.getByText('4:3 · 1440×1080')).toBeInTheDocument();
  expect(screen.getByText(/Changes since the last full cut · frame size/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Other cuts (1)' }));
  expect(screen.getByText(/Cut · 16:9 · 1920×1080/)).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'Publish Harbor' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Update Harbor' }));
  expect(await screen.findByRole('button', { name: 'Render Harbor' })).toBeInTheDocument();
  expect(screen.getByText('Older MP4 · 16:9 · 1920×1080')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Download older MP4 of Harbor' })).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: 'Publish Harbor' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Render Harbor' })).toBeEnabled();
});
