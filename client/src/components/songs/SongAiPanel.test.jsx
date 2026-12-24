import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import SongAiPanel from './SongAiPanel.jsx';

const { generateRoundFor } = vi.hoisted(() => ({ generateRoundFor: vi.fn() }));

vi.mock('../../services/apiRounds.js', async (importOriginal) => ({
  ...(await importOriginal()),
  generateRoundFor,
}));
vi.mock('../ui/Toast');

describe('SongAiPanel sent prompt', () => {
  beforeEach(() => vi.clearAllMocks());

  it('shows the sent prompt and its additions after generating', async () => {
    generateRoundFor.mockResolvedValue({
      song: { title: 'T' },
      sentPrompt: 'Arranger text.\n\nBrief: a lament',
      promptAdditions: [{ id: 'arranger-instructions', label: 'Arranger instructions', text: 'Arranger text.' }],
    });
    const onApply = vi.fn();
    const draft = { title: 'Old' };
    render(<SongAiPanel songId="song-1" draft={draft} onApplyGenerated={onApply} />);
    fireEvent.change(screen.getByLabelText(/Brief/), { target: { value: 'a lament' } });
    fireEvent.click(screen.getByRole('button', { name: /Generate draft/ }));
    expect(await screen.findByRole('button', { name: '+ Arranger instructions' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show full prompt' }));
    expect(screen.getByText(/Brief: a lament/)).toBeInTheDocument();
    expect(onApply).toHaveBeenCalledWith({ title: 'T' }, draft);
  });

  it('renders no panel when the call fails', async () => {
    generateRoundFor.mockRejectedValue(new Error('provider down'));
    render(<SongAiPanel songId="song-1" onApplyGenerated={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Generate draft/ }));
    await waitFor(() => expect(generateRoundFor).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole('button', { name: /Generate draft/ })).not.toBeDisabled());
    expect(screen.queryByText('Added to the prompt')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show full prompt' })).not.toBeInTheDocument();
  });
});
