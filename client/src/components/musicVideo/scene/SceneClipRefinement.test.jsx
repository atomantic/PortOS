import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import SceneClipRefinement from './SceneClipRefinement.jsx';

const api = vi.hoisted(() => ({ getClipRefinementOptions: vi.fn(), refineMusicVideoClip: vi.fn() }));
vi.mock('../../../services/apiMusicVideo.js', () => api);
vi.mock('../../ui/Toast', () => ({ default: { success: vi.fn() } }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

it('previews the requested take and sends the chosen model, verbatim prompt and only the picked images', async () => {
  api.getClipRefinementOptions.mockResolvedValue({
    source: { id: 'test-clip', filename: 'test.mp4' },
    models: [{ id: 'gemini', label: 'Gemini Omni', enabled: true, limit: 5 }, { id: 'fal', label: 'Seedance 2.5', enabled: true, limit: 30 }],
    references: [{ id: 'bike.png', imageId: 'bike.png', label: 'Bike', role: 'prop' }, { id: 'cast.png', imageId: 'cast.png', label: 'Cast visual' }],
  });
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
  fireEvent.click(submit);
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(api.refineMusicVideoClip).toHaveBeenCalledExactlyOnceWith(
    'test-project', 'test-shot', 'test-clip', { backend: 'fal', prompt, referenceImages: ['bike.png'] }, { silent: true },
  );
});

it('requires an explicit motion-guide source confirmation before queuing', async () => {
  api.getClipRefinementOptions.mockResolvedValue({
    source: { id: 'test-guide', filename: 'guide.mp4', motionReference: true },
    models: [{ id: 'gemini', label: 'Gemini Omni', enabled: true, limit: 5 }],
    references: [],
  });
  api.refineMusicVideoClip.mockResolvedValue({ job: { jobId: 'fake-job' } });
  render(<SceneClipRefinement projectId="test-project" sceneId="test-shot" sourceId="test-guide" onClose={vi.fn()} />);
  const submit = await screen.findByRole('button', { name: 'Queue refinement' });
  fireEvent.change(screen.getByLabelText('Edit prompt'), { target: { value: 'Follow the motion.' } });
  expect(submit).toBeDisabled();
  fireEvent.click(screen.getByRole('checkbox', { name: 'Use this motion guide as the source clip for refinement' }));
  fireEvent.click(submit);
  await waitFor(() => expect(api.refineMusicVideoClip).toHaveBeenCalledOnce());
});
