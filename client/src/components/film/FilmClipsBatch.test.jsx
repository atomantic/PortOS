import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import FilmClipsBatch from './FilmClipsBatch.jsx';
import toast from '../ui/Toast';
import { previewFilmClips, queueFilmClips } from '../../services/apiFilm';

vi.mock('../../services/apiFilm', () => ({
  previewFilmClips: vi.fn(),
  queueFilmClips: vi.fn(),
  cancelQueuedFilmClips: vi.fn(),
  retryFailedFilmClips: vi.fn(),
}));
vi.mock('../ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('../../services/apiProductionRules', () => ({ getProductionRules: vi.fn(async () => ({ rules: [] })) }));
vi.mock('../../services/apiImageVideo', () => ({ getVideoGenModelContext: vi.fn(async () => ({ usableBackends: ['local', 'grok', 'gemini'], models: [{ id: 'local-1', supportedModes: ['image'] }] })) }));

// A still is the shot's default take; `review` decides whether `onlyApproved` counts it.
const shot = (sceneId, still) => ({
  sceneId, shotId: sceneId, startSec: 0, endSec: 3, heading: sceneId, direction: '', takes: still ? [still] : [],
});
const approved = { src: '/data/images/a.png', filename: 'a.png', review: 'approved' };
const unapproved = { src: '/data/images/b.png', filename: 'b.png', review: null };
const scenes = [shot('A', approved), shot('B', unapproved), shot('C', unapproved)];
const stableIds = new Set(['A', 'B', 'C']);

async function selectGrok() {
  await screen.findByRole('option', { name: 'Grok' });
  await act(async () => { fireEvent.change(screen.getByLabelText('Renderer'), { target: { value: 'grok' } }); });
}

function renderBatch(extra = {}) {
  const onOpenShot = vi.fn();
  render(<FilmClipsBatch workId="wr-1" revision={{ id: 'wr-draft-1', contentHash: 'a'.repeat(64) }} scenes={scenes}
    stableIds={stableIds} onQueued={vi.fn()} onOpenShot={onOpenShot} {...extra} />);
  return { onOpenShot };
}

describe('FilmClipsBatch waiting count', () => {
  it('counts only approved stills while only approved is on, and every still once it is off', async () => {
    renderBatch();
    const button = screen.getByRole('button', { name: /Clips for shots with a still/ });
    expect(button).toHaveTextContent('Clips for shots with a still (1)');
    fireEvent.click(button);
    await screen.findByRole('option', { name: 'Grok' });
    fireEvent.click(screen.getByLabelText('Only shots whose still is approved'));
    expect(screen.getByRole('button', { name: /Clips for shots with a still/ })).toHaveTextContent('(3)');
  });
});

it('says on Retry failed what the shown failures cost, without a shot that renders again (#26763)', () => {
  const failed = new Map([['A', 0.27], ['B', null], ['C', 5]].map(([shotId, retryCostUsd]) => [shotId, { jobId: shotId, shotId, status: 'failed', retryCostUsd }]));
  renderBatch({ failed, rendering: new Set(['C']) });
  expect(screen.getByRole('button', { name: /^Retry failed/ })).toHaveTextContent('Retry failed · about $0.27 + unknown');
});

describe('FilmClipsBatch ranges and Open shot', () => {
  it('offers only shots at or after the From shot as To shot choices', async () => {
    renderBatch();
    fireEvent.click(screen.getByRole('button', { name: /Clips for shots with a still/ }));
    await screen.findByRole('option', { name: 'Grok' });
    fireEvent.change(screen.getByLabelText('From shot'), { target: { value: 'B' } });
    const options = [...screen.getByLabelText('To shot').querySelectorAll('option')].map((option) => option.value);
    expect(options).toEqual(['', 'B', 'C']);
  });

  it('opens a skipped shot from its row', async () => {
    previewFilmClips.mockResolvedValueOnce({
      count: 1, estimateUsd: null, unpriced: 1, lane: 'grok', model: '', maxBatch: 40, collect: [],
      skipped: [{ shotId: 'B', reason: 'its still is not approved' }],
      shots: [{ shotId: 'A', heading: 'A', direction: '', prompt: 'p', sentPrompt: 'p', promptAdditions: [], clipSec: 3, costUsd: null }],
    });
    const { onOpenShot } = renderBatch();
    fireEvent.click(screen.getByRole('button', { name: /Clips for shots with a still/ }));
    await selectGrok();
    fireEvent.click(await screen.findByText(/shot skipped/));
    fireEvent.click(within(screen.getByLabelText('Skipped shots')).getByRole('button', { name: 'Open shot' }));
    expect(onOpenShot).toHaveBeenCalledWith(scenes[1]);
  });
});

// Uniquely catches a Film batch with no way to leave the house rules out, or one whose preview and queue disagree (#25770).
it('leaves the house rules out of one batch, in the preview and in what it queues', async () => {
  const chip = { id: 'house-rules', label: 'House rules', text: 'Nobody speaks.' };
  previewFilmClips.mockImplementation(async (_id, input) => ({
    count: 1, estimateUsd: 0, unpriced: 0, lane: 'grok', model: '', maxBatch: 40, collect: [], skipped: [],
    shots: [{ shotId: 'A', heading: 'A', direction: '', prompt: 'p', sentPrompt: 'p', promptAdditions: input.houseRules === false ? [] : [chip], clipSec: 3, costUsd: 0 }],
  }));
  queueFilmClips.mockResolvedValue({ collected: 0, jobs: [{ jobId: 'j', shotId: 'A' }] });
  renderBatch();
  fireEvent.click(screen.getByRole('button', { name: /Clips for shots with a still/ }));
  await selectGrok();
  fireEvent.click(await screen.findByRole('checkbox', { name: 'House rules' }));
  await waitFor(() => expect(previewFilmClips).toHaveBeenLastCalledWith('wr-1', expect.objectContaining({ houseRules: false }), { silent: true }));
  fireEvent.click(await screen.findByRole('button', { name: 'Queue 1 clip' }));
  await waitFor(() => expect(queueFilmClips).toHaveBeenCalledWith('wr-1', expect.objectContaining({ houseRules: false }), { silent: true }));
  previewFilmClips.mockReset();
});

describe('FilmClipsBatch Motion from still (#25114)', () => {
  it('marks a shot whose clip sends its motion text in the preview', async () => {
    previewFilmClips.mockResolvedValueOnce({
      count: 2, estimateUsd: null, unpriced: 2, lane: 'grok', model: '', maxBatch: 40, collect: [], skipped: [],
      shots: [
        { shotId: 'A', heading: 'A', direction: '', motion: true, prompt: 'A wheel turns.', sentPrompt: 'A wheel turns.', promptAdditions: [], clipSec: 3, costUsd: null },
        { shotId: 'C', heading: 'C', direction: '', motion: false, prompt: 'p', sentPrompt: 'p', promptAdditions: [], clipSec: 3, costUsd: null },
      ],
    });
    renderBatch();
    fireEvent.click(screen.getByRole('button', { name: /Clips for shots with a still/ }));
    await selectGrok();
    expect(await screen.findAllByText('Motion from still')).toHaveLength(1);
  });
});

// A clip that fails while the dialog is open is billed again by the batch, so the count and price must include it.
it('quotes the batch again when a render of the film ends, and keeps the reason of a refused batch', async () => {
  const quote = (ids) => ({ lane: 'fal', model: 'example', maxBatch: 40, unpriced: 0, skipped: [], collect: [], count: ids.length, estimateUsd: ids.length * 0.27,
    shots: ids.map((shotId) => ({ shotId, heading: shotId, direction: '', prompt: 'p', sentPrompt: 'p', promptAdditions: [], clipSec: 6, costUsd: 0.27 })) });
  previewFilmClips.mockReset().mockResolvedValueOnce(quote(['A'])).mockResolvedValue(quote(['A', 'B']));
  const batch = (rendering) => <FilmClipsBatch workId="wr-1" revision={{ id: 'wr-draft-1', contentHash: 'a'.repeat(64) }} scenes={scenes}
    stableIds={stableIds} onQueued={vi.fn()} onOpenShot={vi.fn()} rendering={new Set(rendering)} />;
  const { rerender } = render(batch(['B']));
  fireEvent.click(screen.getByRole('button', { name: /Clips for shots with a still/ }));
  await selectGrok();
  queueFilmClips.mockRejectedValueOnce(new Error('The media queue is full'));
  fireEvent.click(await screen.findByRole('button', { name: 'Queue 1 clip' }));
  await screen.findByText('The media queue is full');
  rerender(batch([]));
  expect(await screen.findByText(/^Queue 2 clips on .* About \$0\.54\./)).toBeInTheDocument();
  expect(screen.getByText('The media queue is full')).toBeInTheDocument();
  previewFilmClips.mockReset();
});

it('offers Cancel queued only for clips that still wait, and counts those', () => {
  const props = { workId: 'wr-1', revision: { id: 'wr-draft-1', contentHash: 'a'.repeat(64) }, scenes, stableIds, onQueued: vi.fn(), onOpenShot: vi.fn(), rendering: new Set(['A', 'B', 'C']) };
  const { rerender } = render(<FilmClipsBatch {...props} waiting={[]} />);
  expect(screen.queryByRole('button', { name: 'Cancel queued' })).toBeNull();
  rerender(<FilmClipsBatch {...props} waiting={[{ jobId: 'j2', shotId: 'B' }, { jobId: 'j3', shotId: 'C' }]} />);
  fireEvent.click(screen.getByRole('button', { name: 'Cancel queued' }));
  expect(screen.getByText('Cancel 2 queued clips?')).toBeInTheDocument();
});

describe('FilmClipsBatch paid clips that never arrived (#26730)', () => {
  const paid = { shotId: 'B', heading: 'B', direction: 'The keeper turns' };
  const open = async (preview) => {
    previewFilmClips.mockResolvedValueOnce({ lane: 'fal', model: 'example', maxBatch: 40, unpriced: 0, skipped: [], ...preview });
    renderBatch();
    fireEvent.click(screen.getByRole('button', { name: /Clips for shots with a still/ }));
    await selectGrok();
    return screen.findByText(/already paid for/);
  };

  it('prices the new clips only and says how many are fetched', async () => {
    const line = await open({ count: 1, estimateUsd: 0.27, collect: [paid],
      shots: [{ shotId: 'A', heading: 'A', direction: '', prompt: 'p', sentPrompt: 'p', promptAdditions: [], clipSec: 6, costUsd: 0.27 }] });
    expect(line).toHaveTextContent(/^Queue 1 clip on .* About \$0\.27\. 1 clip is already paid for and is fetched at no new charge\.$/);
    expect(within(screen.getByLabelText('Paid clips to fetch')).getByText(/The keeper turns/)).toBeInTheDocument();
    queueFilmClips.mockResolvedValueOnce({ collected: 1, jobs: [{ jobId: 'paid', shotId: 'B' }, { jobId: 'new', shotId: 'A' }] });
    fireEvent.click(screen.getByRole('button', { name: 'Queue 1 clip · Fetch 1 paid clip' }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Queued 1 clip · Fetching 1 paid clip'));
  });

  it('can fetch when no new clip is missing', async () => {
    expect(await open({ count: 0, estimateUsd: 0, collect: [paid], shots: [] })).toHaveTextContent('No new clip to queue. 1 clip is already paid for');
    expect(screen.getByRole('button', { name: 'Fetch 1 paid clip' })).toBeEnabled();
  });
});

it('shows the provisional-shot notice when unnoted shots exist', async () => {
  renderBatch({ stableIds: new Set(['A', 'B']) });
  fireEvent.click(screen.getByRole('button', { name: /Clips for shots with a still/ }));
  await screen.findByRole('option', { name: 'Grok' });
  expect(screen.getByText('Provisional shots need their own SHOT note before a clip can be filed under them.')).toBeInTheDocument();
});
