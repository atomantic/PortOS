import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { getContinuityLedger, removeContinuityBinding, saveContinuityBinding, saveContinuityEntity } from '../../services/apiContinuity.js';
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

it('binds a Film shot on its draft version, shows where facts come from and keeps suggestions apart', async () => {
  const scope = { kind: 'film', id: 'work' };
  const entity = (id, name, extra = {}) => ({
    id, name, type: 'rig_or_wardrobe', scope, description: `${name} details`, dimensions: '', negatives: [], referenceImages: [],
    side: null, status: 'accepted', ...extra,
  });
  const bag = entity('bag', 'Canvas bag', { side: { frame: 'anatomical', value: 'left' } });
  const umbrella = entity('umbrella', 'Umbrella', { status: 'suggested' });
  getContinuityLedger.mockResolvedValue({
    universeId: null, draftId: 'draft-2', entities: [bag, umbrella], shotIds: ['front', 'reverse', 'depart'],
    bindings: [
      { entityId: 'bag', shotId: 'front', range: { kind: 'onward' }, fromSeconds: null, muted: false, override: null },
      { entityId: 'umbrella', shotId: 'cut', range: { kind: 'shot' }, fromSeconds: null, muted: false, override: null },
    ],
    rangeIssues: [{ entityId: 'umbrella', shotId: 'cut', reason: 'start-missing' }],
  });
  saveContinuityEntity.mockImplementation(async (_scope, id, input) => ({ ...input, id, scope }));
  saveContinuityBinding.mockImplementation(async (_scope, shotId, entityId, input) => ({ ...input, shotId, entityId }));

  render(<ShotContinuityLedger kind="film" projectId="work" draftId="draft-2" shotId="reverse" />);
  fireEvent.click(screen.getByRole('button', { name: 'Continuity ledger' }));
  expect(await screen.findByText('from shot 1')).toBeInTheDocument();
  expect(getContinuityLedger).toHaveBeenCalledWith({ ...scope, draftId: 'draft-2' }, { silent: true });
  expect(screen.getByRole('alert')).toHaveTextContent('Umbrella from shot cut starts at a shot that is no longer in this plan');
  fireEvent.click(screen.getByText('Canvas bag · Rig or wardrobe'));
  expect(screen.getByText("Side: Subject's own left (anatomical)")).toBeInTheDocument();
  fireEvent.click(screen.getAllByRole('button', { name: 'Mute shot' })[0]);
  await waitFor(() => expect(saveContinuityBinding).toHaveBeenCalledWith({ ...scope, draftId: 'draft-2' }, 'reverse', 'bag',
    expect.objectContaining({ muted: true }), { silent: true }));

  expect(screen.getByText('Suggested · not sent')).toBeInTheDocument();
  fireEvent.click(screen.getByText('Umbrella · Rig or wardrobe'));
  fireEvent.click(screen.getByRole('button', { name: 'Accept suggestion' }));
  await waitFor(() => expect(saveContinuityEntity).toHaveBeenCalledWith(scope, 'umbrella', expect.objectContaining({ status: 'accepted', name: 'Umbrella' }), { silent: true }));
  await waitFor(() => expect(screen.queryByText('Suggested · not sent')).not.toBeInTheDocument());
  fireEvent.click(within(screen.getByRole('alert')).getByRole('button', { name: 'Remove binding' }));
  await waitFor(() => expect(removeContinuityBinding).toHaveBeenCalledWith({ ...scope, draftId: 'draft-2' }, 'cut', 'umbrella', { silent: true }));
  await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
});

it('keeps a provisional Film shot read-only and says why', async () => {
  const scope = { kind: 'film', id: 'work' };
  getContinuityLedger.mockResolvedValue({ universeId: null, draftId: 'draft', shotIds: ['auto-1'], rangeIssues: [], bindings: [], entities: [{
    id: 'bag', name: 'Canvas bag', type: 'prop', scope, description: 'Bag', dimensions: '', negatives: [], referenceImages: [],
  }] });
  render(<ShotContinuityLedger kind="film" projectId="work" draftId="draft" shotId="auto-1" bindable={false}
    unbindableReason="Give this shot its own note." />);
  fireEvent.click(screen.getByRole('button', { name: 'Continuity ledger' }));
  expect(await screen.findByText('Give this shot its own note.')).toBeInTheDocument();
  fireEvent.click(screen.getByText('Canvas bag · Prop'));
  expect(screen.queryByRole('button', { name: 'Attach to shot' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Edit entity' })).toBeInTheDocument();
});

const OFFICE = 'INT. DISPATCH OFFICE - DAY';
const parcelLedger = {
  universeId: null, draftId: 'draft', rangeIssues: [], coverageGaps: [],
  shotIds: ['approach', 'counter', 'street', 'sign', 'leave'], shotScenes: [OFFICE, OFFICE, 'EXT. STREET - DAY', OFFICE, OFFICE],
  entities: [{
    id: 'parcel', name: 'Parcel', type: 'prop', scope: { kind: 'film', id: 'work' }, description: 'A brown parcel', dimensions: '',
    negatives: [], referenceImages: [], side: null, status: 'accepted',
  }],
  bindings: [{ entityId: 'parcel', shotId: 'approach', range: { kind: 'shot' }, fromSeconds: null, muted: false, override: { description: 'Still wet' } }],
};

it('names a prop that stops partway through a scene and extends it in one click per stretch', async () => {
  getContinuityLedger.mockResolvedValue(parcelLedger);
  saveContinuityBinding.mockReset().mockImplementation(async (_scope, shotId, entityId, input) => ({ ...input, shotId, entityId }));
  render(<ShotContinuityLedger kind="film" projectId="work" draftId="draft" shotId="leave" />);
  fireEvent.click(screen.getByRole('button', { name: 'Continuity ledger' }));
  const warning = within(await screen.findByRole('region', { name: 'Missing partway through a scene' }));
  expect(warning.getByText(/Parcel is in INT\. DISPATCH OFFICE - DAY but not in shot 2 of that scene/)).toBeInTheDocument();
  expect(warning.getByText(/Parcel is in INT\. DISPATCH OFFICE - DAY but not in shots 4-5 of that scene/)).toBeInTheDocument();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();

  // The starting shot keeps its exception; only the range changes.
  const scope = { kind: 'film', id: 'work', draftId: 'draft' };
  fireEvent.click(warning.getByRole('button', { name: 'Extend to shot 2' }));
  await waitFor(() => expect(saveContinuityBinding).toHaveBeenLastCalledWith(scope, 'approach', 'parcel', {
    range: { kind: 'through', shotId: 'counter' }, fromSeconds: null, muted: false, override: { description: 'Still wet' },
  }, { silent: true }));
  await waitFor(() => expect(warning.queryByRole('button', { name: 'Extend to shot 2' })).not.toBeInTheDocument());
  // After the cutaway a new range starts, so the street shot stays without the parcel.
  fireEvent.click(warning.getByRole('button', { name: 'Extend to shots 4-5' }));
  await waitFor(() => expect(saveContinuityBinding).toHaveBeenLastCalledWith(scope, 'sign', 'parcel', {
    range: { kind: 'through', shotId: 'leave' }, fromSeconds: null, muted: false, override: null,
  }, { silent: true }));
  await waitFor(() => expect(screen.queryByRole('region', { name: 'Missing partway through a scene' })).not.toBeInTheDocument());
  expect(screen.getByText('Inherited')).toBeInTheDocument();
});

it('shows the scene warning without the extend action where bindings are read-only', async () => {
  getContinuityLedger.mockResolvedValue(parcelLedger);
  render(<ShotContinuityLedger kind="film" projectId="work" draftId="draft" shotId="leave" bindable={false} unbindableReason="Save the draft first." />);
  fireEvent.click(screen.getByRole('button', { name: 'Continuity ledger' }));
  expect(await screen.findByText(/not in shots 4-5 of that scene/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /^Extend to/ })).not.toBeInTheDocument();
});
