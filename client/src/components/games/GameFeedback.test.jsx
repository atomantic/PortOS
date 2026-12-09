import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings: vi.fn().mockResolvedValue({}),
}));
vi.mock('../../services/apiProviders.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveProvider: vi.fn().mockResolvedValue({ id: 'codex', name: 'Codex' }),
}));

import { getSettings } from '../../services/apiAppShell.js';
import { getActiveProvider } from '../../services/apiProviders.js';
import GameFeedback from './GameFeedback.jsx';

beforeEach(() => {
  vi.clearAllMocks();
  getSettings.mockResolvedValue({});
  getActiveProvider.mockResolvedValue({ id: 'codex', name: 'Codex' });
});

describe('GameFeedback', () => {
  it('submits the fixed default model and sends no provider in Auto', async () => {
    getSettings.mockResolvedValue({
      defaultModel: { mode: 'fixed', providerId: 'codex', model: 'gpt-5.6-terra', effort: 'high' },
    });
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

    getSettings.mockResolvedValue({});
    onSubmit.mockClear();
    render(<GameFeedback history={[]} submitting={false} onSubmit={onSubmit} />);
    expect(await screen.findByRole('button', { name: /Default model: Auto/ })).toBeInTheDocument();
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
});
