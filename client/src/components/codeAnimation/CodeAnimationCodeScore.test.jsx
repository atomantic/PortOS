import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import CodeAnimationCodeScore from './CodeAnimationCodeScore.jsx';

const { getSettings, getActiveProvider } = vi.hoisted(() => ({
  getSettings: vi.fn(),
  getActiveProvider: vi.fn(),
}));

vi.mock('../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings,
}));
vi.mock('../../services/apiDefaultModel.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveProvider,
}));
vi.mock('../music/CodePanel', () => ({
  default: ({ providerId, model, effort, providerPicker }) => (
    <div data-testid="code-panel" data-provider={providerId} data-model={model} data-effort={effort}>
      {providerPicker}
    </div>
  ),
}));

const JOB = { id: 'ca-1', title: 'Demo Film', input: { concept: 'Shapes in motion' } };

describe('CodeAnimationCodeScore', () => {
  beforeEach(() => {
  localStorage.clear();
    vi.clearAllMocks();
    localStorage.removeItem('portos.defaultModel.browserPick');
    getActiveProvider.mockResolvedValue({ id: 'llm', name: 'Example LLM' });
  });

  it('shows the default-model chip, forwards fixed selection when pinned, and forwards empty selection in Auto mode', async () => {
    localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({ providerId: 'llm', providerName: 'Example LLM', model: 'model-a', effort: 'high' }));
    const { unmount } = render(
      <CodeAnimationCodeScore job={JOB} trackId="track-1" description="Synth pulse" filmSec={10} onSaved={vi.fn()} />,
    );

    expect(await screen.findByRole('button', { name: /Default model: Example LLM · model-a · high/ })).toBeInTheDocument();
    const panel = screen.getByTestId('code-panel');
    expect(panel).toHaveAttribute('data-provider', 'llm');
    expect(panel).toHaveAttribute('data-model', 'model-a');
    expect(panel).toHaveAttribute('data-effort', 'high');
    unmount();

    localStorage.removeItem('portos.defaultModel.browserPick');
    render(
      <CodeAnimationCodeScore job={JOB} trackId="track-1" description="Synth pulse" filmSec={10} onSaved={vi.fn()} />,
    );
    expect(await screen.findByRole('button', { name: /Default model: .*\(system default\)/ })).toBeInTheDocument();
    const autoPanel = screen.getByTestId('code-panel');
    expect(autoPanel).toHaveAttribute('data-provider', '');
    expect(autoPanel).toHaveAttribute('data-model', '');
    expect(autoPanel).toHaveAttribute('data-effort', '');
  });
});
