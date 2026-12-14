import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../../services/apiDefaultModel.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveProvider: vi.fn().mockResolvedValue({ id: 'codex', name: 'Codex' }),
}));

import { getActiveProvider } from '../../services/apiDefaultModel.js';
import GameFeedback from './GameFeedback.jsx';

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  localStorage.removeItem('portos.defaultModel.browserPick');
  getActiveProvider.mockResolvedValue({ id: 'codex', name: 'Codex' });
});

describe('GameFeedback', () => {
  it('submits the fixed default model and sends no provider in Auto', async () => {
    localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({ providerId: 'codex', providerName: 'Codex', model: 'gpt-5.6-terra', effort: 'high' }));
    const onSubmit = vi.fn(async () => true);
    const view = render(<GameFeedback history={[]} submitting={false} onSubmit={onSubmit} />);

    expect(await screen.findByRole('button', { name: /Default model: Codex · gpt-5\.6-terra · high/ })).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Review request'), 'Find missing gameplay assets.');
    await userEvent.click(screen.getByRole('button', { name: 'Request feedback' }));

    expect(onSubmit).toHaveBeenCalledWith({
      providerId: 'codex',
      model: 'gpt-5.6-terra',
      effort: 'high',
      prompt: 'Find missing gameplay assets.',
    });
    view.unmount();

    localStorage.removeItem('portos.defaultModel.browserPick');
    onSubmit.mockClear();
    render(<GameFeedback history={[]} submitting={false} onSubmit={onSubmit} />);
    expect(await screen.findByRole('button', { name: /Default model: .*\(system default\)/ })).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText('Review request'), 'Check balance.');
    await userEvent.click(screen.getByRole('button', { name: 'Request feedback' }));
    expect(onSubmit).toHaveBeenCalledWith({ prompt: 'Check balance.' });
  });

  it('renders persisted feedback history', async () => {
    render(
      <GameFeedback
        submitting={false}
        onSubmit={vi.fn()}
        history={[{
          id: 'feedback-1',
          prompt: 'Review the plan.',
          text: 'Add a victory cue.',
          providerId: 'codex',
          model: 'gpt-5.6-terra',
          effort: 'medium',
          createdAt: '2026-01-02T00:00:00.000Z',
        }]}
      />,
    );
    await act(async () => {});
    expect(screen.getByText('Add a victory cue.')).toBeInTheDocument();
    expect(screen.getByText('Review the plan.')).toBeInTheDocument();
  });

  it('shows the sent prompt for entries that recorded one and renders old entries without it', async () => {
    render(
      <GameFeedback
        submitting={false}
        onSubmit={vi.fn()}
        history={[
          { id: 'old', prompt: 'Old request.', text: 'Old answer.', providerId: 'codex', createdAt: '2026-01-01T00:00:00.000Z' },
          {
            id: 'new', prompt: 'New request.', text: 'New answer.', providerId: 'codex', createdAt: '2026-01-02T00:00:00.000Z',
            sentPrompt: 'Review instructions.\n\nUSER REQUEST:\nNew request.',
            promptAdditions: [{ id: 'review-instructions', label: 'Review instructions', text: 'Review instructions.' }],
          },
        ]}
      />,
    );
    await act(async () => {});
    expect(screen.getByText('Old answer.')).toBeInTheDocument();
    expect(screen.getAllByText('Added to the prompt')).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: '+ Review instructions' }));
    expect(screen.getByText('Review instructions.')).toBeInTheDocument();
  });
});
