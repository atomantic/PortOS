import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({ previewFilmStills: vi.fn(), queueFilmStills: vi.fn() }));
vi.mock('../../services/apiFilm', () => api);
vi.mock('../imageGen/RecordRenderPinRow', () => ({ default: () => null }));
vi.mock('../../services/apiProductionRules', () => ({ getProductionRules: vi.fn(async () => ({ rules: [] })) }));
const { default: FilmStillRefine } = await import('./FilmStillRefine.jsx');

const shot = { sceneId: 'door' };
const take = { name: 'Still 1', filename: 'door.png', note: 'Remove the hand.' };
const revision = { id: 'wr-draft-1', contentHash: 'a'.repeat(64), finishing: { revision: 'r1' } };
const stillJobs = { add: vi.fn(), rendering: new Set() };
const draw = (props) => render(<FilmStillRefine workId="work-1" shot={shot} take={take} onClose={vi.fn()} render={{ revision, blocked: null, stillJobs }} {...props} />);

beforeEach(() => {
  vi.clearAllMocks();
  api.previewFilmStills.mockImplementation(async (_id, input) => ({
    mode: 'codex', model: null, estimateUsd: 0.04,
    shots: [{ prompt: input.refine.instruction, sentPrompt: `Sent: ${input.refine.instruction}`, promptAdditions: [] }],
  }));
  api.queueFilmStills.mockResolvedValue({ jobs: [{ jobId: 'job-1', shotId: 'door', addsTake: true }] });
});

describe('FilmStillRefine', () => {
  it('starts from the take note, previews the request and queues exactly what was previewed', async () => {
    draw();
    expect(screen.getByLabelText('What to change in the still frame')).toHaveValue('Remove the hand.');
    expect(await screen.findByText(/About \$0\.04/)).toBeInTheDocument();
    expect(api.queueFilmStills).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText('Include shot reference images'));
    await waitFor(() => expect(api.previewFilmStills.mock.lastCall[1].refine.includeReferences).toBe(false));
    const button = screen.getByRole('button', { name: 'Render edited still frame' });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() => expect(stillJobs.add).toHaveBeenCalledWith([{ jobId: 'job-1', shotId: 'door', addsTake: true }]));
    expect(api.queueFilmStills.mock.calls[0][1]).toEqual(api.previewFilmStills.mock.lastCall[1]);
    expect(api.queueFilmStills.mock.calls[0][1]).toMatchObject({
      shotIds: ['door'], expectedFinishingRevision: 'r1', refine: { source: 'door.png', instruction: 'Remove the hand.' },
    });
  });

  it('says why a renderer cannot edit and queues nothing', async () => {
    api.previewFilmStills.mockRejectedValue(new Error('This renderer takes no input image, so it cannot edit a still.'));
    draw();
    expect(await screen.findByRole('alert')).toHaveTextContent('takes no input image');
    expect(screen.getByRole('button', { name: 'Render edited still frame' })).toBeDisabled();
  });

  it('retries a failed preview immediately without losing edits and re-enables render on success', async () => {
    let resolveRetry;
    api.previewFilmStills
      .mockRejectedValueOnce(new Error('Temporary preview outage'))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveRetry = resolve; }));
    draw();
    const instruction = screen.getByLabelText('What to change in the still frame');
    fireEvent.change(instruction, { target: { value: 'Warm up the doorway light.' } });
    fireEvent.click(screen.getByLabelText('Include shot reference images'));

    expect(await screen.findByRole('alert')).toHaveTextContent('Temporary preview outage');
    expect(screen.getByRole('button', { name: 'Render edited still frame' })).toBeDisabled();
    const retryButton = screen.getByRole('button', { name: 'Retry preview' });
    fireEvent.click(retryButton);

    // Retry fires immediately without waiting for the 300 ms typing debounce and hides the button while pending.
    expect(api.previewFilmStills).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('button', { name: 'Retry preview' })).toBeNull();
    expect(screen.getByText('Preparing the request…')).toBeInTheDocument();
    expect(instruction).toHaveValue('Warm up the doorway light.');
    expect(screen.getByLabelText('Include shot reference images')).not.toBeChecked();

    resolveRetry({
      mode: 'codex', model: null, estimateUsd: 0.04,
      shots: [{ prompt: 'Warm up the doorway light.', sentPrompt: 'Sent: Warm up the doorway light.', promptAdditions: [] }],
    });
    expect(await screen.findByText(/About \$0\.04/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Render edited still frame' })).toBeEnabled();
  });
});
