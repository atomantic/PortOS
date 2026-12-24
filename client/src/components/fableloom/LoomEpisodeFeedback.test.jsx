import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../../services/apiFableLoom.js', () => ({
  feedbackLoomEpisode: vi.fn(),
}));
vi.mock('../../services/apiDefaultModel.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveProvider: vi.fn().mockResolvedValue({ id: 'codex', name: 'Codex' }),
}));
vi.mock('../../services/socket', () => ({
  default: { on: vi.fn(), off: vi.fn() },
}));

import { getActiveProvider } from '../../services/apiDefaultModel.js';
import { feedbackLoomEpisode } from '../../services/apiFableLoom.js';
import toast from '../ui/Toast';
import LoomEpisodeFeedback from './LoomEpisodeFeedback';

const loom = { id: 'loom-1', name: 'Example Loom' };
const episode = { id: 'ep-1', number: 1, title: 'Pilot' };

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  getActiveProvider.mockResolvedValue({ id: 'codex', name: 'Codex' });
  feedbackLoomEpisode.mockResolvedValue({ loom: { ...loom }, changedScenes: 1 });
});

describe('LoomEpisodeFeedback', () => {
  it('submits conversational feedback with the fixed default model and shows the chip', async () => {
    localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({ providerId: 'codex', providerName: 'Codex', model: 'gpt-5', effort: 'high' }));
    const user = userEvent.setup();
    const onLoomUpdate = vi.fn();
    const onFeedbackStarted = vi.fn();
    render(
      <LoomEpisodeFeedback
        open
        loom={loom}
        episode={episode}
        onLoomUpdate={onLoomUpdate}
        onFeedbackStarted={onFeedbackStarted}
      />,
    );

    expect(await screen.findByRole('button', { name: /Default model: Codex · gpt-5 · high/ })).toBeInTheDocument();
    await user.type(screen.getByLabelText('What should change?'), 'Make the opening urgent.');
    await user.click(screen.getByRole('button', { name: 'Apply AI feedback' }));

    await waitFor(() => expect(feedbackLoomEpisode).toHaveBeenCalledWith(
      'loom-1',
      'ep-1',
      expect.objectContaining({
        feedback: 'Make the opening urgent.', providerId: 'codex', model: 'gpt-5', effort: 'high',
        operationId: expect.any(String),
      }),
      { silent: true },
    ));
    expect(onFeedbackStarted).toHaveBeenCalledTimes(1);
    expect(onLoomUpdate).toHaveBeenCalledWith({ ...loom });
  });

  it('sends no provider in Auto mode', async () => {
    const user = userEvent.setup();
    render(<LoomEpisodeFeedback open loom={loom} episode={episode} onLoomUpdate={vi.fn()} />);
    expect(await screen.findByRole('button', { name: /Default model: .*\(system default\)/ })).toBeInTheDocument();
    await user.type(screen.getByLabelText('What should change?'), 'Tighten the ending.');
    await user.click(screen.getByRole('button', { name: 'Apply AI feedback' }));
    await waitFor(() => expect(feedbackLoomEpisode).toHaveBeenCalledTimes(1));
    expect(feedbackLoomEpisode.mock.calls[0][2]).not.toHaveProperty('providerId');
  });

  it('says how many edits were left out because the text had changed', async () => {
    feedbackLoomEpisode.mockResolvedValue({ loom, changedScenes: 0, appliedEdits: 0, skippedEdits: 2 });
    const success = vi.spyOn(toast, 'success');
    const user = userEvent.setup();
    render(<LoomEpisodeFeedback open loom={loom} episode={episode} onLoomUpdate={vi.fn()} />);
    await user.type(screen.getByLabelText('What should change?'), 'Tighten the ending.');
    await user.click(screen.getByRole('button', { name: 'Apply AI feedback' }));
    await waitFor(() => expect(success).toHaveBeenCalledWith(
      'No edits applied. 2 edits were left out because the text had changed',
    ));
  });

  it('keeps the AI action disabled until feedback text exists', async () => {
    render(
      <LoomEpisodeFeedback
        open
        loom={loom}
        episode={episode}
        onLoomUpdate={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Apply AI feedback' })).toBeDisabled());
    expect(feedbackLoomEpisode).not.toHaveBeenCalled();
  });
});
