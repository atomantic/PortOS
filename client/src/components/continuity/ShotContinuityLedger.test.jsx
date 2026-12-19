import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { getContinuityLedger, saveContinuityBinding } from '../../services/apiContinuity.js';
import ShotContinuityLedger from './ShotContinuityLedger.jsx';

vi.mock('../../services/apiContinuity.js', () => ({
  getContinuityLedger: vi.fn(),
  saveContinuityBinding: vi.fn(),
  saveContinuityEntity: vi.fn(),
  removeContinuityBinding: vi.fn(),
  deleteContinuityEntity: vi.fn(),
}));

it('shows inherited details and mutes only the selected shot', async () => {
  const scope = { kind: 'music-video', id: 'project' };
  const entity = {
    id: 'tire', name: 'Rear tire', type: 'state_transition', scope, description: 'Keep the tire flat',
    dimensions: '', negatives: [{ id: 'spark', text: 'No sparks' }], referenceImages: ['tire.png'],
  };
  getContinuityLedger.mockResolvedValue({ universeId: null, entities: [entity], shotIds: ['first', 'second', 'third'], bindings: [
    { entityId: entity.id, shotId: 'first', range: { kind: 'onward' }, fromSeconds: 1, muted: true, override: { description: 'Use a spare' } },
  ] });
  saveContinuityBinding.mockImplementation(async (_scope, shotId, entityId, input) => ({ ...input, shotId, entityId }));

  render(<ShotContinuityLedger kind={scope.kind} projectId={scope.id} shotId="second" />);
  fireEvent.click(screen.getByRole('button', { name: 'Continuity ledger' }));
  const marker = await screen.findByText('Inherited');
  fireEvent.click(marker.closest('summary'));
  expect(screen.getByText('Keep the tire flat')).toBeInTheDocument();
  expect(screen.queryByText('Use a spare')).not.toBeInTheDocument();
  expect(screen.getByRole('img', { name: 'tire.png' })).toHaveAttribute('src', '/data/image-thumbnails/tire.webp');
  fireEvent.click(screen.getByRole('button', { name: 'Mute shot' }));
  await waitFor(() => expect(saveContinuityBinding).toHaveBeenCalledWith(scope, 'second', 'tire', {
    range: { kind: 'shot' }, fromSeconds: null, muted: true, override: null,
  }, { silent: true }));
  expect(await screen.findByText('Muted')).toBeInTheDocument();
});
