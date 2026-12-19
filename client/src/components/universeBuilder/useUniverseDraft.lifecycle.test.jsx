
import { act, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../lib/router/index.js';

// These constant stand-ins mirror the REAL values exported from
// services/apiUniverseBuilder.js (WORLD_CATEGORIES, WORLD_LOCKABLE_FIELDS,
// WORLD_CATEGORY_KEY_MAX). Because the suite mocks the whole api module, a
// convenience list here that drifts from the shipped one would let a body the
// server's `.strict()` Zod schemas reject pass green — the exact failure mode
// this suite's wire-shape assertions exist to catch.
const apiMocks = vi.hoisted(() => ({
  addUniverseStyleReference: vi.fn(),
  createUniverse: vi.fn(),
  deleteUniverse: vi.fn(),
  getProviders: vi.fn(),
  getSettings: vi.fn(),
  getUniverse: vi.fn(),
  listImageModels: vi.fn(),
  listLorasFull: vi.fn(),
  listUniverseSummaries: vi.fn(),
  listWorldRuns: vi.fn(),
  removeUniverseStyleReference: vi.fn(),
  updateUniverse: vi.fn(),
  WORLD_CATEGORY_KEY_MAX: 64,
  WORLD_CATEGORIES: ['landscapes', 'environments', 'structures', 'vehicles'],
  WORLD_LOCKABLE_FIELDS: [
    'starterPrompt', 'logline', 'premise', 'styleNotes', 'influencesEmbrace', 'influencesAvoid',
  ],
  ensureInfluences: (value) => ({
    embrace: Array.isArray(value?.embrace) ? value.embrace : [],
    avoid: Array.isArray(value?.avoid) ? value.avoid : [],
  }),
}));
const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));

vi.mock('../../services/apiUniverseBuilder.js', () => ({
  addUniverseStyleReference: apiMocks.addUniverseStyleReference,
  createUniverse: apiMocks.createUniverse,
  deleteUniverse: apiMocks.deleteUniverse,
  getUniverse: apiMocks.getUniverse,
  listUniverseSummaries: apiMocks.listUniverseSummaries,
  listWorldRuns: apiMocks.listWorldRuns,
  removeUniverseStyleReference: apiMocks.removeUniverseStyleReference,
  updateUniverse: apiMocks.updateUniverse,
  WORLD_CATEGORY_KEY_MAX: apiMocks.WORLD_CATEGORY_KEY_MAX,
  WORLD_CATEGORIES: apiMocks.WORLD_CATEGORIES,
  WORLD_LOCKABLE_FIELDS: apiMocks.WORLD_LOCKABLE_FIELDS,
  ensureInfluences: apiMocks.ensureInfluences,
}));
vi.mock('../../services/apiProviders.js', () => ({ getProviders: apiMocks.getProviders }));
vi.mock('../../services/apiSystem.js', () => ({ getSettings: apiMocks.getSettings }));
vi.mock('../../services/apiImageVideo.js', () => ({
  listImageModels: apiMocks.listImageModels,
  listLorasFull: apiMocks.listLorasFull,
}));
vi.mock('../ui/Toast', () => ({ default: toastMock }));

import useUniverseDraft from './useUniverseDraft.js';
import { UniverseSelector } from './UniverseBuilderPage.jsx';

const request = vi.hoisted(() => vi.fn());
vi.mock('../../services/apiCore.js', async (importOriginal) => ({
  ...(await importOriginal()),
  request,
}));

const universe = {
  id: 'u1',
  name: 'Example Universe',
  starterPrompt: 'A test world',
  logline: 'Original logline',
  premise: 'Original premise',
  styleNotes: '',
  categories: { heroes: { kind: 'characters', variations: [] } },
  compositeSheets: [],
  influences: { embrace: ['ink'], avoid: [] },
  styleReferences: [],
  locked: {},
  llm: { provider: null, model: null },
  characters: [{ name: 'Stale Draft Character' }],
  places: [],
  objects: [],
  updatedAt: '2026-01-01T00:00:00.000Z',
};

// Stand-in for the server's authoritative styleReferences list, keyed by
// universe id. The delta endpoints append/filter THIS — not a client-held base
// array — which is the whole point of #3109: the client sends only the change,
// so two mutations compose no matter what order their responses arrive in.
let serverReferences;
const serverRefsFor = (id) => serverReferences.get(id) ?? [];

// The server's `updatedAt` clock. Every write bumps it, and the hook keys its
// "is this GET body older than a write I already saw?" watermark on it — so the
// mock has to advance it or the ordering under test isn't modelled at all.
let serverClock;
const tickServerClock = () => {
  serverClock += 1;
  return `2026-01-01T00:00:${String(serverClock).padStart(2, '0')}.000Z`;
};

beforeEach(() => {
  vi.clearAllMocks();
  serverReferences = new Map();
  serverClock = 0;
  apiMocks.listUniverseSummaries.mockResolvedValue([universe]);
  apiMocks.getProviders.mockResolvedValue({ providers: [], activeProvider: null });
  apiMocks.listImageModels.mockResolvedValue([]);
  apiMocks.listLorasFull.mockResolvedValue([]);
  apiMocks.getSettings.mockResolvedValue({ imageGen: {} });
  apiMocks.getUniverse.mockResolvedValue(universe);
  apiMocks.listWorldRuns.mockResolvedValue([{ id: 'run-1' }]);
  apiMocks.updateUniverse.mockImplementation(async (id, payload) => ({
    ...universe, id, ...payload, updatedAt: tickServerClock(),
  }));
  apiMocks.createUniverse.mockImplementation(async (payload) => ({
    ...universe, ...payload, id: 'u-new', updatedAt: tickServerClock(),
  }));
  apiMocks.deleteUniverse.mockResolvedValue({ ok: true });
  apiMocks.addUniverseStyleReference.mockImplementation(async (id, { reference, adopt } = {}) => {
    const next = [...serverRefsFor(id), reference];
    serverReferences.set(id, next);
    return {
      ...universe, id, styleReferences: next, ...(adopt || {}), updatedAt: tickServerClock(),
    };
  });
  apiMocks.removeUniverseStyleReference.mockImplementation(async (id, referenceId) => {
    const next = serverRefsFor(id).filter((ref) => ref.id !== referenceId);
    serverReferences.set(id, next);
    return { ...universe, id, styleReferences: next, updatedAt: tickServerClock() };
  });
});

const renderDraft = (options) => {
  const goToWorld = vi.fn();
  const hook = renderHook(() => useUniverseDraft({ selectedId: 'u1', goToWorld }), options);
  return { ...hook, goToWorld };
};

// An unsaved universe: no `selectedId`, so the draft starts from
// createEmptyUniverseDraft() and every mutator takes its "nothing to PATCH
// yet, defer to the next Save" branch.
const renderUnsaved = () => {
  const goToWorld = vi.fn();
  const hook = renderHook(() => useUniverseDraft({ selectedId: null, goToWorld }));
  return { ...hook, goToWorld };
};

// The seeded bucket map every draft starts from — the four WORLD_CATEGORIES
// with no `kind` yet. Spelled out (rather than derived from
// ensureDraftCategories) so a create payload assertion pins the literal wire
// shape instead of restating the implementation.
const seededCategories = () => ({
  landscapes: { variations: [] },
  environments: { variations: [] },
  structures: { variations: [] },
  vehicles: { variations: [] },
});

// A second universe to navigate to, for the tests that exercise a selection
// switch. Overridden per-test where the switch target needs its own references.
const universeTwo = { ...universe, id: 'u2', name: 'Second Universe', styleReferences: [] };

// Same as renderDraft, but with `selectedId` driven by rerender props so a test
// can switch universes mid-flight.
const renderSelectable = () => {
  const goToWorld = vi.fn();
  const hook = renderHook(
    ({ selectedId }) => useUniverseDraft({ selectedId, goToWorld }),
    { initialProps: { selectedId: 'u1' } },
  );
  return { ...hook, goToWorld };
};

describe('useUniverseDraft', () => {

  it('loads selector summaries and supports searching and creating with those results', async () => {
    const user = userEvent.setup();
    const { listUniverseSummaries } = await vi.importActual('../../services/apiUniverseBuilder.js');
    const goToWorld = vi.fn();
    apiMocks.listUniverseSummaries.mockImplementationOnce(listUniverseSummaries);
    request.mockResolvedValueOnce([
      { id: universe.id, name: universe.name, starterPrompt: universe.starterPrompt },
      { id: 'u2', name: 'Salt Run', starterPrompt: 'Foundry city' },
      { id: 'u3', name: 'Choir Awakens', starterPrompt: 'Empty cathedral' },
    ]);
    function SelectorHarness() {
      const state = useUniverseDraft({ selectedId: universe.id, goToWorld });
      if (state.loading || !state.draftReady) return null;
      return (
        <UniverseSelector
          universes={state.universes}
          selectedId={universe.id}
          value={state.draft.name}
          onChange={(name) => state.updateDraft({ name })}
          onPick={goToWorld}
          onCreate={() => state.handleCreateNamed(state.draft.name)}
        />
      );
    }

    render(<MemoryRouter><SelectorHarness /></MemoryRouter>);
    const input = await screen.findByRole('combobox', { name: 'Universe name' });
    await user.clear(input);
    await user.type(input, 'Salt');
    const results = screen.getByRole('listbox');
    expect(within(results).getByText('Salt Run')).toBeVisible();
    expect(within(results).getByText('Foundry city')).toBeVisible();
    expect(within(results).queryByText('Choir Awakens')).not.toBeInTheDocument();
    expect(request.mock.calls).toEqual([['/universe-builder/summaries', { silent: true }]]);

    await user.clear(input);
    await user.type(input, 'Frost Harbor');
    await user.click(screen.getByText(/Create.*Frost Harbor/));
    expect(apiMocks.createUniverse).toHaveBeenCalledWith(expect.objectContaining({ name: 'Frost Harbor' }), { silent: true });
    expect(goToWorld).toHaveBeenCalledWith('u-new');
  });

  it('refuses saving an outgoing draft while the selected universe is loading or failed, then retries', async () => {
    const { result, rerender } = renderSelectable();
    await waitFor(() => expect(result.current.draft.id).toBe('u1'));
    let failRead;
    apiMocks.getUniverse.mockImplementationOnce(() => new Promise((_resolve, reject) => { failRead = reject; }));
    rerender({ selectedId: 'u2' });
    await act(async () => { await result.current.handleSave(); });
    expect(apiMocks.updateUniverse).not.toHaveBeenCalled();
    await act(async () => failRead(new Error('World unavailable')));
    expect(result.current.draftReadError).toBe('World unavailable');
    await act(async () => { await result.current.handleSave(); });
    expect(apiMocks.updateUniverse).not.toHaveBeenCalled();
    apiMocks.getUniverse.mockResolvedValueOnce(universeTwo);
    act(() => result.current.retryDraft());
    await waitFor(() => expect(result.current.draftReady).toBe(true));
    await act(async () => { await result.current.handleSave(); });
    expect(apiMocks.updateUniverse).toHaveBeenCalledWith('u2', expect.objectContaining({ name: 'Second Universe' }), { silent: true });
  });

  it('does not rebaseline the new universe when an earlier save completes', async () => {
    const { result, rerender } = renderSelectable();
    await waitFor(() => expect(result.current.draftReady).toBe(true));
    let finishSave;
    apiMocks.updateUniverse.mockImplementationOnce(() => new Promise(resolve => { finishSave = resolve; }));
    let pendingSave;
    act(() => { pendingSave = result.current.handleSave(); });
    apiMocks.getUniverse.mockResolvedValueOnce(universeTwo);
    rerender({ selectedId: 'u2' });
    await waitFor(() => expect(result.current.draft.id).toBe('u2'));
    await act(async () => { finishSave({ ...universe, updatedAt: tickServerClock() }); await pendingSave; });
    expect(result.current.draft.name).toBe('Second Universe');
    expect(result.current.isDraftDirty()).toBe(false);
  });

  it('hydrates the selected universe and its run history', async () => {
    const { result } = renderDraft();
    await waitFor(() => expect(result.current.loading).toBe(false));
    await waitFor(() => expect(result.current.draft.id).toBe('u1'));

    expect(result.current.draft.name).toBe('Example Universe');
    expect(result.current.runs).toEqual([{ id: 'run-1' }]);
    expect(result.current.isDraftDirty()).toBe(false);
  });

  describe('run history load state', () => {
    it('reports a failed history read as an error, not an empty history, and retries without touching the draft', async () => {
      apiMocks.listWorldRuns.mockRejectedValueOnce(new Error('boom'));
      const { result } = renderDraft();
      await waitFor(() => expect(result.current.runsStatus).toBe('error'));
      await waitFor(() => expect(result.current.draft.id).toBe('u1'));
      expect(result.current.runs).toEqual([]);

      act(() => result.current.updateDraft({ premise: 'Unsaved premise' }));
      const getCalls = apiMocks.getUniverse.mock.calls.length;
      await act(async () => { result.current.retryRuns(); });
      await waitFor(() => expect(result.current.runsStatus).toBe('ready'));
      expect(result.current.runs).toEqual([{ id: 'run-1' }]);
      expect(result.current.draft.premise).toBe('Unsaved premise');
      expect(apiMocks.getUniverse.mock.calls.length).toBe(getCalls);
    });

    it('keeps same-record rows when a refresh fails', async () => {
      const { result } = renderDraft();
      await waitFor(() => expect(result.current.runsStatus).toBe('ready'));
      apiMocks.listWorldRuns.mockRejectedValueOnce(new Error('boom'));
      await act(async () => { result.current.retryRuns(); });
      await waitFor(() => expect(result.current.runsStatus).toBe('error'));
      expect(result.current.runs).toEqual([{ id: 'run-1' }]);
    });

    it('drops a late history response for a universe that is no longer selected', async () => {
      let resolveOld;
      apiMocks.listWorldRuns.mockImplementation((id) => (id === 'u1'
        ? new Promise((resolve) => { resolveOld = resolve; })
        : Promise.reject(new Error('boom'))));
      const goToWorld = vi.fn();
      const { result, rerender } = renderHook(
        ({ selectedId }) => useUniverseDraft({ selectedId, goToWorld }),
        { initialProps: { selectedId: 'u1' } },
      );
      rerender({ selectedId: 'u2' });
      await waitFor(() => expect(result.current.runsStatus).toBe('error'));
      await act(async () => { resolveOld([{ id: 'stale-run' }]); });
      expect(result.current.runs).toEqual([]);
      expect(result.current.runsStatus).toBe('error');
    });
  });

  // A failed fetch and an empty response must not land in the same state. The refresh()
  // fan-out used to `.catch(() => [])` / `.catch(() => ({}))` every call, so a transient
  // failure was indistinguishable from a real empty answer — and for settings it was
  // actively destructive, since deriving from a `{}` stand-in reset the user's saved
  // image-gen mode and pipeline image config to defaults.
  describe('refresh() failure handling', () => {
    // NOTE: refresh() runs from a mount-only effect, so a rerender() does NOT re-run it.
    // These tests invoke result.current.refresh() directly — otherwise the second load
    // never happens and the assertions pass vacuously against untouched initial state.
    it('keeps the last-known image-gen mode and config when the settings fetch fails', async () => {
      apiMocks.getSettings.mockResolvedValue({ imageGen: { mode: 'local' }, localImageGen: {} });
      const { result } = renderDraft();
      await waitFor(() => expect(result.current.loading).toBe(false));

      const modeBefore = result.current.defaultMode;
      const cfgBefore = result.current.imageCfg;
      const backendsBefore = result.current.availableBackends;
      expect(modeBefore).toBeTruthy();

      // Second load fails. Nothing derived from settings may change.
      apiMocks.getSettings.mockRejectedValueOnce(new Error('network blip'));
      await act(async () => { await result.current.refresh(); });

      expect(result.current.defaultMode).toBe(modeBefore);
      expect(result.current.imageCfg).toEqual(cfgBefore);
      expect(result.current.availableBackends).toEqual(backendsBefore);
    });

    it('keeps the previously loaded providers and image models when their fetches fail', async () => {
      apiMocks.getProviders.mockResolvedValue({
        providers: [{ id: 'p1', name: 'Provider One' }], activeProvider: 'p1',
      });
      apiMocks.listImageModels.mockResolvedValue([{ id: 'm1' }]);
      apiMocks.listLorasFull.mockResolvedValue([{ id: 'l1' }]);
      const { result } = renderDraft();
      await waitFor(() => expect(result.current.providers).toHaveLength(1));

      apiMocks.getProviders.mockRejectedValueOnce(new Error('down'));
      apiMocks.listImageModels.mockRejectedValueOnce(new Error('down'));
      apiMocks.listLorasFull.mockRejectedValueOnce(new Error('down'));
      await act(async () => { await result.current.refresh(); });

      // Not wiped to [] — a failed read is not evidence that nothing is configured.
      expect(result.current.providers).toEqual([{ id: 'p1', name: 'Provider One' }]);
      expect(result.current.activeProviderId).toBe('p1');
      expect(result.current.imageModels).toEqual([{ id: 'm1' }]);
      expect(result.current.availableLoras).toEqual([{ id: 'l1' }]);
    });

    it('still applies a genuinely empty response (empty is not treated as failure)', async () => {
      apiMocks.getProviders.mockResolvedValue({
        providers: [{ id: 'p1', name: 'Provider One' }], activeProvider: 'p1',
      });
      apiMocks.listImageModels.mockResolvedValue([{ id: 'm1' }]);
      const { result } = renderDraft();
      await waitFor(() => expect(result.current.providers).toHaveLength(1));

      apiMocks.getProviders.mockResolvedValueOnce({ providers: [], activeProvider: null });
      apiMocks.listImageModels.mockResolvedValueOnce([]);
      await act(async () => { await result.current.refresh(); });

      expect(result.current.providers).toEqual([]);
      expect(result.current.activeProviderId).toBe(null);
      expect(result.current.imageModels).toEqual([]);
    });
  });

  it('exposes reactive dirtiness for general and pending canon edits, clearing it after save', async () => {
    const { result } = renderDraft();
    await waitFor(() => expect(result.current.draftReady).toBe(true));
    expect(result.current.isDirty).toBe(false);
    act(() => result.current.updateDraft({ premise: 'Changed premise' }));
    expect(result.current.isDirty).toBe(true);
    await act(async () => { await result.current.handleSave(); });
    expect(result.current.isDirty).toBe(false);
    act(() => result.current.setCanonDirty(true));
    expect(result.current.isDirty).toBe(true);
    await act(async () => { await result.current.handleSave(); });
    expect(result.current.isDirty).toBe(false);
  });

  it('saves general draft edits without replacing canon when canon is clean', async () => {
    const { result } = renderDraft();
    await waitFor(() => expect(result.current.draft.id).toBe('u1'));

    act(() => result.current.updateDraft({ premise: 'Changed premise' }));
    expect(result.current.isDraftDirty()).toBe(true);
    await act(async () => { await result.current.handleSave(); });

    const payload = apiMocks.updateUniverse.mock.calls.at(-1)[1];
    expect(payload.premise).toBe('Changed premise');
    expect(payload).not.toHaveProperty('characters');
    expect(result.current.isDraftDirty()).toBe(false);
  });

  it('Save on an existing universe asks the server to replace categories so removed buckets stay deleted', async () => {
    const { result } = renderDraft();
    await waitFor(() => expect(result.current.draft.id).toBe('u1'));

    act(() => result.current.updateDraft({ premise: 'Changed premise' }));
    await act(async () => { await result.current.handleSave(); });

    expect(apiMocks.updateUniverse.mock.calls.at(-1)[1]).toMatchObject({ replaceCategories: true });
  });

  it('marks the draft dirty when the factual toggle flips and ships it with Save', async () => {
    // The regression: omitting `factual` from universeDraftSnapshot leaves the
    // draft looking clean after the toggle, so Save is a no-op and the world
    // silently stays fiction.
    const { result } = renderDraft();
    await waitFor(() => expect(result.current.draft.id).toBe('u1'));
    expect(result.current.draft.factual).toBe(false);

    act(() => result.current.updateDraft({ factual: true }));
    expect(result.current.isDraftDirty()).toBe(true);
    await act(async () => { await result.current.handleSave(); });
    expect(apiMocks.updateUniverse.mock.calls.at(-1)[1].factual).toBe(true);

    act(() => result.current.updateDraft({ factual: false }));
    await act(async () => { await result.current.handleSave(); });
    expect(apiMocks.updateUniverse.mock.calls.at(-1)[1].factual).toBe(false);
  });

  describe('flushDraftIfDirty', () => {
    it('reports success without saving when the draft is clean', async () => {
      const { result } = renderDraft();
      await waitFor(() => expect(result.current.draft.id).toBe('u1'));

      let flushed;
      await act(async () => { flushed = await result.current.flushDraftIfDirty(); });

      expect(flushed).toBe(true);
      expect(apiMocks.updateUniverse).not.toHaveBeenCalled();
    });

    it('saves a dirty draft first so the server acts on what the user sees', async () => {
      const { result } = renderDraft();
      await waitFor(() => expect(result.current.draft.id).toBe('u1'));
      act(() => result.current.updateDraft({ premise: 'Pre-flight premise' }));

      let flushed;
      await act(async () => { flushed = await result.current.flushDraftIfDirty(); });

      expect(flushed).toBe(true);
      expect(apiMocks.updateUniverse.mock.calls.at(-1)[1].premise).toBe('Pre-flight premise');
      expect(result.current.isDraftDirty()).toBe(false);
    });

    it('reports failure when the preflight save fails, so the caller aborts', async () => {
      const { result } = renderDraft();
      await waitFor(() => expect(result.current.draft.id).toBe('u1'));
      act(() => result.current.updateDraft({ premise: 'Doomed premise' }));
      apiMocks.updateUniverse.mockRejectedValueOnce(new Error('disk full'));

      let flushed;
      await act(async () => { flushed = await result.current.flushDraftIfDirty(); });

      expect(flushed).toBe(false);
      expect(toastMock.error).toHaveBeenCalledWith('Save failed: disk full');
    });
  });

  describe('handleCanonChange', () => {
    it('adopts the canon editor\'s arrays wholesale when nothing is pending', async () => {
      const { result } = renderDraft();
      await waitFor(() => expect(result.current.draft.id).toBe('u1'));

      act(() => result.current.handleCanonChange({
        characters: [{ name: 'Editor Character' }],
        places: [{ name: 'Editor Place' }],
        objects: [],
        updatedAt: '2026-02-02T00:00:00.000Z',
      }));

      expect(result.current.draft.characters).toEqual([{ name: 'Editor Character' }]);
      expect(result.current.draft.places).toEqual([{ name: 'Editor Place' }]);
      expect(result.current.draft.objects).toEqual([]);
      expect(result.current.draft.updatedAt).toBe('2026-02-02T00:00:00.000Z');
    });

    it('preserves unsaved additions when canon is dirty', async () => {
      const { result } = renderDraft();
      await waitFor(() => expect(result.current.draft.id).toBe('u1'));
      act(() => {
        result.current.setCanonDirty(true);
        result.current.pendingCanonAdditionsRef.current.characters = [{ name: 'Pending Character' }];
      });

      act(() => result.current.handleCanonChange({
        characters: [{ name: 'Editor Character' }],
        places: [],
        objects: [],
        updatedAt: '2026-02-02T00:00:00.000Z',
      }));

      // The editor's list wins on collision; the not-yet-saved addition is
      // appended rather than dropped on the floor.
      expect(result.current.draft.characters.map((entry) => entry.name))
        .toEqual(['Editor Character', 'Pending Character']);
    });

    it('ignores a null payload', async () => {
      const { result } = renderDraft();
      await waitFor(() => expect(result.current.draft.id).toBe('u1'));

      act(() => result.current.handleCanonChange(null));

      expect(result.current.draft.characters).toEqual([{ name: 'Stale Draft Character' }]);
    });
  });

  // ---- Create-a-second-universe from the name field (#3290) ----

  describe('handleCreateNamed', () => {
    it('creates a blank universe alongside the selected one and navigates to it', async () => {
      const { result, goToWorld } = renderDraft();
      await waitFor(() => expect(result.current.draft.id).toBe('u1'));

      await act(async () => { await result.current.handleCreateNamed('  Spin-off World  '); });

      // A named-create is deliberately EMPTY apart from the name — it must not
      // carry the currently open universe's bible over to the new record.
      expect(apiMocks.createUniverse).toHaveBeenCalledWith({
        name: 'Spin-off World',
        starterPrompt: '',
        logline: '',
        premise: '',
        styleNotes: '',
        factual: false,
        moodBoardId: null,
        categories: seededCategories(),
        compositeSheets: [],
        influences: { embrace: [], avoid: [] },
        styleReferences: [],
        visualProfile: null,
        locked: {},
        llm: { provider: null, model: null },
      }, { silent: true });
      expect(apiMocks.updateUniverse).not.toHaveBeenCalled();
      expect(result.current.universes[0].id).toBe('u-new');
      expect(goToWorld).toHaveBeenCalledWith('u-new');
      expect(toastMock.success).toHaveBeenCalledWith('World created');
    });

    it('rejects an all-whitespace name before touching the server', async () => {
      const { result } = renderDraft();
      await waitFor(() => expect(result.current.draft.id).toBe('u1'));

      await act(async () => { await result.current.handleCreateNamed('   '); });

      expect(toastMock.error).toHaveBeenCalledWith('Name is required');
      expect(apiMocks.createUniverse).not.toHaveBeenCalled();
    });

    it('falls through to the normal Save on an unsaved universe', async () => {
      const { result, goToWorld } = renderUnsaved();
      await waitFor(() => expect(result.current.loading).toBe(false));
      act(() => result.current.updateDraft({ name: 'Fresh World', premise: 'Typed premise' }));

      await act(async () => { await result.current.handleCreateNamed('Fresh World'); });

      // handleSave's payload, not the blank-draft one — the premise the user
      // already typed has to survive the create.
      const payload = apiMocks.createUniverse.mock.calls.at(-1)[0];
      expect(payload).toMatchObject({ name: 'Fresh World', premise: 'Typed premise' });
      expect(payload.characters).toEqual([]);
      expect(goToWorld).toHaveBeenCalledWith('u-new');
    });

    it('surfaces a failed create and stays on the current universe', async () => {
      const { result, goToWorld } = renderDraft();
      await waitFor(() => expect(result.current.draft.id).toBe('u1'));
      apiMocks.createUniverse.mockRejectedValueOnce(new Error('name taken'));

      await act(async () => { await result.current.handleCreateNamed('Spin-off World'); });

      expect(toastMock.error).toHaveBeenCalledWith('Create failed: name taken');
      expect(result.current.universes).toEqual([universe]);
      expect(result.current.saving).toBe(false);
      expect(goToWorld).not.toHaveBeenCalled();
    });
  });

});

// The universe's own backend pin (Render tab → "This universe's default") has to
// reach the per-entry render config, not just the batch form: the cast / places /
// objects rows POST `/api/image-gen/generate` with an EXPLICIT `mode` taken from
// `imageCfg`, and an explicit mode outranks the record pin on the server ladder.
// Before this, an agy-pinned universe rendered its cast on the install default.
describe('imageCfg — universe render pin', () => {
  const CLOUD_ON = { codex: { enabled: true }, agy: { enabled: true } };

  it('folds the universe pin over the install-wide settings default', async () => {
    apiMocks.getSettings.mockResolvedValue({ imageGen: CLOUD_ON });
    apiMocks.listUniverseSummaries.mockResolvedValue([{ ...universe, imageMode: 'agy' }]);
    apiMocks.getUniverse.mockResolvedValue({ ...universe, imageMode: 'agy' });
    const { result } = renderDraft();
    // readPipelineImageSettings prefers codex when it's enabled, so 'agy' can
    // only come from the record pin.
    await waitFor(() => expect(result.current.imageCfg.mode).toBe('agy'));
  });

  it('keeps the install-wide default for an unpinned universe', async () => {
    apiMocks.getSettings.mockResolvedValue({ imageGen: CLOUD_ON });
    const { result } = renderDraft();
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.imageCfg.mode).toBe('codex');
  });

  // The batch form's default mode and the per-entry cfg must agree — they are
  // the same ladder, and a page that renders its cast on agy while its batch
  // form says codex is the inconsistency this whole change is about.
  it('resolves the batch form default mode through the same ladder', async () => {
    apiMocks.getSettings.mockResolvedValue({ imageGen: { mode: 'codex', ...CLOUD_ON } });
    apiMocks.listUniverseSummaries.mockResolvedValue([{ ...universe, imageMode: 'agy' }]);
    apiMocks.getUniverse.mockResolvedValue({ ...universe, imageMode: 'agy' });
    const { result } = renderDraft();
    await waitFor(() => expect(result.current.effectiveDefaultMode).toBe('agy'));
    expect(result.current.imageCfg.mode).toBe('agy');
  });

  it('ignores a pin whose backend this install no longer has enabled', async () => {
    apiMocks.getSettings.mockResolvedValue({ imageGen: { codex: { enabled: true } } });
    apiMocks.listUniverseSummaries.mockResolvedValue([{ ...universe, imageMode: 'agy' }]);
    apiMocks.getUniverse.mockResolvedValue({ ...universe, imageMode: 'agy' });
    const { result } = renderDraft();
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.imageCfg.mode).toBe('codex');
  });

  // The rung between the record pin and the install default. Batch renders and
  // character sheets already resolved it server-side, so omitting it here made
  // two surfaces on one page disagree about the backend.
  it("falls through an unpinned universe to the Universe Bible renderDefaults pin", async () => {
    apiMocks.getSettings.mockResolvedValue({
      imageGen: CLOUD_ON,
      renderDefaults: { 'universe-bible': { imageMode: 'agy', imageModel: 'gemini-3.5-pro' } },
    });
    const { result } = renderDraft();
    await waitFor(() => expect(result.current.imageCfg.mode).toBe('agy'));
    expect(result.current.imageCfg.cloudModel).toBe('gemini-3.5-pro');
    // The batch form's default mode runs the same ladder.
    expect(result.current.effectiveDefaultMode).toBe('agy');
  });
});

it('keeps the new universe setup failure distinct and recovers on retry', async () => {
  apiMocks.getSettings.mockRejectedValueOnce(new Error('Settings unavailable'));
  const { result } = renderHook(() => useUniverseDraft({ selectedId: null, goToWorld: vi.fn() }));
  await waitFor(() => expect(result.current.setupFailed).toBe(true));
  expect(apiMocks.getSettings).toHaveBeenLastCalledWith({ silent: true });
  await act(async () => { await result.current.refresh(); });
  expect(result.current.setupFailed).toBe(false);
  expect(result.current.universes).toEqual([universe]);
});
