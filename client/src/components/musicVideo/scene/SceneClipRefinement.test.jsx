import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import SceneClipRefinement from './SceneClipRefinement.jsx';

const api = vi.hoisted(() => ({ getClipRefinementOptions: vi.fn(), previewMusicVideoClipRefinement: vi.fn(), refineMusicVideoClip: vi.fn() }));
vi.mock('../../../services/apiMusicVideo.js', () => api);
vi.mock('../../ui/Toast', () => ({ default: { success: vi.fn() } }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

const dryRun = (overrides = {}) => ({
  dryRun: true, intent: 'free', prompt: 'p', effectivePrompt: 'EXACT SENT PROMPT',
  source: { id: 'test-clip', filename: 'test.mp4', revision: '0123456789abcdef', sentRange: { startSec: 0, endSec: 4 }, requestedRange: null, audio: 'The whole source file is uploaded.' },
  backend: { id: 'fal', label: 'Seedance 2.5' }, attachments: [{ kind: 'video', role: 'source', name: '@Video1', filename: 'test.mp4' }],
  outputAudio: 'The result is silent.', cost: { estimateUsd: null, priced: false, basis: 'No estimate.' }, blockers: [], ...overrides,
});

it('previews the request, then sends the chosen model, verbatim prompt, only the picked images and the previewed revision', async () => {
  api.getClipRefinementOptions.mockResolvedValue({
    source: { id: 'test-clip', filename: 'test.mp4' },
    models: [{ id: 'gemini', label: 'Gemini Omni', enabled: true, limit: 5 }, { id: 'fal', label: 'Seedance 2.5', enabled: true, limit: 30 }],
    references: [{ id: 'bike.png', imageId: 'bike.png', label: 'Bike', role: 'prop' }, { id: 'cast.png', imageId: 'cast.png', label: 'Cast visual' }],
  });
  api.previewMusicVideoClipRefinement.mockResolvedValue(dryRun());
  api.refineMusicVideoClip.mockResolvedValue({ job: { jobId: 'fake-job' } });
  const close = vi.fn();
  render(<SceneClipRefinement projectId="test-project" sceneId="test-shot" sourceId="test-clip" onClose={close} />);
  const submit = await screen.findByRole('button', { name: 'Queue refinement' });
  expect(submit).toBeDisabled();
  expect(screen.getByLabelText('Source clip')).toHaveAttribute('src', '/data/videos/test.mp4');
  fireEvent.change(screen.getByLabelText('Video edit model'), { target: { value: 'fal' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add reference images' }));
  fireEvent.click(screen.getByRole('button', { name: 'Objects' }));
  expect(screen.queryByRole('button', { name: 'Cast visual' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Bike' }));
  const prompt = '  Adjust @Video1 to match @Image1.\nKeep the framing.  ';
  fireEvent.change(screen.getByLabelText('Edit prompt'), { target: { value: prompt } });
  expect(submit).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Preview request' }));
  expect(await screen.findByText('EXACT SENT PROMPT')).toBeInTheDocument();
  const body = { backend: 'fal', intent: 'free', prompt, referenceImages: ['bike.png'] };
  expect(api.previewMusicVideoClipRefinement).toHaveBeenCalledExactlyOnceWith('test-project', 'test-shot', 'test-clip', body, { silent: true });
  expect(api.refineMusicVideoClip).not.toHaveBeenCalled();
  fireEvent.click(submit);
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(api.refineMusicVideoClip).toHaveBeenCalledExactlyOnceWith(
    'test-project', 'test-shot', 'test-clip', { ...body, expectedSourceRevision: '0123456789abcdef' }, { silent: true },
  );
});

it('sends lighting fields, waits for a fresh preview after an edit and needs a tick for an unpriced render', async () => {
  api.getClipRefinementOptions.mockResolvedValue({
    source: { id: 'test-clip', filename: 'test.mp4' },
    models: [{ id: 'fal', label: 'Seedance 2.5', enabled: true, limit: 30 }], references: [],
  });
  api.previewMusicVideoClipRefinement.mockResolvedValue(dryRun({
    intent: 'lighting', blockers: [{ code: 'CLIP_REFINEMENT_PRICE_UNKNOWN', message: 'No list price.' }],
    lighting: { preserve: [{ id: 'identity', label: 'Identity' }], localAlternative: 'Try Film Look.' },
  }));
  api.refineMusicVideoClip.mockResolvedValue({ job: { jobId: 'fake-job' } });
  render(<SceneClipRefinement projectId="test-project" sceneId="test-shot" sourceId="test-clip" onClose={vi.fn()} />);
  fireEvent.click(await screen.findByRole('radio', { name: 'Lighting only' }));
  fireEvent.change(screen.getByLabelText('What changes'), { target: { value: 'Warm the far wall' } });
  fireEvent.click(screen.getByRole('button', { name: 'Preview request' }));
  expect(await screen.findByText(/Try Film Look/)).toBeInTheDocument();
  const submit = screen.getByRole('button', { name: 'Queue refinement' });
  expect(submit).toBeDisabled();
  fireEvent.click(screen.getByRole('checkbox', { name: 'I accept an unpriced render' }));
  fireEvent.change(screen.getByLabelText('Where'), { target: { value: 'far wall' } });
  expect(submit).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Preview again' })).toBeEnabled();
  fireEvent.click(screen.getByRole('button', { name: 'Preview again' }));
  await waitFor(() => expect(submit).toBeEnabled());
  fireEvent.click(submit);
  await waitFor(() => expect(api.refineMusicVideoClip).toHaveBeenCalledOnce());
  expect(api.refineMusicVideoClip.mock.calls[0][3]).toEqual({
    backend: 'fal', intent: 'lighting', lighting: { change: 'Warm the far wall', where: 'far wall', when: '' },
    referenceImages: [], expectedSourceRevision: '0123456789abcdef', acceptUnpriced: true,
  });
});

it('requires an explicit motion-guide source confirmation before previewing', async () => {
  api.getClipRefinementOptions.mockResolvedValue({
    source: { id: 'test-guide', filename: 'guide.mp4', motionReference: true },
    models: [{ id: 'gemini', label: 'Gemini Omni', enabled: true, limit: 5 }],
    references: [],
  });
  api.previewMusicVideoClipRefinement.mockResolvedValue(dryRun());
  api.refineMusicVideoClip.mockResolvedValue({ job: { jobId: 'fake-job' } });
  render(<SceneClipRefinement projectId="test-project" sceneId="test-shot" sourceId="test-guide" onClose={vi.fn()} />);
  const previewButton = await screen.findByRole('button', { name: 'Preview request' });
  fireEvent.change(screen.getByLabelText('Edit prompt'), { target: { value: 'Follow the motion.' } });
  expect(previewButton).toBeDisabled();
  fireEvent.click(screen.getByRole('checkbox', { name: 'Use this motion guide as the source clip for refinement' }));
  const submit = screen.getByRole('button', { name: 'Queue refinement' });
  fireEvent.click(previewButton);
  await waitFor(() => expect(submit).toBeEnabled());
  fireEvent.click(submit);
  await waitFor(() => expect(api.refineMusicVideoClip).toHaveBeenCalledOnce());
});
