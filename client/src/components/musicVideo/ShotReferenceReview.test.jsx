import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import ShotReferenceReview from './ShotReferenceReview.jsx';

it('shows why subjects are tied to this shot, keeps inputs as-is, and restores dismissed advisories', () => {
  const repair = vi.fn();
  const advisory = { id: 'repair-bike', sceneId: 'one', message: 'Separate bike reference is optional.', fix: 'Add bike', review: { id: 'keep-bike' } };
  const checkin = {
    shotReferenceSubjects: { one: { frameMode: 'Picked', clipMode: 'Auto', subjects: [
      { id: 'ada', name: 'Ada', kind: 'character', source: 'Shot-sheet cast', frame: ['Ada half-sheet'], clip: [] },
      { id: 'place', name: 'The hill', kind: 'place', source: 'Selected environment', frame: ['Hill at night'], clip: [] },
      { id: 'bike', name: 'Bike', kind: 'object', source: 'Named in shot text', frame: ['Bike reference'], clip: [] },
    ] } },
    shotReferenceProblems: [advisory, { id: 'other', sceneId: 'two', message: 'Not this shot' }],
  };
  const { rerender } = render(<ShotReferenceReview sceneId="one" catalog={{ checkin, repair }} />);
  expect(screen.getByRole('heading', { name: 'Cast & Sets for this shot' })).toBeTruthy();
  expect(screen.getByText('Shot-sheet cast')).toBeTruthy();
  expect(screen.getByText('Selected environment')).toBeTruthy();
  expect(screen.getByText(/Frame: Bike reference · Clip: No separate reference/)).toBeTruthy();
  expect(screen.queryByText('Not this shot')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Keep as is' }));
  rerender(<ShotReferenceReview sceneId="one" catalog={{ repair, checkin: {
    ...checkin, shotReferenceProblems: [], dismissedShotReferenceProblems: [{ ...advisory, review: { id: 'show-bike' } }],
  } }} />);
  expect(screen.queryByRole('button', { name: 'Add bike' })).toBeNull();
  fireEvent.click(screen.getByText('Dismissed advisories (1)'));
  fireEvent.click(screen.getByText('Show again'));
  expect(repair.mock.calls).toEqual([['keep-bike'], ['show-bike']]);
});
