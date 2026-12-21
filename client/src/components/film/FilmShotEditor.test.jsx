import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';

vi.mock('../../services/apiImageVideo.js', () => ({
  getGalleryImages: vi.fn().mockResolvedValue([]),
  getVideoHistoryByIds: vi.fn().mockResolvedValue([]),
}));
vi.mock('../../services/apiContinuity.js', () => ({
  getContinuityLedger: vi.fn().mockResolvedValue({
    universeId: null, draftId: 'draft-1', shotIds: ['door'], entities: [], bindings: [], rangeIssues: [],
  }),
}));
const { getContinuityLedger } = await import('../../services/apiContinuity.js');

const { default: FilmShotEditor } = await import('./FilmShotEditor.jsx');

const shot = { sceneId: 'door', startSec: 0, endSec: 4, estimated: false, direction: '', heading: 'door', action: '', takes: [] };
const saved = (review) => ({ name: 'Still', filename: 'door.png', src: '/data/images/door.png', video: false, review });

function renderEditor(choices, props = {}) {
  return render(<FilmShotEditor shot={shot} scenes={[shot]} choices={choices} shortfalls={new Map()}
    onSelect={vi.fn()} onClose={vi.fn()} onChoose={vi.fn()} onTryFiles={vi.fn()} onEditText={vi.fn()} onSave={vi.fn()} {...props} />);
}

describe('FilmShotEditor default take (#24803)', () => {
  it('disables Use as default on a rejected saved take and names the fix', () => {
    renderEditor([saved('rejected')]);
    const button = screen.getByRole('button', { name: 'Use as default' });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute('title', 'Clear the rejection first to use this take as default.');
  });

  it('enables Use as default once the rejection is cleared', () => {
    renderEditor([saved(null)]);
    expect(screen.getByRole('button', { name: 'Use as default' })).toBeEnabled();
  });
});

const clip = { name: 'Motion', filename: 'door.mp4', src: '/data/videos/door.mp4', video: true };
const secondStill = { ...saved(null), name: 'Alternate', filename: 'alternate.png', src: '/data/images/alternate.png' };
const secondClip = { ...clip, name: 'Alternate motion', filename: 'alternate.mp4', src: '/data/videos/alternate.mp4' };

it('compares any pair, with independent review, promotion and removal actions', () => {
  const still = saved(null);
  const onReview = vi.fn(), onChoose = vi.fn(), onRemove = vi.fn();
  renderEditor([still, clip, secondStill, secondClip], { onReview, onChoose, onRemove });
  fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
  const left = within(screen.getByRole('region', { name: 'Left take' }));
  const right = within(screen.getByRole('region', { name: 'Right take' }));
  expect(left.getByRole('img', { name: 'Still' })).toBeVisible();
  expect(right.getByLabelText('Motion')).toHaveAttribute('controls');
  fireEvent.click(left.getByRole('button', { name: 'Approve' }));
  fireEvent.click(right.getByRole('button', { name: 'Reject' }));
  expect(onReview.mock.calls).toEqual([[still, 'approved'], [clip, 'rejected']]);
  fireEvent.change(right.getByRole('combobox'), { target: { value: '2' } });
  expect(right.getByRole('img', { name: 'Alternate' })).toBeVisible();
  fireEvent.click(right.getByRole('button', { name: 'Use as default' }));
  expect(onChoose).toHaveBeenCalledWith(secondStill);
  fireEvent.change(left.getByRole('combobox'), { target: { value: '1' } });
  fireEvent.change(right.getByRole('combobox'), { target: { value: '3' } });
  expect(left.getByLabelText('Motion')).toHaveAttribute('controls');
  expect(right.getByLabelText('Alternate motion')).toHaveAttribute('controls');
  fireEvent.click(left.getByRole('button', { name: 'Remove from shot' }));
  expect(onRemove).toHaveBeenCalledWith(clip);
  fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
  expect(screen.queryByRole('region', { name: 'Right take' })).not.toBeInTheDocument();
});

it('steps within the modal and leaves select, video and repeated keys alone', () => {
  const next = { ...shot, sceneId: 'next', startSec: 4, endSec: 8 };
  const onSelect = vi.fn();
  renderEditor([saved(null), clip], { scenes: [shot, next], onSelect });
  fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
  fireEvent.keyDown(screen.getByRole('combobox', { name: 'Left take' }), { key: 'ArrowRight' });
  fireEvent.keyDown(screen.getByLabelText('Motion'), { key: 'ArrowRight' });
  fireEvent.keyDown(screen.getByRole('button', { name: 'Close' }), { key: 'ArrowRight', repeat: true });
  expect(onSelect).not.toHaveBeenCalled();
  fireEvent.keyDown(screen.getByRole('button', { name: 'Close' }), { key: 'ArrowRight' });
  expect(onSelect).toHaveBeenCalledExactlyOnceWith(next);
});

it('disables comparison for a single take', () => {
  renderEditor([saved(null)]);
  expect(screen.getByRole('button', { name: 'Compare' })).toBeDisabled();
});

it('opens the shot\'s continuity ledger on the saved draft and holds binding while the script is unsaved', async () => {
  renderEditor([], { continuity: { workId: 'work-1', draftId: 'draft-1', stable: true }, dirty: true });
  fireEvent.click(screen.getByRole('button', { name: 'Continuity ledger' }));
  expect(await screen.findByText('Save the draft to bind continuity: bindings follow the saved script.')).toBeInTheDocument();
  expect(getContinuityLedger).toHaveBeenCalledWith({ kind: 'film', id: 'work-1', draftId: 'draft-1' }, { silent: true });
});

// #25120: Refine clip edits a saved clip take; the request is checked against the saved script.
it('offers Refine clip on a saved clip take only, and waits for unsaved script edits', () => {
  const onRefine = vi.fn();
  const { unmount } = renderEditor([clip, saved(null)], { onRefine });
  fireEvent.click(screen.getByRole('button', { name: 'Refine clip' }));
  expect(onRefine).toHaveBeenCalledWith(clip);
  unmount();
  renderEditor([saved(null)], { onRefine });
  expect(screen.queryByRole('button', { name: 'Refine clip' })).not.toBeInTheDocument();
  renderEditor([clip], { onRefine, dirty: true });
  expect(screen.getByRole('button', { name: 'Refine clip' })).toHaveAttribute('title', 'Save the draft before refining a clip.');
  expect(screen.getByRole('button', { name: 'Refine clip' })).toBeDisabled();
});
