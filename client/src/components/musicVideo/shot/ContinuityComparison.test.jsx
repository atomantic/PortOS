import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { plateRequirementBasis, plateRequirements } from '../../../../../server/lib/musicVideo/musicVideoPlateEvidence.js';
import ContactSheetDrawer from '../ContactSheetDrawer.jsx';

const preview = vi.hoisted(() => vi.fn());
vi.mock('../../../services/apiMusicVideo.js', async (actual) => ({
  ...await actual(), getMusicVideoShotFinalPreview: preview,
}));

const first = { sceneId: 'open', label: 'Arrival', startSec: 0, endSec: 2, referenceImageId: 'start.png', shotSheet: { checked: true } };
const middle = { sceneId: 'middle', label: 'Platform', startSec: 2, endSec: 4 };
const end = { sceneId: 'last', label: 'Return', startSec: 4, endSec: 7, referenceImageId: 'end.png',
  direction: { actionContract: { version: 1, purpose: 'Notice the light',
    actions: [{ subject: 'Signal', description: 'Turns green', startSec: 1, endSec: 2 }],
    reactions: [{ subject: 'Passenger', description: 'Smiles', startSec: 0, endSec: 0.5 }] } } };
const project = { id: 'example', name: 'Fixture', scenes: [end, first, middle] };
const props = { open: true, onClose: vi.fn(), project, onOpenPreview: vi.fn() };

function compare() {
  fireEvent.click(screen.getByRole('button', { name: 'Compare continuity' }));
  return within(screen.getByRole('region', { name: 'Compare continuity' }));
}

it('compares distant selected frames in cut order before revealing intent, independent of pending decisions', () => {
  const onOpenPreview = vi.fn();
  const { rerender } = render(<ContactSheetDrawer {...props} onOpenPreview={onOpenPreview} pendingOnly />);
  const panel = compare();
  expect(panel.getByLabelText('Reference shot')).toHaveValue('open');
  expect(panel.getByText('No start frame selected.')).toBeVisible();
  fireEvent.change(panel.getByLabelText('Compare with'), { target: { value: 'last' } });
  expect(panel.queryByText('Return')).toBeNull();
  fireEvent.click(panel.getByRole('button', { name: /Enlarge start frame for Shot 3/ }));
  expect(onOpenPreview).toHaveBeenCalledWith('image:end.png');
  fireEvent.click(panel.getByText('Show direction'));
  expect(panel.getByText('Return')).toBeVisible();
  expect(panel.getByText(/No shot intent/)).toBeVisible();
  expect(panel.getByText(/no earlier action/)).toBeVisible();
  expect(panel.getAllByText('No current start frame check.')).toHaveLength(2);
  // A new selection updates the same comparison without borrowing the old plate's evidence.
  const changed = { ...end, referenceImageId: 'new.png' };
  rerender(<ContactSheetDrawer {...props} project={{ ...project, scenes: [first, middle, changed] }} pendingOnly />);
  fireEvent.click(panel.getByRole('button', { name: /Enlarge start frame for Shot 3/ }));
  expect(props.onOpenPreview).toHaveBeenCalledWith('image:new.png');
  fireEvent.click(screen.getByText('Back to takes'));
  expect(screen.getByLabelText('Pending decisions')).toBeChecked();
});

it('rechecks the selected plate against the current intent and keeps a surviving selection when a shot disappears', () => {
  const shot = { ...end, takes: [{ takeId: 'plate', kind: 'image', assetId: 'end.png', status: 'candidate',
    plateEvidence: { assetId: 'end.png', basis: plateRequirementBasis(end), verdict: 'pass',
      checks: plateRequirements(end).map((check) => ({ ...check, status: 'pass', note: 'Visible' })) } }] };
  const sheet = (scenes) => <ContactSheetDrawer {...props} project={{ ...project, scenes }} />;
  const { rerender } = render(sheet([shot, first, middle]));
  const panel = compare();
  fireEvent.change(panel.getByLabelText('Reference shot'), { target: { value: 'last' } });
  fireEvent.click(panel.getByText('Show direction'));
  expect(panel.getByText('Start frame check · pass')).toBeVisible();
  const changed = { ...shot, direction: { actionContract: { version: 1, purpose: 'New purpose' } } };
  rerender(sheet([first, changed]));
  expect(panel.getByLabelText('Reference shot')).toHaveValue('last');
  expect(panel.getByLabelText('Compare with')).toHaveValue('open');
  expect(panel.getByText('Start frame check is out of date.')).toBeVisible();
  expect(panel.queryByText(/no earlier action/)).toBeNull();
});

it('separates cold opens and untimed shots from the song clock without loading a preview for either', () => {
  preview.mockClear();
  const intro = { ...first, sceneId: 'intro', preMusic: { durationSec: 2 } };
  const loose = { sceneId: 'loose', label: 'Pickup' };
  render(<ContactSheetDrawer {...props} project={{ ...project, scenes: [loose, first, intro] }} />);
  const panel = compare();
  expect(panel.getByLabelText('Reference shot')).toHaveDisplayValue('Cold open 1 · 0:00.00');
  expect(panel.getByLabelText('Compare with')).toHaveDisplayValue('Shot 2 · 0:02.00');
  fireEvent.change(panel.getByLabelText('Compare with'), { target: { value: 'loose' } });
  fireEvent.click(panel.getByText('Play cached shots'));
  expect(panel.getAllByText(/needs a timed shot/)).toHaveLength(2);
  expect(preview).not.toHaveBeenCalled();
});

it('requests cached shots on demand only, preserves stale and missing states and offers no render', async () => {
  preview.mockResolvedValueOnce({ available: true, url: '/saved.mp4', stale: true, canRender: true })
    .mockResolvedValueOnce({ available: false, reason: 'no-final-render', canRender: true });
  render(<ContactSheetDrawer {...props} />);
  const panel = compare();
  expect(preview).not.toHaveBeenCalled();
  fireEvent.click(panel.getByText('Play cached shots'));
  expect(await panel.findByText('Edited since final render')).toBeVisible();
  expect(await panel.findByText(/No final render is cached/)).toBeVisible();
  expect(preview.mock.calls.map((call) => call[1])).toEqual(['open', 'middle']);
  expect(panel.queryByRole('button', { name: /Render shot preview|Update preview/ })).toBeNull();
  fireEvent.click(panel.getByText('Show start frames'));
  expect(panel.queryByLabelText('Final shot preview video')).toBeNull();
});
