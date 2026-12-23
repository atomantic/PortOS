import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

// An in-memory pin store with the server's revision contract (services/takeRepairPins.js).
const store = vi.hoisted(() => ({ pins: {}, calls: [], conflictNext: false }));
vi.mock('../../services/apiTakeRepairPins.js', () => ({
  takeRepairPinApi: (domain, ownerId) => ({
    read: async () => { store.calls.push(['read', domain, ownerId]); return { pins: store.pins }; },
    write: async (shotId, body) => {
      store.calls.push(['write', domain, shotId, body]);
      const current = store.pins[shotId];
      if (store.conflictNext || (current?.revision ?? null) !== body.baseRevision) {
        store.conflictNext = false;
        throw Object.assign(new Error('changed'), { code: 'TAKE_REPAIR_PIN_CONFLICT', status: 409 });
      }
      const { [shotId]: _gone, ...rest } = store.pins;
      store.pins = body.pin ? { ...rest, [shotId]: {
        ...body.pin, request: current?.media.id === body.pin.media.id ? current.request : body.pin.request ?? {},
        range: body.pin.range ?? null, checks: current?.media.id === body.pin.media.id ? current.checks : [],
        promotedFrom: current && current.media.id !== body.pin.media.id ? { id: current.media.id, label: current.media.label } : null,
        pinnedAt: '2026-01-01T00:00:00.000Z', revision: `r${store.calls.length}`,
      } } : rest;
      return { pins: store.pins };
    },
    check: async (shotId, body) => {
      store.calls.push(['check', domain, shotId, body]);
      const current = store.pins[shotId];
      store.pins = { ...store.pins, [shotId]: { ...current, checks: [...current.checks, body.check], revision: `r${store.calls.length}` } };
      return { pins: store.pins };
    },
  }),
}));
vi.mock('../../services/apiImageVideo.js', () => ({
  getGalleryImages: vi.fn().mockResolvedValue([]),
  getVideoHistoryByIds: vi.fn().mockResolvedValue([]),
}));
const getMusicVideoSceneTakes = vi.hoisted(() => vi.fn());
vi.mock('../../services/apiMusicVideo.js', async (original) => ({ ...await original(), getMusicVideoSceneTakes }));
vi.mock('../../hooks/useVideoFileSrc.js', () => ({
  useVideoFileSrc: (id) => ({ src: `/data/videos/${id}`, resolving: false, fps: 24, modelId: null, retry: () => {} }),
}));

const { default: FilmShotEditor } = await import('../film/FilmShotEditor.jsx');
const { default: SceneTakeCompareModal } = await import('../musicVideo/scene/SceneTakeCompareModal.jsx');

beforeEach(() => {
  store.pins = {};
  store.calls = [];
  store.conflictNext = false;
});

const still = (name, filename) => ({ name, filename, src: `/data/images/${filename}`, video: false, review: null });
const fixedProp = still('Take 2', 'take-2.png');
const brokenHand = still('Take 3', 'take-3.png');
const filmShot = { sceneId: 'kitchen', startSec: 0, endSec: 4, direction: '', heading: 'kitchen', action: '', takes: [fixedProp, brokenHand] };

function renderFilm(proposed = { prompt: 'A blue cup. She laughs.' }) {
  return render(<FilmShotEditor shot={filmShot} scenes={[filmShot, { ...filmShot, sceneId: 'hall', takes: [] }]} choices={[fixedProp, brokenHand]}
    shortfalls={new Map()} onSelect={vi.fn()} onClose={vi.fn()} onChoose={vi.fn()} onTryFiles={vi.fn()} onEditText={vi.fn()} onSave={vi.fn()}
    repairOwner={{ workId: 'wr-work-1', version: 'wr-draft-1', proposed }} />);
}

describe('take repair pin in the Film shot editor (#25126)', () => {
  it('pins a still, keeps the newly broken hand reviewable in full apart from the fixed fault', async () => {
    renderFilm();
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    const left = screen.getByRole('region', { name: 'Left take' });
    await waitFor(() => expect(within(left).getByRole('button', { name: 'Keep from this take' })).toBeEnabled());
    await act(async () => { fireEvent.click(within(left).getByRole('button', { name: 'Keep from this take' })); });
    expect(store.calls.find(([kind]) => kind === 'write')[3]).toMatchObject({
      baseRevision: null, pin: { media: { kind: 'still', id: 'take-2.png', label: 'Take 2' }, version: 'wr-draft-1', request: {} },
    });
    const panel = screen.getByRole('region', { name: 'Repair baseline' });
    expect(within(panel).getByText(/Repair baseline · Take 2/)).toBeInTheDocument();
    // Film takes record no request, so the baseline prompt stays unknown rather than "changed".
    expect(within(panel).getByText('Prompt').parentElement).toHaveTextContent('Unknown (not recorded)');
    expect(within(panel).getByText('Sequence start · no previous cut · Next cut: hall')).toBeInTheDocument();

    const keep = within(panel).getByLabelText(/Keep from this take/);
    fireEvent.change(keep, { target: { value: 'her expression' } });
    fireEvent.change(within(panel).getByLabelText('The one fault to change'), { target: { value: 'The cup should be blue' } });
    await act(async () => { fireEvent.click(within(panel).getByRole('button', { name: 'Save pin notes' })); });

    const form = screen.getByRole('form', { name: 'Check Take 3 against the baseline' });
    fireEvent.change(within(form).getByLabelText('her expression'), { target: { value: 'kept' } });
    fireEvent.change(within(form).getByLabelText(/Fault/), { target: { value: 'fixed' } });
    fireEvent.change(within(form).getByLabelText(/Full image/), { target: { value: 'problem' } });
    await act(async () => { fireEvent.click(within(form).getByRole('button', { name: 'Record check' })); });
    expect(store.calls.at(-1)[3].check).toMatchObject({ candidateId: 'take-3.png', details: { 'her expression': 'kept' }, fault: 'fixed', fullImage: 'problem' });
    expect(within(screen.getByRole('region', { name: 'Repair baseline' })).getByText(/Regression in Take 3: no protected detail lost; new problem in the full image · fault fixed/)).toBeInTheDocument();
  });

  it('reloads the pin instead of overwriting a newer one, and a missing pinned file is named, not replaced', async () => {
    store.pins = { kitchen: { media: { kind: 'still', id: 'gone.png', label: 'Take 1' }, preserve: [], fault: '', request: {}, checks: [], revision: 'r0', pinnedAt: '2026-01-01T00:00:00.000Z', version: null, range: null, promotedFrom: null } };
    renderFilm();
    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    const panel = await screen.findByRole('region', { name: 'Repair baseline' });
    expect(within(panel).getByRole('alert')).toHaveTextContent("The pinned still (gone.png) is no longer one of this shot's takes");
    store.conflictNext = true;
    const reads = store.calls.filter(([kind]) => kind === 'read').length;
    await act(async () => { fireEvent.click(within(panel).getByRole('button', { name: 'Make Take 3 the baseline' })); });
    await waitFor(() => expect(store.calls.filter(([kind]) => kind === 'read').length).toBe(reads + 1));
    expect(store.pins.kitchen.media.id).toBe('gone.png');
  });
});

const clipTake = (n, extra = {}) => ({ takeId: `mvt-${n}`, kind: 'video', assetId: `clip-${n}.mp4`, originalName: `Take ${n}`, createdAt: `2026-01-0${n}T00:00:00.000Z`, ...extra });

describe('take repair pin in Music Video Compare takes (#25126)', () => {
  it('uses the same pin service, and a newer take never displaces the pinned baseline', async () => {
    const takes = [clipTake(1), clipTake(2, { prompt: 'The girl laughs. The red cup sits on the table.' }), clipTake(3), clipTake(4, { note: 'warmer light' })];
    const scene = { sceneId: 's-1', startSec: 0, endSec: 4, prompt: 'The red cup is blue now.', videoHistoryId: 'clip-1.mp4', takes };
    const project = { id: 'mv-1', scenes: [scene], videoSettings: {} };
    render(<SceneTakeCompareModal project={project} scene={scene} videoTakes={takes} songUrl={null} preMusic={false} aspect="16:9"
      onClose={vi.fn()} onSelect={null} busy={false} />);
    // A is the active take (1), B the newest challenger (4); pick take 2 for A and pin it.
    fireEvent.change(screen.getAllByRole('combobox')[1], { target: { value: 'clip-2.mp4' } });
    const paneA = screen.getByRole('region', { name: 'Take A' });
    await waitFor(() => expect(within(paneA).getByRole('button', { name: 'Keep from this take' })).toBeEnabled());
    await act(async () => { fireEvent.click(within(paneA).getByRole('button', { name: 'Keep from this take' })); });
    expect(store.calls.find(([kind]) => kind === 'write').slice(1, 3)).toEqual(['musicVideo', 's-1']);
    expect(store.pins['s-1'].request).toMatchObject({ prompt: 'The girl laughs. The red cup sits on the table.', model: null });

    const panel = screen.getByRole('region', { name: 'Repair baseline' });
    expect(within(panel).getByText(/Repair baseline · Take 2/)).toBeInTheDocument();
    expect(within(paneA).getByText('Repair baseline')).toBeInTheDocument();
    // The take recorded its prompt but not its additions: the additions stay unknown, the dropped sentences show.
    expect(within(panel).getByText('Prompt additions').parentElement).toHaveTextContent('Unknown');
    expect(within(panel).getByText(/Removed: The girl laughs\./)).toBeInTheDocument();
    expect(within(panel).getByRole('form', { name: 'Check Take 4 against the baseline' })).toBeInTheDocument();
    expect(within(panel).queryByText('Full image (outside the corrected region)')).toBeNull();
  });

  // Uniquely catches a pin that saves "no prompt recorded" for a take whose prompt the open project left out (#25799).
  it('pins an unused take only once its own prompt is read, and offers another try when the read fails', async () => {
    const takes = [clipTake(1), clipTake(2, { promptOmitted: true })];
    const scene = { sceneId: 's-1', startSec: 0, endSec: 4, prompt: 'The present shot wording', videoHistoryId: 'clip-1.mp4', takes };
    getMusicVideoSceneTakes.mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ takes: [clipTake(1), clipTake(2, { prompt: 'The girl laughs.' })] });
    render(<SceneTakeCompareModal project={{ id: 'mv-1', scenes: [scene], videoSettings: {} }} scene={scene} videoTakes={takes} songUrl={null}
      preMusic={false} aspect="16:9" onClose={vi.fn()} onSelect={null} busy={false} />);
    const keep = (slot) => within(screen.getByRole('region', { name: `Take ${slot}` })).getByRole('button', { name: 'Keep from this take' });
    const failure = await screen.findByText(/Could not read the prompt of a take/);
    await waitFor(() => expect(keep('A')).toBeEnabled());
    expect(keep('B')).toBeDisabled();
    fireEvent.click(within(failure).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(keep('B')).toBeEnabled());
    expect(screen.queryByText(/Could not read the prompt of a take/)).toBeNull();
    await act(async () => { fireEvent.click(keep('B')); });
    expect(store.pins['s-1'].request.prompt).toBe('The girl laughs.');
    expect(getMusicVideoSceneTakes).toHaveBeenCalledTimes(2);
  });
});
