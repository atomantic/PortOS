import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import toast from '../ui/Toast';
import PromptRefineModal from './PromptRefineModal';
import { normalizeImage, normalizeVideo } from './normalize';

import { refineMediaPrompt } from '../../services/apiMediaJobs.js';
import { generateVideo, generateImage } from '../../services/apiImageVideo.js';
import { getActiveProvider } from '../../services/apiDefaultModel.js';
import { findEnabledByRole } from '../../test/enabledBarrier.js';

vi.mock('../../services/apiDefaultModel.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveProvider: vi.fn().mockResolvedValue({ id: 'example-provider', name: 'Example Provider' }),
}));

vi.mock('../ui/Toast', () => ({ default: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }));

vi.mock('../../services/apiImageVideo.js', () => ({
  generateImage: vi.fn(),
  generateVideo: vi.fn(),
}));
vi.mock('../../services/apiMediaJobs.js', () => ({
  refineMediaPrompt: vi.fn(),
}));

const videoRecord = (tiling) => normalizeVideo({
  id: 'example-video',
  filename: 'example-video.mp4',
  prompt: 'a paper boat',
  modelId: 'example-model',
  tiling,
});

describe('PromptRefineModal video queue payload', () => {
  beforeEach(() => {
  localStorage.clear();
    vi.clearAllMocks();
    getActiveProvider.mockResolvedValue({ id: 'example-provider', name: 'Example Provider' });
    vi.mocked(refineMediaPrompt).mockResolvedValue({
      prompt: 'a paper boat drifting downstream',
      negativePrompt: '',
      rationale: 'Added motion.',
    });
    vi.mocked(generateVideo).mockResolvedValue({ position: 1 });
  });

  async function refineAndQueue(item) {
    render(<PromptRefineModal item={item} open onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Feedback'), { target: { value: 'Add motion' } });
    fireEvent.click(screen.getByRole('button', { name: 'Refine Prompt' }));
    await findEnabledByRole('button', { name: 'Queue Render' });
    fireEvent.click(screen.getByRole('button', { name: 'Queue Render' }));
    await waitFor(() => expect(generateVideo).toHaveBeenCalled());
  }

  it('shows one error toast and keeps the queue action available on video POST failure', async () => {
    const actual = await vi.importActual('../../services/apiImageVideo.js');
    vi.mocked(generateVideo).mockImplementation(actual.generateVideo);
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ error: 'Video service unavailable' }, { status: 503 }),
    );
    try {
      await refineAndQueue(videoRecord('spatial'));

      await waitFor(() => expect(screen.getByRole('button', { name: 'Queue Render' })).toBeEnabled());
      expect(toast.error).toHaveBeenCalledExactlyOnceWith('Video service unavailable');
      expect(fetchMock).toHaveBeenCalledWith('/api/video-gen', expect.objectContaining({ method: 'POST' }));
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('omits legacy boolean tiling before queueing a refined saved video', async () => {
    await refineAndQueue(videoRecord(true));

    expect(generateVideo).toHaveBeenCalledWith(expect.not.objectContaining({ tiling: true }));
    expect(generateVideo.mock.calls[0][0]).not.toHaveProperty('tiling');
  });

  it('says which parts of the answer the server shortened', async () => {
    vi.mocked(refineMediaPrompt).mockResolvedValue({
      prompt: 'a paper boat', negativePrompt: 'crowds', rationale: 'Calmer.', truncatedFields: ['negativePrompt', 'rationale', 'changes'],
    });
    render(<PromptRefineModal item={videoRecord('spatial')} open onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Feedback'), { target: { value: 'Add motion' } });
    fireEvent.click(screen.getByRole('button', { name: 'Refine Prompt' }));
    expect(await screen.findByRole('status')).toHaveTextContent('shortened: negative prompt, rationale.');
  });

  it('retains a recognized tiling mode in the queue payload', async () => {
    await refineAndQueue(videoRecord('spatial'));

    expect(generateVideo).toHaveBeenCalledWith(expect.objectContaining({ tiling: 'spatial' }));
  });

  it('sends no provider in Auto mode and sends the fixed selection when pinned', async () => {
    const view = render(<PromptRefineModal item={videoRecord('spatial')} open onClose={vi.fn()} />);
    expect(await screen.findByRole('button', { name: /Default model: .*\(system default\)/ })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Feedback'), { target: { value: 'Add motion' } });
    fireEvent.click(screen.getByRole('button', { name: 'Refine Prompt' }));
    await waitFor(() => expect(refineMediaPrompt).toHaveBeenCalledTimes(1));
    expect(refineMediaPrompt.mock.calls[0][0]).not.toHaveProperty('providerId');
    view.unmount();

    localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({ providerId: 'example-provider', providerName: 'Example Provider', model: 'example-model', effort: 'high' }));
    render(<PromptRefineModal item={videoRecord('spatial')} open onClose={vi.fn()} />);
    expect(await screen.findByRole('button', { name: /Default model: Example Provider · example-model · high/ })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Feedback'), { target: { value: 'Add motion' } });
    fireEvent.click(screen.getByRole('button', { name: 'Refine Prompt' }));
    await waitFor(() => expect(refineMediaPrompt).toHaveBeenCalledTimes(2));
    expect(refineMediaPrompt.mock.calls[1][0]).toMatchObject({
      providerId: 'example-provider',
      model: 'example-model',
      effort: 'high',
    });
  });
});

// Uniquely catches the modal hiding what Refine sent the AI, or keeping one
// record's sent prompt on another (#11317).
describe('PromptRefineModal sent prompt', () => {
  it('lists what Refine sent and clears it when the record changes', async () => {
    vi.mocked(refineMediaPrompt).mockResolvedValue({
      prompt: 'a paper boat drifting', negativePrompt: '', rationale: 'Added motion.',
      sentPrompt: 'policy\n\nUSER FEEDBACK:\nAdd motion',
      promptAdditions: [{ id: 'refine-instructions', label: 'Refine instructions', text: 'USER FEEDBACK:\n[your feedback]' }],
    });
    const { rerender } = render(<PromptRefineModal item={videoRecord('spatial')} open onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Feedback'), { target: { value: 'Add motion' } });
    fireEvent.click(screen.getByRole('button', { name: 'Refine Prompt' }));
    expect(await screen.findByRole('button', { name: '+ Refine instructions' })).toBeInTheDocument();
    rerender(<PromptRefineModal item={{ ...videoRecord('spatial'), key: 'another-video' }} open onClose={vi.fn()} />);
    await waitFor(() => expect(screen.queryByRole('button', { name: '+ Refine instructions' })).not.toBeInTheDocument());
  });
});

it('files a refined avatar render in the caller’s collection without changing its source', async () => {
  vi.mocked(refineMediaPrompt).mockResolvedValue({ prompt: 'a bright radio operator portrait' });
  vi.mocked(generateImage).mockResolvedValue({ position: 1 });
  const item = normalizeImage({ filename: 'avatar.png', prompt: 'a radio operator portrait', width: 1024, height: 1024 });
  render(<PromptRefineModal item={item} open onClose={vi.fn()} imageCollectionName="Avatars" />);
  fireEvent.change(screen.getByLabelText('Feedback'), { target: { value: 'Make the light brighter' } });
  fireEvent.click(screen.getByRole('button', { name: 'Refine Prompt' }));
  fireEvent.click(await findEnabledByRole('button', { name: 'Queue Render' }));
  await waitFor(() => expect(generateImage).toHaveBeenCalledWith(expect.objectContaining({
    collectionName: 'Avatars', prompt: 'a bright radio operator portrait', width: 1024, height: 1024,
  })));
});
