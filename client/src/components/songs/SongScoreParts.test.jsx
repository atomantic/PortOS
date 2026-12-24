import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import SongScoreParts from './SongScoreParts.jsx';

const { deriveRoundParts, getSettings, getActiveProvider } = vi.hoisted(() => ({
  deriveRoundParts: vi.fn(),
  getSettings: vi.fn(),
  getActiveProvider: vi.fn(),
}));

vi.mock('../../services/apiRounds.js', async (importOriginal) => ({
  ...(await importOriginal()),
  deriveRoundParts,
}));
vi.mock('../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings,
}));
vi.mock('../../services/apiDefaultModel.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getActiveProvider,
}));
vi.mock('./ScoreSheet.jsx', () => ({ default: () => <div data-testid="score-sheet" /> }));
vi.mock('../ui/Toast');

const BASE_SCORE = '| C4q D4q E4q F4q |';

describe('SongScoreParts', () => {
  beforeEach(() => {
  localStorage.clear();
    vi.clearAllMocks();
    localStorage.removeItem('portos.defaultModel.browserPick');
    getActiveProvider.mockResolvedValue({ id: 'llm', name: 'Example LLM' });
    deriveRoundParts.mockResolvedValue({
      scoreParts: [{ role: 'bass', label: 'Bass', score: 'C3:h G2:h' }],
    });
  });

  it('shows the default-model chip, sends fixed selection when pinned, and omits provider in Auto mode', async () => {
    localStorage.setItem('portos.defaultModel.browserPick', JSON.stringify({ providerId: 'llm', providerName: 'Example LLM', model: 'model-a', effort: 'high' }));
    const onChange = vi.fn();
    const { unmount } = render(
      <SongScoreParts songId="song-1" baseScore={BASE_SCORE} scoreParts={[]} onChange={onChange} />,
    );

    expect(await screen.findByRole('button', { name: /Default model: Example LLM · model-a · high/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Derive with AI/i }));
    await waitFor(() => expect(deriveRoundParts).toHaveBeenCalledWith(
      'song-1',
      { providerId: 'llm', model: 'model-a', effort: 'high' },
      { silent: true },
    ));
    unmount();

    deriveRoundParts.mockClear();
    localStorage.removeItem('portos.defaultModel.browserPick');
    render(<SongScoreParts songId="song-1" baseScore={BASE_SCORE} scoreParts={[]} onChange={onChange} />);
    expect(await screen.findByRole('button', { name: /Default model: .*\(system default\)/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Derive with AI/i }));
    await waitFor(() => expect(deriveRoundParts).toHaveBeenCalledWith(
      'song-1',
      {},
      { silent: true },
    ));
  });

  it('shows the sent prompt and its additions after deriving', async () => {
    deriveRoundParts.mockResolvedValue({
      scoreParts: [{ role: 'bass', label: 'Bass', score: 'C3:h G2:h' }],
      sentPrompt: 'Arrange the stack.\n\n# Base melody\n| C4q |',
      promptAdditions: [{ id: 'arranger-instructions', label: 'Arranger instructions', text: 'Arrange the stack.' }],
    });
    render(<SongScoreParts songId="song-1" baseScore={BASE_SCORE} scoreParts={[]} onChange={vi.fn()} />);
    expect(screen.queryByText('Added to the prompt')).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: /Derive with AI/i }));
    expect(await screen.findByRole('button', { name: '+ Arranger instructions' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show full prompt' }));
    expect(screen.getByText(/# Base melody/)).toBeInTheDocument();
  });
});
