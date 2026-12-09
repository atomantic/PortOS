import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IMAGE_GEN_MODE } from '../../lib/imageGenModes';

const {
  mockProviders, mockVisionModels, mockRender, mockCompose, mockExtractTaste, mockStart, mockGetJob, mockGetBoard, mockUpdateBoard, socketHandlers,
} = vi.hoisted(() => ({
  mockProviders: vi.fn(),
  mockVisionModels: vi.fn(),
  mockStart: vi.fn(),
  mockGetJob: vi.fn(),
  mockGetBoard: vi.fn(),
  socketHandlers: new Map(),
  mockRender: vi.fn(async () => 'job-9'),
  mockCompose: vi.fn(),
  mockExtractTaste: vi.fn(),
  mockUpdateBoard: vi.fn(),
}));

vi.mock('../../services/apiProviders.js', () => ({
  getProviders: (...args) => mockProviders(...args),
}));
vi.mock('../../services/apiMoodBoard.js', () => ({
  composeMoodBoardPrompt: (...args) => mockCompose(...args),
  extractMoodBoardTaste: (...args) => mockExtractTaste(...args),
  startMoodBoardAnalyze: (...args) => mockStart(...args),
  getMoodBoardAnalyze: (...args) => mockGetJob(...args),
  getMoodBoard: (...args) => mockGetBoard(...args),
  updateMoodBoard: (...args) => mockUpdateBoard(...args),
}));

vi.mock('../../services/socket', () => ({
  default: {
    on: (evt, fn) => socketHandlers.set(evt, fn),
    off: (evt) => socketHandlers.delete(evt),
  },
}));

vi.mock('../ui/Toast');

vi.mock('../ProviderModelSelector', () => ({ default: ({ selectedModel, onModelChange, availableModels }) => <select aria-label="Analysis model" value={selectedModel} onChange={event => onModelChange(event.target.value)}>{availableModels.map(model => <option key={model}>{model}</option>)}</select> }));
vi.mock('../pipeline/MediaJobThumb', () => ({ default: () => <div>rendering</div> }));

vi.mock('../../hooks/useVisionModelIds', () => ({ default: () => mockVisionModels() }));
vi.mock('../../hooks/useImageRenderSettings', () => ({
  default: () => ({
    imageCfg: { mode: IMAGE_GEN_MODE.GROK, modelId: 'flux', inheritedBackend: true, width: 1024, height: 1536 },
    backends: [{ id: IMAGE_GEN_MODE.GROK, label: 'Grok' }, { id: IMAGE_GEN_MODE.LOCAL, label: 'Local' }],
  }),
}));

vi.mock('../../hooks/useSingleImageRender', () => ({
  default: () => {
    return { jobId: null, render: mockRender, handleComplete: vi.fn() };
  },
}));

import MoodBoardStylePanel from './MoodBoardStylePanel';

const analyzedBoard = {
  id: 'mb-1',
  items: [{ id: 'a', type: 'image', mediaKey: 'image:a.png', analysis: { prompt: 'ink wash' } }],
  style: {
    prompt: 'dusty ink wash',
    negativePrompt: 'gloss',
    rationale: 'tactile',
    analyzedItemCount: 1,
    composedAt: '2026-08-14T00:00:00.000Z',
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  mockVisionModels.mockReturnValue({ idsByProvider: {}, defaultBackend: 'ollama', loaded: true });
  mockCompose.mockResolvedValue({
    ...analyzedBoard,
    style: { ...analyzedBoard.style, prompt: 'composed ink' },
  });
  mockExtractTaste.mockResolvedValue({
    ...analyzedBoard,
    taste: { feels: 'inked', demoHtml: '<div>demo</div>' },
  });
  mockGetJob.mockResolvedValue(null);
  mockGetBoard.mockResolvedValue(analyzedBoard);
  mockStart.mockResolvedValue({ boardId: 'mb-1', status: 'running', phase: 'preparing', total: 0, done: 0 });
  socketHandlers.clear();
  mockUpdateBoard.mockImplementation(async (_id, patch) => ({ ...analyzedBoard, ...patch }));
});


describe('mood board default execution selection', () => {
  it('uses the configured Codex TUI preset and non-first model, preserving an explicit model change', async () => {
    mockProviders.mockResolvedValue({ activeProvider: 'example-codex-tui', providers: [
      { id: 'example-claude', enabled: true, type: 'cli', command: 'claude', defaultModel: 'first-model', models: ['first-model'] },
      { id: 'example-codex-tui', enabled: true, type: 'tui', command: '/bin/codex', defaultModel: 'preferred-model', models: ['other-model'] },
    ] });
    render(<MoodBoardStylePanel board={analyzedBoard} onBoardChange={vi.fn()} />);
    await waitFor(() => expect(mockProviders).toHaveBeenCalled());
    await userEvent.click(screen.getByRole('button', { name: /Compose style prompt/i }));
    await waitFor(() => expect(mockCompose).toHaveBeenCalledWith('mb-1', { providerId: 'example-codex-tui', model: 'preferred-model' }, { silent: true }));
    await userEvent.click(screen.getByRole('button', { name: /Analysis AI:/i }));
    await userEvent.selectOptions(screen.getByLabelText('Analysis model'), 'other-model');
    await userEvent.click(screen.getByRole('button', { name: /Compose style prompt/i }));
    await waitFor(() => expect(mockCompose).toHaveBeenLastCalledWith('mb-1', { providerId: 'example-codex-tui', model: 'other-model' }, { silent: true }));
  });

  it('includes enabled Antigravity CLI preset for prompt creation and extract taste', async () => {
    mockProviders.mockResolvedValue({ activeProvider: 'antigravity-cli', providers: [
      { id: 'antigravity-cli', name: 'Antigravity CLI', enabled: true, type: 'cli', command: 'agy', defaultModel: 'gemini-4-neon-medium', models: ['gemini-4-neon-medium'] },
    ] });
    render(<MoodBoardStylePanel board={analyzedBoard} onBoardChange={vi.fn()} />);
    await waitFor(() => expect(mockProviders).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: /Analysis AI: Antigravity CLI/i })).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /Compose style prompt/i }));
    await waitFor(() => expect(mockCompose).toHaveBeenCalledWith('mb-1', { providerId: 'antigravity-cli', model: 'gemini-4-neon-medium' }, { silent: true }));
    await userEvent.click(screen.getByRole('button', { name: /Extract taste/i }));
    await waitFor(() => expect(mockExtractTaste).toHaveBeenCalledWith('mb-1', { providerId: 'antigravity-cli', model: 'gemini-4-neon-medium' }, { silent: true }));
  });

  it('defaults to the configured default local vision backend over a cloud activeProvider when analyzing images', async () => {
    const unanalyzedBoard = {
      id: 'mb-1',
      items: [{ id: 'a', type: 'image', mediaKey: 'image:a.png' }],
    };
    mockVisionModels.mockReturnValue({
      idsByProvider: {
        ollama: new Set(['gemma4:26b']),
        lmstudio: new Set(['qwen2.5-vl-7b']),
      },
      defaultBackend: 'lmstudio',
      loaded: true,
    });
    mockProviders.mockResolvedValue({
      activeProvider: 'antigravity-cli',
      providers: [
        { id: 'antigravity-cli', name: 'Antigravity CLI', enabled: true, type: 'cli', command: 'agy', defaultModel: 'gemini-4-neon-medium', models: ['gemini-4-neon-medium'] },
        { id: 'ollama', name: 'Ollama', enabled: true, type: 'api', endpoint: 'http://localhost:11434/v1', defaultModel: 'gemma4:26b', models: ['gemma4:26b'] },
        { id: 'lmstudio', name: 'LM Studio', enabled: true, type: 'api', endpoint: 'http://localhost:1234/v1', defaultModel: 'qwen2.5-vl-7b', models: ['qwen2.5-vl-7b'] },
      ],
    });
    render(<MoodBoardStylePanel board={unanalyzedBoard} onBoardChange={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole('button', { name: /Analysis AI: LM Studio · qwen2\.5-vl-7b/i })).toBeTruthy());
    await userEvent.click(screen.getByRole('button', { name: /Analyze 1 new/i }));
    await waitFor(() => expect(mockStart).toHaveBeenCalledWith('mb-1', { providerId: 'lmstudio', model: 'qwen2.5-vl-7b' }, { silent: true }));
  });

  it('uses an enabled local Splash vision model when the default local backend has no vision models', async () => {
    const unanalyzedBoard = {
      id: 'mb-1',
      items: [{ id: 'a', type: 'image', mediaKey: 'image:a.png' }],
    };
    mockVisionModels.mockReturnValue({
      idsByProvider: { ollama: new Set(), lmstudio: new Set() },
      defaultBackend: 'ollama',
      loaded: true,
    });
    mockProviders.mockResolvedValue({
      activeProvider: 'example-codex-tui',
      providers: [
        { id: 'example-codex-tui', name: 'Codex TUI', enabled: true, type: 'tui', command: '/bin/codex', defaultModel: 'gpt-5', models: ['gpt-5'] },
        { id: 'lmstudio', name: 'LM Studio', enabled: true, type: 'api', endpoint: 'http://localhost:1234/v1', defaultModel: 'gptoss-20b', models: ['gptoss-20b'] },
        { id: 'splash', name: 'Splash', enabled: true, type: 'api', endpoint: 'http://127.0.0.1:8001/v1', splashBacked: true, defaultModel: 'inkling2-mini', models: ['inkling2-mini'] },
      ],
    });
    render(<MoodBoardStylePanel board={unanalyzedBoard} onBoardChange={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole('button', { name: /Analysis AI: Splash · inkling2-mini/i })).toBeTruthy());
    await userEvent.click(screen.getByRole('button', { name: /Analyze 1 new/i }));
    await waitFor(() => expect(mockStart).toHaveBeenCalledWith('mb-1', { providerId: 'splash', model: 'inkling2-mini' }, { silent: true }));
  });

  it('skips a local provider whose live runtime disabled vision', async () => {
    const unanalyzedBoard = {
      id: 'mb-1',
      items: [{ id: 'a', type: 'image', mediaKey: 'image:a.png' }],
    };
    mockVisionModels.mockReturnValue({
      idsByProvider: { ollama: new Set(['gemma4:26b']), lmstudio: new Set(), splash: false },
      defaultBackend: 'ollama',
      loaded: true,
    });
    mockProviders.mockResolvedValue({
      activeProvider: 'splash',
      providers: [
        { id: 'splash', name: 'Splash', enabled: true, type: 'api', endpoint: 'http://127.0.0.1:8001/v1', splashBacked: true, defaultModel: 'inkling2-mini', models: ['inkling2-mini'] },
        { id: 'ollama', name: 'Ollama', enabled: true, type: 'api', endpoint: 'http://localhost:11434/v1', defaultModel: 'gemma4:26b', models: ['gemma4:26b'] },
      ],
    });
    render(<MoodBoardStylePanel board={unanalyzedBoard} onBoardChange={vi.fn()} />);
    await waitFor(() => expect(screen.getByRole('button', { name: /Analysis AI: Ollama · gemma4:26b/i })).toBeTruthy());
  });
});
