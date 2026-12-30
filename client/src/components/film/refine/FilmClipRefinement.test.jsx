import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import FilmClipRefinement from './FilmClipRefinement.jsx';

const api = vi.hoisted(() => ({ getFilmClipRefinementOptions: vi.fn(), previewFilmClipRefinement: vi.fn(), queueFilmClipRefinement: vi.fn() }));
vi.mock('../../../services/apiFilm.js', () => api);
vi.mock('./FilmReferenceTake.jsx', () => ({ default: ({ source, cut }) => <p>Motion from {source} beside {cut.next.sceneId}</p> }));
vi.mock('../../ui/Toast', () => ({ default: { success: vi.fn() } }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it('previews and queues the same edit of the take against the saved draft, sending only the pictures picked', async () => {
  const draft = { draftVersionId: 'wr-draft-0001', expectedContentHash: 'a'.repeat(64) };
  api.getFilmClipRefinementOptions.mockResolvedValue({
    source: { id: 'take-1', filename: 'take-1.mp4' }, revision: '0123456789abcdef', draft,
    models: [{ id: 'fal-kling-o3', label: 'Kling O3 Pro', enabled: true, limit: 4, outputAudio: 'optional' }],
    references: [{ id: 'still.png', imageId: 'still.png', label: 'Approved still' }, { id: 'alt.png', imageId: 'alt.png', label: 'Alternate still' }, { id: 'lantern.png', imageId: 'lantern.png', label: 'Brass lantern', role: 'prop' }],
  });
  api.previewFilmClipRefinement.mockResolvedValue({
    intent: 'lighting', prompt: 'p', effectivePrompt: 'Lighting-only edit of @Video1.', blockers: [], outputAudio: 'The result keeps the source sound.',
    source: { filename: 'take-1.mp4', revision: '0123456789abcdef', sentRange: { startSec: 0, endSec: 4 }, requestedRange: null, audio: 'Whole file.' },
    backend: { label: 'Kling O3 Pro' }, attachments: [], cost: { estimateUsd: 0.67, priced: true, basis: 'List price.' },
  });
  api.queueFilmClipRefinement.mockResolvedValue({ job: { jobId: 'fake-job' } });
  const close = vi.fn();
  render(<FilmClipRefinement workId="wr-work-1" shotId="K1" source="take-1.mp4" note="Make it warmer" cut={{ next: { sceneId: 'K2' } }} onClose={close} />);
  // Editing the clip stays the default; borrowing its motion is a separate choice with none of the edit's controls.
  expect(await screen.findByRole('radio', { name: 'Edit this clip' })).toBeChecked();
  fireEvent.click(screen.getByRole('radio', { name: 'Borrow its motion' }));
  expect(screen.getByText('Motion from take-1.mp4 beside K2')).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Queue edit' })).toBeNull();
  fireEvent.click(screen.getByRole('radio', { name: 'Edit this clip' }));
  expect(await screen.findByLabelText('Edit prompt')).toHaveValue('Make it warmer');
  fireEvent.click(screen.getByRole('radio', { name: 'Lighting only' }));
  fireEvent.change(screen.getByLabelText('What changes'), { target: { value: 'Warm the window light' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add reference' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Alternate still' }));
  fireEvent.click(screen.getByRole('button', { name: 'Add reference' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Brass lantern' }));
  fireEvent.click(screen.getByRole('button', { name: 'Remove reference Brass lantern' }));
  fireEvent.click(screen.getByRole('checkbox', { name: 'Keep the source sound in the result' }));
  const submit = screen.getByRole('button', { name: 'Queue edit' });
  fireEvent.click(screen.getByRole('button', { name: 'Preview request' }));
  expect(await screen.findByText('Lighting-only edit of @Video1.')).toBeInTheDocument();
  const body = {
    backend: 'fal-kling-o3', intent: 'lighting', lighting: { change: 'Warm the window light', where: '', when: '' },
    referenceImages: ['alt.png'], includeAudio: true, ...draft, source: 'take-1.mp4',
  };
  expect(api.getFilmClipRefinementOptions).toHaveBeenCalledWith('wr-work-1', 'K1', 'take-1.mp4', { silent: true });
  expect(api.previewFilmClipRefinement).toHaveBeenCalledExactlyOnceWith('wr-work-1', 'K1', body, { silent: true });
  await waitFor(() => expect(submit).toBeEnabled());
  fireEvent.click(submit);
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(api.queueFilmClipRefinement).toHaveBeenCalledExactlyOnceWith('wr-work-1', 'K1', { ...body, expectedSourceRevision: '0123456789abcdef' }, { silent: true });
});
