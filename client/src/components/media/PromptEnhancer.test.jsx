import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import PromptEnhancer from './PromptEnhancer';
import { refineMediaPrompt } from '../../services/apiMediaJobs.js';
import { getActiveProvider } from '../../services/apiDefaultModel.js';
import toast from '../ui/Toast';

vi.mock('../../services/apiDefaultModel.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveProvider: vi.fn().mockResolvedValue({ id: 'openai', name: 'OpenAI' }),
}));

vi.mock('../../services/apiMediaJobs.js', () => ({
  refineMediaPrompt: vi.fn(),
}));

vi.mock('../ui/Toast');

describe('PromptEnhancer', () => {
  beforeEach(() => {
  localStorage.clear();
    vi.clearAllMocks();
    getActiveProvider.mockResolvedValue({ id: 'openai', name: 'OpenAI' });
  });

  it('sends no provider in Auto mode and updates prompt', async () => {
    const setPrompt = vi.fn();
    const setNegativePrompt = vi.fn();
    vi.mocked(refineMediaPrompt).mockResolvedValue({
      prompt: 'an enhanced detailed prompt',
      negativePrompt: 'low resolution',
      rationale: 'Enhanced details.',
    });

    render(
      <PromptEnhancer
        kind="image"
        prompt="a simple cat"
        setPrompt={setPrompt}
        negativePrompt=""
        setNegativePrompt={setNegativePrompt}
      />
    );

    const enhanceBtn = screen.getByRole('button', { name: /^enhance$/i });
    expect(enhanceBtn).toBeInTheDocument();

    fireEvent.click(enhanceBtn);

    await waitFor(() => {
      expect(refineMediaPrompt).toHaveBeenCalledWith({
        kind: 'image',
        prompt: 'a simple cat',
        negativePrompt: '',
        renderConfig: {},
      });
    });
    expect(refineMediaPrompt.mock.calls[0][0]).not.toHaveProperty('providerId');

    expect(setPrompt).toHaveBeenCalledWith('an enhanced detailed prompt');
    expect(setNegativePrompt).toHaveBeenCalledWith('low resolution');
  });

  it('shows the default model chip and sends the fixed selection', async () => {
    localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({ providerId: 'openai', providerName: 'OpenAI', model: 'gpt-4o', effort: 'high' }));
    vi.mocked(refineMediaPrompt).mockResolvedValue({ prompt: 'enhanced' });

    render(<PromptEnhancer kind="video" prompt="a cinematic scene" setPrompt={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /toggle ai prompt enhancement options/i }));
    expect(await screen.findByRole('button', { name: /Default model: OpenAI · gpt-4o · high/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /enhance prompt/i }));
    await waitFor(() => {
      expect(refineMediaPrompt).toHaveBeenCalledWith(expect.objectContaining({
        providerId: 'openai',
        model: 'gpt-4o',
        effort: 'high',
      }));
    });
  });

  // Uniquely catches the AI's instructions and policy clause staying hidden
  // after an Enhance (#11317).
  it('lists what the last Enhance sent the AI as chips with the full prompt', async () => {
    vi.mocked(refineMediaPrompt).mockResolvedValue({
      prompt: 'an enhanced detailed prompt',
      sentPrompt: '## Creative latitude (operator policy)\n\nEnhance: a simple cat',
      promptAdditions: [
        { id: 'creative-latitude', label: 'Creative latitude (operator policy)', text: 'policy text' },
        { id: 'refine-instructions', label: 'Enhance instructions', text: 'Enhance: [your prompt]' },
      ],
    });
    render(<PromptEnhancer kind="image" prompt="a simple cat" setPrompt={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /^enhance$/i }));
    const chip = await screen.findByRole('button', { name: '+ Enhance instructions' });
    expect(screen.getByRole('button', { name: '+ Creative latitude (operator policy)' })).toBeInTheDocument();
    fireEvent.click(chip);
    expect(screen.getByText('Enhance: [your prompt]')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show full prompt' }));
    expect(screen.getByText(/Enhance: a simple cat/)).toBeInTheDocument();
  });

  it('stays quiet about fields it neither applies nor shows', async () => {
    vi.mocked(refineMediaPrompt).mockResolvedValue({
      prompt: 'an enhanced detailed prompt', negativePrompt: 'blur', rationale: 'long', truncatedFields: ['negativePrompt', 'rationale', 'changes'],
    });
    render(<PromptEnhancer kind="video" prompt="a simple cat" setPrompt={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /^enhance$/i }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Prompt enhanced!'));
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it('names the negative prompt when it applies one that was shortened', async () => {
    vi.mocked(refineMediaPrompt).mockResolvedValue({
      prompt: 'an enhanced detailed prompt', negativePrompt: 'blur', truncatedFields: ['negativePrompt', 'changes'],
    });
    render(<PromptEnhancer kind="image" prompt="a simple cat" setPrompt={vi.fn()} setNegativePrompt={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /^enhance$/i }));
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith('Prompt enhanced, then shortened: negative prompt'));
  });

  // reactor.inc rejects a prompt over its cap outright, so the enhancer has to
  // be told the budget rather than handing back a richer, unrenderable prompt.
  it('forwards the render backend prompt cap and reports a trimmed result', async () => {
    const setPrompt = vi.fn();
    vi.mocked(refineMediaPrompt).mockResolvedValue({
      prompt: 'an enhanced detailed prompt',
      negativePrompt: '',
      truncated: true,
    });

    render(
      <PromptEnhancer
        kind="video"
        prompt="a simple cat"
        setPrompt={setPrompt}
        maxPromptLength={785}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: /^enhance$/i }));

    await waitFor(() => {
      expect(refineMediaPrompt).toHaveBeenCalledWith(expect.objectContaining({ maxPromptLength: 785 }));
    });
    expect(setPrompt).toHaveBeenCalledWith('an enhanced detailed prompt');
    expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('785'));
    expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining('shortened: prompt'));
    expect(toast.success).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /toggle ai prompt enhancement options/i }));
    expect(screen.getByText(/kept within 785 characters/i)).toBeInTheDocument();
  });

  it('toggles settings panel to reveal default model chip', async () => {
    render(
      <PromptEnhancer
        kind="video"
        prompt="a cinematic scene"
        setPrompt={vi.fn()}
      />
    );

    const toggleBtn = screen.getByRole('button', { name: /toggle ai prompt enhancement options/i });
    expect(toggleBtn).toBeInTheDocument();

    fireEvent.click(toggleBtn);

    expect(screen.getByText('AI Prompt Enhancer Settings')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /Default model: .*\(system default\)/ })).toBeInTheDocument();
  });
});
