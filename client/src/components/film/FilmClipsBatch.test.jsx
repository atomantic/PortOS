import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import FilmClipsBatch from './FilmClipsBatch.jsx';
import { previewFilmClips } from '../../services/apiWritersRoom';

vi.mock('../../services/apiWritersRoom', () => ({
  previewFilmClips: vi.fn(),
  queueFilmClips: vi.fn(),
  cancelQueuedFilmClips: vi.fn(),
  retryFailedFilmClips: vi.fn(),
}));
vi.mock('../../services/apiImageVideo', () => ({ listVideoModels: vi.fn(async () => []) }));

// A still is the shot's default take; `review` decides whether `onlyApproved` counts it.
const shot = (sceneId, still) => ({
  sceneId, shotId: sceneId, startSec: 0, endSec: 3, heading: sceneId, direction: '', takes: still ? [still] : [],
});
const approved = { src: '/data/images/a.png', filename: 'a.png', review: 'approved' };
const unapproved = { src: '/data/images/b.png', filename: 'b.png', review: null };
const scenes = [shot('A', approved), shot('B', unapproved), shot('C', unapproved)];
const stableIds = new Set(['A', 'B', 'C']);

function renderBatch(extra = {}) {
  const onOpenShot = vi.fn();
  render(<FilmClipsBatch workId="wr-1" revision={{ id: 'wr-draft-1', contentHash: 'a'.repeat(64) }} scenes={scenes}
    stableIds={stableIds} onQueued={vi.fn()} onOpenShot={onOpenShot} {...extra} />);
  return { onOpenShot };
}

describe('FilmClipsBatch waiting count', () => {
  it('counts only approved stills while only approved is on, and every still once it is off', () => {
    renderBatch();
    const button = screen.getByRole('button', { name: /Clips for shots with a still/ });
    expect(button).toHaveTextContent('Clips for shots with a still (1)');
    fireEvent.click(button);
    fireEvent.click(screen.getByLabelText('Only shots whose still is approved'));
    expect(screen.getByRole('button', { name: /Clips for shots with a still/ })).toHaveTextContent('(3)');
  });
});

describe('FilmClipsBatch ranges and Open shot', () => {
  it('offers only shots at or after the From shot as To shot choices', () => {
    renderBatch();
    fireEvent.click(screen.getByRole('button', { name: /Clips for shots with a still/ }));
    fireEvent.change(screen.getByLabelText('From shot'), { target: { value: 'B' } });
    const options = [...screen.getByLabelText('To shot').querySelectorAll('option')].map((option) => option.value);
    expect(options).toEqual(['', 'B', 'C']);
  });

  it('opens a skipped shot from its row', async () => {
    previewFilmClips.mockResolvedValueOnce({
      count: 1, estimateUsd: null, unpriced: 1, lane: 'grok', model: '', maxBatch: 40,
      skipped: [{ shotId: 'B', reason: 'its still is not approved' }],
      shots: [{ shotId: 'A', heading: 'A', direction: '', prompt: 'p', sentPrompt: 'p', promptAdditions: [], clipSec: 3, costUsd: null }],
    });
    const { onOpenShot } = renderBatch();
    fireEvent.click(screen.getByRole('button', { name: /Clips for shots with a still/ }));
    fireEvent.change(screen.getByLabelText('Renderer'), { target: { value: 'grok' } });
    fireEvent.click(await screen.findByText(/shot skipped/));
    fireEvent.click(within(screen.getByLabelText('Skipped shots')).getByRole('button', { name: 'Open shot' }));
    expect(onOpenShot).toHaveBeenCalledWith(scenes[1]);
  });
});
