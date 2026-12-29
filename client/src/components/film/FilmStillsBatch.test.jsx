import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import FilmStillsBatch from './FilmStillsBatch.jsx';
import { previewFilmStills, queueFilmStills } from '../../services/apiFilm';

vi.mock('../../services/apiFilm', () => ({
  previewFilmStills: vi.fn(),
  queueFilmStills: vi.fn(),
  cancelQueuedFilmStills: vi.fn(),
  retryFailedFilmStills: vi.fn(),
}));
vi.mock('../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('../../services/apiProductionRules', () => ({ getProductionRules: vi.fn(async () => ({ rules: [] })) }));

const shot = (sceneId, takes = []) => ({
  sceneId, shotId: sceneId, startSec: 0, endSec: 3, heading: sceneId, direction: '', takes,
});
const picture = { src: '/data/images/a.png', filename: 'a.png', review: 'approved' };
const scenes = [shot('A'), shot('B', [picture]), shot('C')];
const stableIds = new Set(['A', 'B', 'C']);

function renderBatch(extra = {}) {
  const onOpenShot = vi.fn();
  const onQueued = vi.fn();
  const result = render(
    <FilmStillsBatch workId="wr-1" revision={{ id: 'wr-draft-1', contentHash: 'a'.repeat(64) }} scenes={scenes}
      stableIds={stableIds} onQueued={onQueued} onOpenShot={onOpenShot} {...extra} />,
  );
  return { ...result, onOpenShot, onQueued };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('FilmStillsBatch toggle-close state reset', () => {
  it('resets picked shots, house rules, and refusal when collapsing Selected shots via its trigger button', async () => {
    const chip = { id: 'house-rules', label: 'House rules', text: 'No text on screen.' };
    previewFilmStills.mockImplementation(async (_id, input) => ({
      count: 1, estimateUsd: 0.04, mode: 'fal', model: 'flux', skipped: [],
      shots: [{ shotId: 'A', heading: 'A', direction: '', prompt: 'p', sentPrompt: 'p', promptAdditions: input.houseRules === false ? [] : [chip] }],
    }));
    queueFilmStills.mockRejectedValueOnce(new Error('The media queue is full'));

    renderBatch();
    const selectedTrigger = screen.getByRole('button', { name: 'Selected shots…' });
    fireEvent.click(selectedTrigger);
    fireEvent.click(screen.getByRole('checkbox', { name: /^A\b/ }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'House rules' }));
    await waitFor(() => expect(previewFilmStills).toHaveBeenLastCalledWith('wr-1', expect.objectContaining({ houseRules: false }), { silent: true }));

    fireEvent.click(await screen.findByRole('button', { name: 'Render 1 still' }));
    expect(await screen.findByText('The media queue is full')).toBeInTheDocument();

    // Collapsing via the active trigger button must call close() and clear picked, rulesOn, and refusal.
    fireEvent.click(selectedTrigger);
    expect(screen.queryByRole('region', { name: 'Render stills' })).toBeNull();

    fireEvent.click(selectedTrigger);
    expect(screen.getByRole('checkbox', { name: /^A\b/ })).not.toBeChecked();
    expect(screen.queryByText('The media queue is full')).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: /^A\b/ }));
    await waitFor(() => expect(previewFilmStills).toHaveBeenLastCalledWith('wr-1', expect.not.objectContaining({ houseRules: false }), { silent: true }));
    expect(await screen.findByRole('checkbox', { name: 'House rules' })).toBeChecked();
  });

  it('resets house rules and refusal when collapsing Stills for shots without a picture via its trigger button', async () => {
    const chip = { id: 'house-rules', label: 'House rules', text: 'No text on screen.' };
    previewFilmStills.mockImplementation(async (_id, input) => ({
      count: 2, estimateUsd: 0.08, mode: 'fal', model: 'flux', skipped: [],
      shots: [{ shotId: 'A', heading: 'A', direction: '', prompt: 'p', sentPrompt: 'p', promptAdditions: input.houseRules === false ? [] : [chip] }],
    }));
    queueFilmStills.mockRejectedValueOnce(new Error('Renderer unavailable'));

    renderBatch();
    const missingTrigger = screen.getByRole('button', { name: /Stills for shots without a picture/ });
    fireEvent.click(missingTrigger);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'House rules' }));
    await waitFor(() => expect(previewFilmStills).toHaveBeenLastCalledWith('wr-1', expect.objectContaining({ houseRules: false }), { silent: true }));

    fireEvent.click(await screen.findByRole('button', { name: 'Render 2 stills' }));
    expect(await screen.findByText('Renderer unavailable')).toBeInTheDocument();

    fireEvent.click(missingTrigger);
    expect(screen.queryByRole('region', { name: 'Render stills' })).toBeNull();

    fireEvent.click(missingTrigger);
    expect(screen.queryByText('Renderer unavailable')).toBeNull();
    expect(await screen.findByRole('checkbox', { name: 'House rules' })).toBeChecked();
  });
});

describe('FilmStillsBatch skipped shots and provisional notice', () => {
  it('renders collapsible skipped shots with working Open shot navigation', async () => {
    previewFilmStills.mockResolvedValueOnce({
      count: 1, estimateUsd: 0.04, mode: 'fal', model: 'flux',
      skipped: [{ shotId: 'B', reason: 'already has a picture' }],
      shots: [{ shotId: 'A', heading: 'A', direction: '', prompt: 'p', sentPrompt: 'p', promptAdditions: [] }],
    });
    const { onOpenShot } = renderBatch();
    fireEvent.click(screen.getByRole('button', { name: /Stills for shots without a picture/ }));
    fireEvent.click(await screen.findByText(/1 shot skipped/));
    fireEvent.click(within(screen.getByLabelText('Skipped shots')).getByRole('button', { name: 'Open shot' }));
    expect(onOpenShot).toHaveBeenCalledWith(scenes[1]);
  });

  it('shows the provisional-shot notice when unnoted shots exist', async () => {
    previewFilmStills.mockResolvedValueOnce({ count: 1, estimateUsd: 0.04, mode: 'fal', model: 'flux', skipped: [], shots: [] });
    renderBatch({ stableIds: new Set(['A', 'B']) });
    fireEvent.click(screen.getByRole('button', { name: /Stills for shots without a picture/ }));
    expect(await screen.findByText(/Render 1 still on/)).toBeInTheDocument();
    expect(screen.getByText('Provisional shots need their own SHOT note before a still can be filed under them.')).toBeInTheDocument();
  });
});

describe('FilmStillsBatch partial-admission recovery and house-rules sync', () => {
  it('forwards partially admitted jobs on queue failure and keeps the refusal visible across rendering updates', async () => {
    const quote = (ids) => ({
      count: ids.length, estimateUsd: ids.length * 0.04, mode: 'fal', model: 'flux', skipped: [],
      shots: ids.map((shotId) => ({ shotId, heading: shotId, direction: '', prompt: 'p', sentPrompt: 'p', promptAdditions: [] })),
    });
    previewFilmStills.mockResolvedValueOnce(quote(['A'])).mockResolvedValue(quote(['A', 'C']));
    const error = Object.assign(new Error('The media queue is full'), { context: { jobs: [{ jobId: 'j1', shotId: 'A' }] } });
    queueFilmStills.mockRejectedValueOnce(error);

    const onQueued = vi.fn();
    const batch = (rendering) => (
      <FilmStillsBatch workId="wr-1" revision={{ id: 'wr-draft-1', contentHash: 'a'.repeat(64) }} scenes={scenes}
        stableIds={stableIds} onQueued={onQueued} onOpenShot={vi.fn()} rendering={new Set(rendering)} />
    );
    const { rerender } = render(batch(['C']));
    fireEvent.click(screen.getByRole('button', { name: /Stills for shots without a picture/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Render 1 still' }));

    await waitFor(() => expect(onQueued).toHaveBeenCalledWith([{ jobId: 'j1', shotId: 'A' }]));
    expect(await screen.findByText('The media queue is full')).toBeInTheDocument();

    rerender(batch([]));
    expect(await screen.findByText(/^Render 2 stills on .* About \$0\.08\.$/)).toBeInTheDocument();
    expect(screen.getByText('The media queue is full')).toBeInTheDocument();
  });

  it('leaves house rules out of both preview and queued stills when toggled off', async () => {
    const chip = { id: 'house-rules', label: 'House rules', text: 'No text on screen.' };
    previewFilmStills.mockImplementation(async (_id, input) => ({
      count: 1, estimateUsd: 0.04, mode: 'fal', model: 'flux', skipped: [],
      shots: [{ shotId: 'A', heading: 'A', direction: '', prompt: 'p', sentPrompt: 'p', promptAdditions: input.houseRules === false ? [] : [chip] }],
    }));
    queueFilmStills.mockResolvedValueOnce({ jobs: [{ jobId: 'j1', shotId: 'A' }] });

    renderBatch();
    fireEvent.click(screen.getByRole('button', { name: /Stills for shots without a picture/ }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'House rules' }));
    await waitFor(() => expect(previewFilmStills).toHaveBeenLastCalledWith('wr-1', expect.objectContaining({ houseRules: false }), { silent: true }));

    fireEvent.click(await screen.findByRole('button', { name: 'Render 1 still' }));
    await waitFor(() => expect(queueFilmStills).toHaveBeenCalledWith('wr-1', expect.objectContaining({ houseRules: false }), { silent: true }));
  });
});
