import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const api = vi.hoisted(() => ({ checkFilmStill: vi.fn() }));
vi.mock('../../services/apiFilm', () => api);
vi.mock('../shotStudio/ReviewerPicker.jsx', () => ({
  default: ({ onChange }) => <button type="button" onClick={() => onChange({ providerId: 'example-api', model: null })}>Pick reviewer</button>,
}));
const { default: FilmStillCheck } = await import('./FilmStillCheck.jsx');

const draw = () => render(<FilmStillCheck workId="work-1" shot={{ sceneId: 'door' }} take={{ name: 'Still 1', filename: 'door.png' }}
  onClose={vi.fn()} render={{ revision: { id: 'wr-draft-1', contentHash: 'a'.repeat(64), finishing: { revision: 'r1' } }, blocked: null }} />);

beforeEach(() => { vi.clearAllMocks(); localStorage.clear(); });

describe('FilmStillCheck', () => {
  it('checks only when asked, with the chosen reviewer, and names the model and what it found', async () => {
    api.checkFilmStill.mockResolvedValue({
      verdict: 'fail', providerId: 'example-api', model: 'vision-a', prompt: 'Exact check prompt', references: [{ name: 'Mara' }], skippedReferences: [],
      checks: [{ id: 'reference-1', status: 'fail', note: 'The coat is blue.' }],
    });
    draw();
    expect(api.checkFilmStill).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Pick reviewer' }));
    fireEvent.click(screen.getByRole('button', { name: 'Run check' }));
    expect(await screen.findByText('The coat is blue.')).toBeInTheDocument();
    expect(screen.getByText(/Checked by example-api · vision-a, with Mara/)).toBeInTheDocument();
    expect(screen.getByText('Exact check prompt')).toBeInTheDocument();
    expect(api.checkFilmStill).toHaveBeenCalledWith('work-1', expect.objectContaining({
      shotId: 'door', source: 'door.png', expectedFinishingRevision: 'r1', reviewer: { providerId: 'example-api', model: null },
    }), { silent: true });
  });
});
