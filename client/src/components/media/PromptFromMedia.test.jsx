import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route, Link, useLocation, useNavigate } from '../../lib/router/index.js';
import PromptFromMedia, { PromptFromMediaModal } from './PromptFromMedia';
import * as api from '../../services/apiMediaJobs';

vi.mock('../../services/socket', () => ({ default: { on: vi.fn(), off: vi.fn(), emit: vi.fn() } }));

vi.mock('../../hooks/useProviderModels', () => ({
  default: vi.fn(() => ({
    providers: [
      { id: 'openai', name: 'OpenAI', type: 'api', enabled: true, defaultModel: 'gpt-4o' },
    ],
    selectedProviderId: 'openai',
    selectedModel: 'gpt-4o',
    availableModels: ['gpt-4o'],
    setSelectedProviderId: vi.fn(),
    setSelectedModel: vi.fn(),
    loading: false,
  })),
}));

vi.mock('../../hooks/useVisionModelIds', () => ({
  default: () => ({ idsByProvider: null, loaded: true }),
}));

vi.mock('../../services/apiMediaJobs', () => ({
  promptFromMedia: vi.fn(),
  promptFromNativeVideo: vi.fn(),
  listMediaPromptExaminations: vi.fn(async () => ({ items: [], hasMore: false })),
  getMediaPromptExamination: vi.fn(),
}));

vi.mock('../imageGen/GalleryImagePicker', () => ({
  default: ({ open, onSelect, onClose }) => open && (
    <button type="button" onClick={() => {
      onSelect({ kind: 'image', filename: 'replacement.png' });
      onClose();
    }}>Choose replacement image</button>
  ),
}));
vi.mock('../videoGen/GalleryVideoPicker', () => ({ default: () => null }));

const INITIAL = {
  kind: 'image',
  filename: 'still.png',
  previewUrl: '/data/images/still.png',
  prompt: 'a reference still',
};

function renderPanel(props = {}) {
  return render(
    <MemoryRouter>
      <PromptFromMedia
        kindDefault="image"
        applyKind="image"
        initialSource={INITIAL}
        setPrompt={vi.fn()}
        setNegativePrompt={vi.fn()}
        {...props}
      />
    </MemoryRouter>,
  );
}

describe('PromptFromMedia', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sends the selected still to a vision provider and applies the image prompt', async () => {
    const setPrompt = vi.fn();
    const setNegativePrompt = vi.fn();
    vi.mocked(api.promptFromMedia).mockResolvedValue({
      imagePrompt: 'moonlit painted wizard',
      imageNegativePrompt: 'blurry',
      rationale: 'Painted moonlight look.',
    });

    renderPanel({ setPrompt, setNegativePrompt });

    fireEvent.click(screen.getByRole('button', { name: /create prompt/i }));

    await waitFor(() => {
      expect(api.promptFromMedia).toHaveBeenCalledWith({
        sourceKind: 'image',
        filename: 'still.png',
        videoId: undefined,
        targets: ['image'],
        providerId: 'openai',
        model: 'gpt-4o',
        effort: undefined,
      }, { signal: expect.any(AbortSignal) });
    });

    fireEvent.click(screen.getByRole('button', { name: /use as prompt/i }));
    expect(setPrompt).toHaveBeenCalledWith('moonlit painted wizard');
    expect(setNegativePrompt).toHaveBeenCalledWith('blurry');
  });

  it('locks generation across two activations before the disabled state can render', async () => {
    const request = Promise.withResolvers();
    vi.mocked(api.promptFromMedia).mockReturnValue(request.promise);
    renderPanel();
    const create = screen.getByRole('button', { name: 'Create prompt' });

    act(() => {
      fireEvent.click(create);
      fireEvent.click(create);
    });

    expect(api.promptFromMedia).toHaveBeenCalledTimes(1);
    await act(async () => { request.resolve({ imagePrompt: 'Finished prompt' }); await request.promise; });
    expect(screen.getByRole('textbox', { name: 'Image prompt' })).toHaveValue('Finished prompt');
  });

  it('retains the active analysis across host metadata refresh for the same asset', async () => {
    const request = Promise.withResolvers();
    const onResult = vi.fn();
    vi.mocked(api.promptFromMedia).mockReturnValueOnce(request.promise);
    const { rerender } = renderPanel({ onResult });
    fireEvent.click(screen.getByRole('button', { name: 'Create prompt' }));
    const [, options] = vi.mocked(api.promptFromMedia).mock.lastCall;
    rerender(<MemoryRouter>
      <PromptFromMedia kindDefault="image" initialSource={{ ...INITIAL, prompt: 'resynced metadata' }} onResult={onResult} />
    </MemoryRouter>);
    expect(options.signal.aborted).toBe(false);
    expect(screen.getByRole('button', { name: /reading media/i })).toBeDisabled();
    expect(api.promptFromMedia).toHaveBeenCalledTimes(1);
    await act(async () => { request.resolve({ imagePrompt: 'Result after refresh' }); await request.promise; });
    expect(screen.getByRole('textbox', { name: 'Image prompt' })).toHaveValue('Result after refresh');
    expect(onResult).toHaveBeenCalledOnce();
  });

  it('keeps a request failure visible in the panel after the spinner ends', async () => {
    vi.mocked(api.promptFromMedia).mockRejectedValueOnce(new Error('Connection interrupted'));
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: 'Create prompt' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Connection interrupted');
    expect(screen.getByRole('button', { name: 'Create prompt' })).toBeEnabled();
  });

  it('discards a late response when the source is cleared', async () => {
    const request = Promise.withResolvers();
    const onResult = vi.fn();
    vi.mocked(api.promptFromMedia).mockReturnValue(request.promise);
    renderPanel({ onResult });

    fireEvent.click(screen.getByRole('button', { name: 'Create prompt' }));
    const [, options] = vi.mocked(api.promptFromMedia).mock.lastCall;
    fireEvent.click(screen.getByRole('button', { name: 'Clear selected media' }));
    await act(() => request.resolve({ imagePrompt: 'Stale prompt' }));

    expect(screen.queryByRole('textbox', { name: 'Image prompt' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create prompt' })).toBeDisabled();
    expect(onResult).not.toHaveBeenCalled();
    expect(options.signal.aborted).toBe(true);
  });

  it.each(['host source', 'gallery selection'])('keeps the replacement run locked after a %s change', async (change) => {
    const previous = Promise.withResolvers();
    const current = Promise.withResolvers();
    const onResult = vi.fn();
    vi.mocked(api.promptFromMedia)
      .mockReturnValueOnce(previous.promise)
      .mockReturnValueOnce(current.promise);
    const { rerender } = renderPanel({ onResult });

    fireEvent.click(screen.getByRole('button', { name: 'Create prompt' }));
    const [, options] = vi.mocked(api.promptFromMedia).mock.lastCall;
    if (change === 'host source') {
      rerender(<MemoryRouter>
        <PromptFromMedia
          kindDefault="image"
          initialSource={{ kind: 'image', filename: 'replacement.png' }}
          onResult={onResult}
        />
      </MemoryRouter>);
    } else {
      fireEvent.click(screen.getByRole('button', { name: 'Pick image' }));
      fireEvent.click(screen.getByRole('button', { name: 'Choose replacement image' }));
    }
    fireEvent.click(screen.getByRole('button', { name: 'Create prompt' }));
    await act(async () => { previous.resolve({ imagePrompt: 'Stale prompt' }); await previous.promise; });

    expect(screen.queryByRole('textbox', { name: 'Image prompt' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /reading media/i })).toBeDisabled();
    expect(onResult).not.toHaveBeenCalled();
    expect(options.signal.aborted).toBe(true);
    expect(api.promptFromMedia).toHaveBeenLastCalledWith(
      expect.objectContaining({ filename: 'replacement.png' }),
      { signal: expect.any(AbortSignal) },
    );

    const result = { imagePrompt: 'Replacement prompt' };
    await act(async () => { current.resolve(result); await current.promise; });
    expect(screen.getByRole('textbox', { name: 'Image prompt' })).toHaveValue(result.imagePrompt);
    expect(onResult).toHaveBeenCalledExactlyOnceWith(result);
  });

  it('can request both image and video prompts from a gallery clip', async () => {
    vi.mocked(api.promptFromMedia).mockResolvedValue({
      imagePrompt: 'a still of the clip',
      videoPrompt: 'the camera dollies past the subject',
      imageNegativePrompt: 'blur',
      videoNegativePrompt: 'flicker',
    });

    renderPanel({
      kindDefault: 'both',
      applyKind: undefined,
      initialSource: { kind: 'video', id: 'vid-1', filename: 'vid-1.mp4', previewUrl: '/data/video-thumbnails/t.jpg' },
    });

    fireEvent.click(screen.getByRole('button', { name: /create prompt/i }));

    expect(await screen.findByRole('textbox', { name: 'Image prompt' })).toHaveValue('a still of the clip');
    expect(api.promptFromMedia).toHaveBeenCalledWith(expect.objectContaining({
      sourceKind: 'video',
      videoId: 'vid-1',
      targets: ['image', 'video'],
    }), { signal: expect.any(AbortSignal) });
    expect(screen.getByRole('textbox', { name: 'Image prompt negative' })).toHaveValue('blur');
    expect(screen.getByRole('textbox', { name: 'Video prompt' })).toHaveValue('the camera dollies past the subject');
    expect(screen.getByRole('textbox', { name: 'Video prompt negative' })).toHaveValue('flicker');
    expect(screen.queryByRole('button', { name: 'Try native video' })).not.toBeInTheDocument();
  });

  it('discloses the destination and sends only after explicit consent for each native run', async () => {
    vi.mocked(api.promptFromNativeVideo).mockResolvedValue({ videoPrompt: 'A blue field with a single chime' });
    renderPanel({
      offerNativeVideo: true,
      kindDefault: 'video',
      initialSource: { kind: 'video', id: 'upload-00000000', filename: 'clip.mp4' },
    });

    fireEvent.click(screen.getByRole('button', { name: 'Try native video' }));
    expect(screen.getByText(/full clip and its audio to OpenAI \(api.openai.com\)/i)).toBeInTheDocument();
    expect(api.promptFromNativeVideo).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel', exact: true }));
    expect(api.promptFromNativeVideo).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Try native video' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send clip to OpenAI' }));
    expect(await screen.findByRole('textbox', { name: 'Video prompt' })).toHaveValue('A blue field with a single chime');
    expect(api.promptFromNativeVideo).toHaveBeenCalledExactlyOnceWith({
      sourceKind: 'video', videoId: 'upload-00000000', filename: 'clip.mp4', targets: ['video'],
      maxVideoPromptLength: undefined, cloudMediaConsent: true,
    }, { signal: expect.any(AbortSignal) });
    expect(api.promptFromMedia).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Send clip to OpenAI' })).not.toBeInTheDocument();
  });

  it('notifies the host via onResult and sends a filename-only clip without a videoId (#4188)', async () => {
    const onResult = vi.fn();
    const payload = {
      videoPrompt: 'a slow dolly through fog',
      videoNegativePrompt: 'jitter',
      rationale: 'Foggy push-in.',
      providerId: 'openai',
      model: 'gpt-4o',
    };
    vi.mocked(api.promptFromMedia).mockResolvedValue(payload);

    renderPanel({
      kindDefault: 'video',
      applyKind: undefined,
      onResult,
      // A mood-board video item resolves by on-disk filename — no history id.
      initialSource: { kind: 'video', filename: 'clip.mp4', previewUrl: '/data/video-thumbnails/clip.jpg' },
    });

    fireEvent.click(screen.getByRole('button', { name: /create prompt/i }));

    await waitFor(() => {
      expect(api.promptFromMedia).toHaveBeenCalledWith(expect.objectContaining({
        sourceKind: 'video',
        videoId: undefined,
        filename: 'clip.mp4',
        targets: ['video'],
      }), { signal: expect.any(AbortSignal) });
    });
    expect(onResult).toHaveBeenCalledWith(payload);
  });

  it('skips the disclosure toggle when hosted as an always-open card', async () => {
    renderPanel({ alwaysOpen: true, initialSource: null, showHistory: true });
    await screen.findByText('No saved examinations yet.');
    expect(screen.queryByRole('button', { name: /toggle prompt from media/i })).toBeNull();
    expect(screen.getByRole('button', { name: /pick image/i })).toBeInTheDocument();
  });
});

// Returning from either renderer restores the complete examination without a provider call.
it('reopens both saved prompts from a durable examination URL', async () => {
  api.getMediaPromptExamination.mockResolvedValue({
    id: 'saved', source: { sourceKind: 'image', filename: 'still.png' },
    result: { imagePrompt: 'Moonlit mountains', videoPrompt: 'Clouds drift over mountains', imageNegativePrompt: 'blur' },
  });
  render(<MemoryRouter initialEntries={['/media/prompt/saved']}><Routes>
    <Route path="/media/prompt/:examinationId" element={<PromptFromMedia alwaysOpen />} />
  </Routes></MemoryRouter>);
  await screen.findByDisplayValue('Moonlit mountains');
  expect(screen.getByDisplayValue('Clouds drift over mountains')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Open in Image Gen' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Open in Video Gen' })).toBeTruthy();
  expect(api.promptFromMedia).not.toHaveBeenCalled();
});

it('does not duplicate a saved examination already received through history refresh', async () => {
  api.listMediaPromptExaminations.mockResolvedValueOnce({
    items: [{ id: 'saved', source: { filename: 'still.png' }, createdAt: '2026-01-01T00:00:00Z' }], hasMore: false,
  });
  api.promptFromMedia.mockResolvedValueOnce({ imagePrompt: 'Mountains', examinationId: 'saved' });
  renderPanel({ showHistory: true });
  await screen.findByRole('button', { name: /Open examination still.png/ });
  fireEvent.click(screen.getByRole('button', { name: 'Create prompt' }));
  await screen.findByDisplayValue('Mountains');
  expect(screen.getAllByRole('button', { name: /Open examination still.png/ })).toHaveLength(1);
});

it('shows thumbnail and prompt previews in a history table below the analysis form and reopens a row', async () => {
  api.listMediaPromptExaminations.mockResolvedValueOnce({ items: [{
    id: 'saved', source: { sourceKind: 'image', filename: 'still.png' }, createdAt: '2026-01-01T00:00:00Z',
    imagePromptPreview: 'Moonlit mountains', videoPromptPreview: 'Clouds drift',
  }, {
    id: 'clip', source: { sourceKind: 'video', filename: 'my clip.mp4' }, createdAt: '2026-01-02T00:00:00Z',
    videoPromptPreview: 'A moving train',
  }], hasMore: true });
  api.getMediaPromptExamination.mockResolvedValueOnce({ id: 'saved', source: { sourceKind: 'image', filename: 'still.png' }, result: { imagePrompt: 'Full moonlit mountain prompt' } });
  const onOpenSource = vi.fn();
  render(<MemoryRouter initialEntries={['/media/prompt']}><Routes>
    <Route path="/media/prompt/:examinationId?" element={<PromptFromMedia alwaysOpen showHistory onOpenSource={onOpenSource} />} />
  </Routes></MemoryRouter>);
  const table = await screen.findByRole('table', { name: 'Saved media prompt analyses' });
  expect(screen.getByRole('button', { name: 'Create prompt' }).compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByText('Moonlit mountains')).toBeTruthy();
  expect(screen.getByText('Clouds drift')).toBeTruthy();
  expect(screen.getByText('Not generated')).toBeTruthy();
  const thumbs = screen.getAllByRole('img', { name: 'Examination source' });
  expect(thumbs[0]).toHaveAttribute('src', '/data/image-thumbnails/still.webp');
  expect(thumbs[1]).toHaveAttribute('src', '/data/video-thumbnails/my%20clip.jpg');
  fireEvent.click(screen.getByRole('button', { name: 'Open source media still.png' }));
  expect(onOpenSource).toHaveBeenCalledExactlyOnceWith({ sourceKind: 'image', filename: 'still.png' });
  expect(api.getMediaPromptExamination).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: /Open examination still.png/ }));
  expect(await screen.findByDisplayValue('Full moonlit mountain prompt')).toBeTruthy();
  expect(api.promptFromMedia).not.toHaveBeenCalled();
});

it('clears the saved examination when returning to the analyzer index', async () => {
  api.getMediaPromptExamination.mockResolvedValueOnce({
    id: 'saved', source: { sourceKind: 'image', filename: 'still.png' },
    result: { imagePrompt: 'Previous examination' },
  });
  render(<MemoryRouter initialEntries={['/media/prompt/saved']}>
    <Link to="/media/prompt">New examination</Link>
    <Routes><Route path="/media/prompt/:examinationId?" element={<PromptFromMedia alwaysOpen />} /></Routes>
  </MemoryRouter>);
  await screen.findByDisplayValue('Previous examination');
  fireEvent.click(screen.getByRole('link', { name: 'New examination' }));
  await waitFor(() => expect(screen.queryByDisplayValue('Previous examination')).toBeNull());
  expect(screen.queryByRole('button', { name: 'Clear selected media' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Create prompt' })).toBeDisabled();
});

it('keeps a gallery selection made while a saved examination is loading', async () => {
  const saved = Promise.withResolvers();
  api.getMediaPromptExamination.mockReturnValueOnce(saved.promise);
  const onResult = vi.fn();
  api.promptFromMedia.mockResolvedValueOnce({ imagePrompt: 'Replacement analysis' });
  render(<MemoryRouter initialEntries={['/media/prompt/saved']}>
    <Routes><Route path="/media/prompt/:examinationId" element={<PromptFromMedia alwaysOpen onResult={onResult} />} /></Routes>
  </MemoryRouter>);

  const [, options] = api.getMediaPromptExamination.mock.lastCall;
  fireEvent.click(screen.getByRole('button', { name: 'Pick image' }));
  fireEvent.click(screen.getByRole('button', { name: 'Choose replacement image' }));
  await act(() => saved.resolve({
    id: 'saved', source: { sourceKind: 'image', filename: 'saved.png' },
    result: { imagePrompt: 'Previous examination' },
  }));

  expect(options.signal.aborted).toBe(true);
  expect(screen.queryByText('saved.png')).not.toBeInTheDocument();
  expect(screen.getByText('replacement.png')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Create prompt' }));
  expect(await screen.findByRole('textbox', { name: 'Image prompt' })).toHaveValue('Replacement analysis');
  expect(onResult).toHaveBeenCalledExactlyOnceWith({ imagePrompt: 'Replacement analysis' });
});

it('replaces the examination URL when clearing selected media', async () => {
  api.getMediaPromptExamination.mockResolvedValueOnce({
    id: 'saved', source: { sourceKind: 'image', filename: 'still.png' },
    result: { imagePrompt: 'Previous examination' },
  });
  function Navigation() {
    const { pathname } = useLocation();
    const navigate = useNavigate();
    return <>
      <output aria-label="Current path">{pathname}</output>
      <button type="button" onClick={() => navigate(-1)}>Back</button>
    </>;
  }
  render(<MemoryRouter initialEntries={['/media/image', '/media/prompt/saved']}>
    <Navigation />
    <Routes>
      <Route path="/media/prompt/:examinationId?" element={<PromptFromMedia alwaysOpen />} />
      <Route path="/media/image" element={null} />
    </Routes>
  </MemoryRouter>);

  await screen.findByDisplayValue('Previous examination');
  fireEvent.click(screen.getByRole('button', { name: 'Clear selected media' }));
  expect(screen.getByLabelText('Current path')).toHaveTextContent(/^\/media\/prompt$/);
  fireEvent.click(screen.getByRole('button', { name: 'Back' }));
  expect(screen.getByLabelText('Current path')).toHaveTextContent('/media/image');
});

it('omits saved examinations when initialSource is passed by default', () => {
  renderPanel();
  expect(screen.queryByText('Saved examinations')).toBeNull();
  expect(api.listMediaPromptExaminations).not.toHaveBeenCalled();
});

it('omits saved examinations in PromptFromMediaModal', () => {
  render(
    <MemoryRouter>
      <PromptFromMediaModal item={INITIAL} open onClose={vi.fn()} />
    </MemoryRouter>,
  );
  expect(screen.getByText('Prompt from this')).toBeInTheDocument();
  expect(screen.queryByText('Saved examinations')).toBeNull();
  expect(api.listMediaPromptExaminations).not.toHaveBeenCalled();
});

it('threads preferLocal into useProviderModels and ignores saved non-local storage overrides', async () => {
  const { default: useProviderModels } = await import('../../hooks/useProviderModels');
  window.localStorage.setItem('portos_prompt_from_media_provider', 'openai');
  render(
    <MemoryRouter>
      <PromptFromMediaModal item={INITIAL} open preferLocal onClose={vi.fn()} />
    </MemoryRouter>,
  );
  const lastCall = vi.mocked(useProviderModels).mock.calls.at(-1)?.[0];
  expect(typeof lastCall?.preferInitialProvider).toBe('function');
  const setSelectedProviderId = vi.mocked(useProviderModels).mock.results.at(-1)?.value?.setSelectedProviderId;
  expect(setSelectedProviderId).not.toHaveBeenCalled();
  window.localStorage.removeItem('portos_prompt_from_media_provider');
});
