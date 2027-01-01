import { apiMocks, toastMock, universe, renderDraft, universeTwo, renderSelectable, useUniverseDraft } from './useUniverseDraft.testFixtures.jsx';
import useLockedEntryList from './useLockedEntryList.js';

import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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

describe('useUniverseDraft', () => {

  // The render flow keys its per-row pending-job map on the id the SERVER
  // stamped onto `entryJobs`. A board or variation created in this session has
  // no id until a save mints one, so without adopting it the row can never match
  // its own job — no spinner, no thumbnail until reload, and a pending entry
  // with no consumer to clear it.
  describe('adopting server-minted entry ids on save', () => {
    it('backfills ids onto sheets and variations the save created', async () => {
      const { result } = renderDraft();
      await waitFor(() => expect(result.current.draft.id).toBe('u1'));

      act(() => {
        result.current.updateCompositeSheets([{ kind: 'reference_sheet', label: 'New board', prompt: 'p', locked: true }]);
        result.current.updateCategory('heroes', [{ label: 'New hero', prompt: 'p' }]);
      });
      // The server sanitizer mints ids for both id-less entries.
      apiMocks.updateUniverse.mockImplementationOnce(async (id, payload) => ({
        ...universe,
        id,
        compositeSheets: payload.compositeSheets.map((s) => ({ ...s, id: 'sheet-minted' })),
        categories: {
          heroes: { ...payload.categories.heroes, variations: [{ ...payload.categories.heroes.variations[0], id: 'var-minted' }] },
        },
        updatedAt: tickServerClock(),
      }));
      await act(async () => { await result.current.handleSave(); });

      expect(result.current.draft.compositeSheets[0].id).toBe('sheet-minted');
      expect(result.current.draft.categories.heroes.variations[0].id).toBe('var-minted');
      // Adopting the ids is not a user edit — the page must not read as dirty.
      expect(result.current.isDraftDirty()).toBe(false);
    });

    // The sanitizer echoes back any id the payload carried, so a row whose id the
    // server confirms must keep it — re-keying it would strand an in-flight job.
    it('keeps an id the saved record confirms', async () => {
      const { result } = renderDraft();
      await waitFor(() => expect(result.current.draft.id).toBe('u1'));

      act(() => {
        result.current.updateCompositeSheets([{ id: 'mine', kind: 'reference_sheet', label: 'Board', prompt: 'p', locked: true }]);
      });
      await act(async () => { await result.current.handleSave(); });

      expect(result.current.draft.compositeSheets[0].id).toBe('mine');
      expect(result.current.isDraftDirty()).toBe(false);
    });

    // The legacy shape: entries written before ids were persisted get a fresh
    // uuid minted on every read, so this draft's copy is transient. POST /render
    // persists a real set before queueing jobs against it — syncEntryIdsFromServer
    // is what re-points the rows at those ids.
    it('replaces transient ids with the persisted ones after a render migration', async () => {
      apiMocks.getUniverse.mockResolvedValue({
        ...universe,
        compositeSheets: [{ id: 'transient-1', kind: 'reference_sheet', label: 'Legacy board', prompt: 'p', locked: true }],
      });
      const { result } = renderDraft();
      await waitFor(() => expect(result.current.draft.compositeSheets[0]?.id).toBe('transient-1'));
      expect(result.current.isDraftDirty()).toBe(false);

      apiMocks.getUniverse.mockResolvedValueOnce({
        ...universe,
        compositeSheets: [{ id: 'persisted-1', kind: 'reference_sheet', label: 'Legacy board', prompt: 'p', locked: true }],
      });
      await act(async () => { await result.current.syncEntryIdsFromServer(); });

      expect(result.current.draft.compositeSheets[0].id).toBe('persisted-1');
      // Re-pointing an id is not a user edit.
      expect(result.current.isDraftDirty()).toBe(false);
    });
  });

  describe('preserving active inline edits across handleSave refreshed fields', () => {
    it('keeps composite board inline edit open when handleSave refreshes an unchanged legacy board with its persisted id and server metadata', async () => {
      const legacyBoard = {
        id: 'transient-1',
        kind: 'reference_sheet',
        label: 'Legacy board',
        prompt: 'Original prompt',
        locked: true,
      };
      apiMocks.getUniverse.mockResolvedValue({
        ...universe,
        compositeSheets: [legacyBoard],
      });

      const { result } = renderHook(() => {
        const world = useUniverseDraft({ selectedId: 'u1', goToWorld: vi.fn() });
        const sheets = useLockedEntryList({
          entries: world.draft.compositeSheets,
          onChange: world.updateCompositeSheets,
          promptLimit: 4000,
        });
        return { world, sheets };
      });

      await waitFor(() => expect(result.current.world.draft.compositeSheets[0]?.id).toBe('transient-1'));

      act(() => {
        result.current.sheets.startEdit(0);
        result.current.sheets.setEditPrompt('Unsaved inline board prompt');
        // Edit an unrelated world field so compositeSheets is unchanged in the
        // submitted payload and therefore refreshed from `stored` on save.
        result.current.world.updateDraft({ premise: 'Updated world premise' });
      });

      expect(result.current.sheets.editIdx).toBe(0);

      apiMocks.updateUniverse.mockImplementationOnce(async (id, payload) => ({
        ...universe,
        id,
        ...payload,
        compositeSheets: [{
          id: 'persisted-1',
          kind: 'reference_sheet',
          label: 'Legacy board',
          prompt: 'Original prompt',
          locked: true,
          imageRefs: ['board-render.png'],
        }],
        updatedAt: tickServerClock(),
      }));

      await act(async () => { await result.current.world.handleSave(); });

      expect(result.current.world.draft.compositeSheets[0]).toEqual({
        id: 'persisted-1',
        kind: 'reference_sheet',
        label: 'Legacy board',
        prompt: 'Original prompt',
        locked: true,
        imageRefs: ['board-render.png'],
      });
      expect(result.current.world.isDraftDirty()).toBe(false);
      expect(result.current.sheets.editIdx).toBe(0);
      expect(result.current.sheets.editPrompt).toBe('Unsaved inline board prompt');

      act(() => { result.current.sheets.saveEdit(); });

      expect(result.current.sheets.editIdx).toBeNull();
      expect(result.current.world.draft.compositeSheets[0]).toEqual({
        id: 'persisted-1',
        kind: 'reference_sheet',
        label: 'Legacy board',
        prompt: 'Unsaved inline board prompt',
        locked: true,
        imageRefs: ['board-render.png'],
      });
    });

    it('keeps category variation inline edit open when handleSave refreshes unchanged categories with persisted ids and server metadata', async () => {
      const legacyVariation = {
        id: 'transient-var-1',
        label: 'Hero',
        prompt: 'Original hero prompt',
        locked: true,
      };
      apiMocks.getUniverse.mockResolvedValue({
        ...universe,
        categories: {
          heroes: { kind: 'characters', variations: [legacyVariation] },
        },
      });

      const { result } = renderHook(() => {
        const world = useUniverseDraft({ selectedId: 'u1', goToWorld: vi.fn() });
        const variations = useLockedEntryList({
          entries: world.draft.categories?.heroes?.variations || [],
          onChange: (next) => world.updateCategory('heroes', next),
          promptLimit: 4000,
        });
        return { world, variations };
      });

      await waitFor(() => expect(result.current.world.draft.categories?.heroes?.variations?.[0]?.id).toBe('transient-var-1'));

      act(() => {
        result.current.variations.startEdit(0);
        result.current.variations.setEditPrompt('Unsaved inline hero prompt');
        result.current.world.updateDraft({ premise: 'Updated world premise' });
      });

      expect(result.current.variations.editIdx).toBe(0);

      apiMocks.updateUniverse.mockImplementationOnce(async (id, payload) => ({
        ...universe,
        id,
        ...payload,
        categories: {
          heroes: {
            kind: 'characters',
            variations: [
              {
                id: 'persisted-var-1',
                label: 'Hero',
                prompt: 'Original hero prompt',
                locked: true,
                imageRefs: ['hero-render.png'],
              },
              {
                id: 'server-var-2',
                label: 'Sidekick',
                prompt: 'Server-added sidekick',
                locked: true,
              },
            ],
          },
        },
        updatedAt: tickServerClock(),
      }));

      await act(async () => { await result.current.world.handleSave(); });

      expect(result.current.world.draft.categories.heroes.variations).toEqual([
        {
          id: 'persisted-var-1',
          label: 'Hero',
          prompt: 'Original hero prompt',
          locked: true,
          imageRefs: ['hero-render.png'],
        },
        {
          id: 'server-var-2',
          label: 'Sidekick',
          prompt: 'Server-added sidekick',
          locked: true,
        },
      ]);
      expect(result.current.world.isDraftDirty()).toBe(false);
      expect(result.current.variations.editIdx).toBe(0);
      expect(result.current.variations.editPrompt).toBe('Unsaved inline hero prompt');

      act(() => { result.current.variations.saveEdit(); });

      expect(result.current.variations.editIdx).toBeNull();
      expect(result.current.world.draft.categories.heroes.variations[0]).toEqual({
        id: 'persisted-var-1',
        label: 'Hero',
        prompt: 'Unsaved inline hero prompt',
        locked: true,
        imageRefs: ['hero-render.png'],
      });
      expect(result.current.world.draft.categories.heroes.variations[1].id).toBe('server-var-2');
    });

    it('closes active edit cleanly when handleSave refreshes a deleted board with a surviving duplicate-label sibling', async () => {
      apiMocks.getUniverse.mockResolvedValue({
        ...universe,
        compositeSheets: [
          { id: 'real-1', kind: 'reference_sheet', label: 'Dup', prompt: 'Prompt A', locked: true },
          { id: 'real-2', kind: 'reference_sheet', label: 'Dup', prompt: 'Prompt B', locked: true },
        ],
      });

      const { result } = renderHook(() => {
        const world = useUniverseDraft({ selectedId: 'u1', goToWorld: vi.fn() });
        const sheets = useLockedEntryList({
          entries: world.draft.compositeSheets,
          onChange: world.updateCompositeSheets,
          promptLimit: 4000,
        });
        return { world, sheets };
      });

      await waitFor(() => expect(result.current.world.draft.compositeSheets).toHaveLength(2));

      act(() => {
        result.current.sheets.startEdit(0);
        result.current.sheets.setEditPrompt('Edited A');
        result.current.world.updateDraft({ premise: 'Updated premise' });
      });

      // Another tab deleted `real-1`, leaving only sibling `real-2` with the same label.
      apiMocks.updateUniverse.mockImplementationOnce(async (id, payload) => ({
        ...universe,
        id,
        ...payload,
        compositeSheets: [
          { id: 'real-2', kind: 'reference_sheet', label: 'Dup', prompt: 'Prompt B', locked: true },
        ],
        updatedAt: tickServerClock(),
      }));

      await act(async () => { await result.current.world.handleSave(); });

      expect(result.current.world.draft.compositeSheets.map((s) => s.id)).toEqual(['real-2']);
      expect(result.current.sheets.editIdx).toBeNull();
    });

    it('closes active edit cleanly when handleSave refreshes ambiguous duplicate-label entries', async () => {
      apiMocks.getUniverse.mockResolvedValue({
        ...universe,
        categories: {
          heroes: {
            kind: 'characters',
            variations: [
              { id: 'transient-1', label: 'Dup', prompt: 'Prompt A', locked: true },
              { id: 'transient-2', label: 'Dup', prompt: 'Prompt B', locked: true },
            ],
          },
        },
      });

      const { result } = renderHook(() => {
        const world = useUniverseDraft({ selectedId: 'u1', goToWorld: vi.fn() });
        const variations = useLockedEntryList({
          entries: world.draft.categories?.heroes?.variations || [],
          onChange: (next) => world.updateCategory('heroes', next),
          promptLimit: 4000,
        });
        return { world, variations };
      });

      await waitFor(() => expect(result.current.world.draft.categories?.heroes?.variations).toHaveLength(2));

      act(() => {
        result.current.variations.startEdit(0);
        result.current.variations.setEditPrompt('Edited A');
        result.current.world.updateDraft({ premise: 'Updated premise' });
      });

      // Ambiguous: two unmatched local entries share label 'Dup', while the
      // server returns only one persisted entry with that label.
      apiMocks.updateUniverse.mockImplementationOnce(async (id, payload) => ({
        ...universe,
        id,
        ...payload,
        categories: {
          heroes: {
            kind: 'characters',
            variations: [
              { id: 'persisted-2', label: 'Dup', prompt: 'Prompt B', locked: true },
            ],
          },
        },
        updatedAt: tickServerClock(),
      }));

      await act(async () => { await result.current.world.handleSave(); });

      expect(result.current.world.draft.categories.heroes.variations.map((v) => v.id)).toEqual(['persisted-2']);
      expect(result.current.variations.editIdx).toBeNull();
    });

    it('closes active edit cleanly and never overwrites a deleted-and-recreated same-label board with incompatible kind and prompt', async () => {
      apiMocks.getUniverse.mockResolvedValue({
        ...universe,
        compositeSheets: [
          {
            id: 'sheet-original',
            kind: 'reference_sheet',
            label: 'Cast',
            prompt: 'Old character reference',
            locked: true,
          },
        ],
      });

      const { result } = renderHook(() => {
        const world = useUniverseDraft({ selectedId: 'u1', goToWorld: vi.fn() });
        const sheets = useLockedEntryList({
          entries: world.draft.compositeSheets,
          onChange: world.updateCompositeSheets,
          promptLimit: 4000,
        });
        return { world, sheets };
      });

      await waitFor(() => expect(result.current.world.draft.compositeSheets[0]?.id).toBe('sheet-original'));

      act(() => {
        result.current.sheets.startEdit(0);
        result.current.sheets.setEditPrompt('Edited old character reference');
        result.current.world.updateDraft({ premise: 'Updated world premise' });
      });

      expect(result.current.sheets.editIdx).toBe(0);

      // Another tab deleted `sheet-original` and created a new poster with the same label.
      const replacementBoard = {
        id: 'sheet-replacement',
        kind: 'world_pitch_poster',
        label: 'Cast',
        prompt: 'New pitch poster',
        locked: true,
      };
      apiMocks.updateUniverse.mockImplementationOnce(async (id, payload) => ({
        ...universe,
        id,
        ...payload,
        compositeSheets: [replacementBoard],
        updatedAt: tickServerClock(),
      }));

      await act(async () => { await result.current.world.handleSave(); });

      expect(result.current.world.draft.compositeSheets).toEqual([replacementBoard]);
      expect(result.current.sheets.editIdx).toBeNull();

      // Calling saveEdit after the replacement must be a no-op and never overwrite the new poster.
      act(() => { result.current.sheets.saveEdit(); });
      expect(result.current.world.draft.compositeSheets).toEqual([replacementBoard]);
    });

    it('closes active edit cleanly and never overwrites a deleted-and-recreated same-label variation with a different prompt', async () => {
      apiMocks.getUniverse.mockResolvedValue({
        ...universe,
        categories: {
          heroes: {
            kind: 'characters',
            variations: [
              {
                id: 'var-original',
                label: 'Hero',
                prompt: 'Old hero prompt',
                locked: true,
              },
            ],
          },
        },
      });

      const { result } = renderHook(() => {
        const world = useUniverseDraft({ selectedId: 'u1', goToWorld: vi.fn() });
        const variations = useLockedEntryList({
          entries: world.draft.categories?.heroes?.variations || [],
          onChange: (next) => world.updateCategory('heroes', next),
          promptLimit: 4000,
        });
        return { world, variations };
      });

      await waitFor(() => expect(result.current.world.draft.categories?.heroes?.variations?.[0]?.id).toBe('var-original'));

      act(() => {
        result.current.variations.startEdit(0);
        result.current.variations.setEditPrompt('Edited old hero prompt');
        result.current.world.updateDraft({ premise: 'Updated world premise' });
      });

      expect(result.current.variations.editIdx).toBe(0);

      // Another tab deleted `var-original` and created a new variation with the same label.
      const replacementVariation = {
        id: 'var-replacement',
        label: 'Hero',
        prompt: 'New hero prompt',
        locked: true,
      };
      apiMocks.updateUniverse.mockImplementationOnce(async (id, payload) => ({
        ...universe,
        id,
        ...payload,
        categories: {
          heroes: {
            kind: 'characters',
            variations: [replacementVariation],
          },
        },
        updatedAt: tickServerClock(),
      }));

      await act(async () => { await result.current.world.handleSave(); });

      expect(result.current.world.draft.categories.heroes.variations).toEqual([replacementVariation]);
      expect(result.current.variations.editIdx).toBeNull();

      act(() => { result.current.variations.saveEdit(); });
      expect(result.current.world.draft.categories.heroes.variations).toEqual([replacementVariation]);
    });
  });

  it('merges only pending canon additions onto a fresh server snapshot', async () => {
    const { result } = renderDraft();
    await waitFor(() => expect(result.current.draft.id).toBe('u1'));
    apiMocks.getUniverse.mockResolvedValueOnce({
      ...universe,
      characters: [{ name: 'Server Character' }],
    });

    act(() => {
      result.current.setCanonDirty(true);
      result.current.pendingCanonAdditionsRef.current.characters = [{ name: 'New Character' }];
    });
    await act(async () => { await result.current.handleSave(); });

    const payload = apiMocks.updateUniverse.mock.calls.at(-1)[1];
    expect(payload.characters.map((entry) => entry.name)).toEqual([
      'Server Character',
      'New Character',
    ]);
    expect(payload.characters).not.toContainEqual({ name: 'Stale Draft Character' });
  });

  // ---- Art style references (#3109) ----
  //
  // These now assert the DELTA contract: each mutation sends only the change
  // and the server applies it to the freshest persisted list inside the
  // universe record's write queue. That removes the client-side base array
  // whose staleness the previous six review-driven fixes were guarding —
  // sequential-remove ordering, add/remove interleaving, cross-universe
  // corruption, and the A→B→A round trip are all structurally impossible when
  // the client never holds the array. What remains worth pinning is the
  // request SHAPE, the display-side reconciliation (which universe's draft a
  // response is allowed to touch), and the one race the server can't see: a
  // hydration GET that raced a mutation and may carry a pre-write body.

  it('adds a reference and adopted guidance in one request, without clearing unrelated dirty edits', async () => {
    const { result } = renderDraft();
    await waitFor(() => expect(result.current.draft.id).toBe('u1'));
    act(() => result.current.updateDraft({ premise: 'Unsaved concurrent premise' }));

    const reference = {
      id: 'style-ref-1',
      title: 'Ink wash',
      prompt: 'Granular ink wash',
      imageRefs: ['reference.png'],
    };
    await act(async () => {
      await result.current.persistStyleReference({
        reference,
        proposed: {
          styleNotes: 'Tactile and muted',
          influences: { embrace: ['ink wash'], avoid: ['gloss'] },
        },
        adopt: true,
      });
    });

    // The request carries the ADDITION plus the guidance the same write
    // adopts — never a whole-array replace.
    expect(apiMocks.addUniverseStyleReference).toHaveBeenCalledWith('u1', {
      reference,
      adopt: {
        styleNotes: 'Tactile and muted',
        influences: { embrace: ['ink wash'], avoid: ['gloss'] },
      },
    }, { silent: true });
    expect(result.current.draft).toMatchObject({
      premise: 'Unsaved concurrent premise',
      styleNotes: 'Tactile and muted',
      styleReferences: [reference],
    });
    expect(result.current.isDraftDirty()).toBe(true);
  });

  it('adds a reference without adopting guidance when the user declines the style guide', async () => {
    const { result } = renderDraft();
    await waitFor(() => expect(result.current.draft.id).toBe('u1'));

    const reference = { id: 'style-ref-1', title: 'Ink wash', prompt: 'wash', imageRefs: ['a.png'] };
    await act(async () => {
      await result.current.persistStyleReference({
        reference,
        proposed: { styleNotes: 'Ignored', influences: { embrace: ['ignored'], avoid: [] } },
        adopt: false,
      });
    });

    // No `adopt` key at all — a reference-only add must not carry style
    // guidance the user explicitly declined.
    expect(apiMocks.addUniverseStyleReference).toHaveBeenCalledWith(
      'u1',
      { reference, adopt: undefined },
      { silent: true },
    );
    expect(result.current.draft.styleNotes).toBe('');
  });

  it('removes one reference by id rather than patching the surviving list', async () => {
    const reference = { id: 'style-ref-1', title: 'Ink wash', prompt: 'wash', imageRefs: ['a.png'] };
    serverReferences.set('u1', [reference]);
    apiMocks.getUniverse.mockResolvedValueOnce({ ...universe, styleReferences: [reference] });
    const { result } = renderDraft();
    await waitFor(() => expect(result.current.draft.styleReferences).toEqual([reference]));

    await act(async () => { await result.current.removeStyleReference(reference.id); });
    expect(apiMocks.removeUniverseStyleReference).toHaveBeenCalledWith('u1', reference.id, { silent: true });
    expect(result.current.draft.styleReferences).toEqual([]);
  });

  it('removes both references when two removals fire before either request resolves', async () => {
    const refA = { id: 'style-ref-a', title: 'Ref A', prompt: 'moody', imageRefs: ['a.png'] };
    const refB = { id: 'style-ref-b', title: 'Ref B', prompt: 'bright', imageRefs: ['b.png'] };
    serverReferences.set('u1', [refA, refB]);
    apiMocks.getUniverse.mockResolvedValueOnce({ ...universe, styleReferences: [refA, refB] });
    const { result } = renderDraft();
    await waitFor(() => expect(result.current.draft.styleReferences).toEqual([refA, refB]));

    // No client-side queue serializes these anymore — each request names only
    // the id it removes, so whichever order the server applies them in, both
    // removals survive. (Previously each had to carry the surviving array,
    // which is what made ordering load-bearing.)
    await act(async () => {
      await Promise.all([
        result.current.removeStyleReference(refA.id),
        result.current.removeStyleReference(refB.id),
      ]);
    });

    expect(apiMocks.removeUniverseStyleReference.mock.calls.map((call) => call[1]))
      .toEqual([refA.id, refB.id]);
    expect(serverRefsFor('u1')).toEqual([]);
    expect(result.current.draft.styleReferences).toEqual([]);
  });

  it('does not let an in-flight mutation for one universe touch a different, now-selected universe', async () => {
    const refB2 = { id: 'style-ref-b2', title: 'Ref B2', prompt: 'b2', imageRefs: ['b2.png'] };
    const universeTwoWithRef = { ...universeTwo, styleReferences: [refB2] };
    apiMocks.getUniverse.mockImplementation(async (id) => (id === 'u2' ? universeTwoWithRef : universe));

    const { result, rerender } = renderSelectable();
    await waitFor(() => expect(result.current.draft.id).toBe('u1'));

    // Start an add for u1 and hold its response open — simulates the user
    // switching universes before it resolves.
    let resolveU1Add;
    apiMocks.addUniverseStyleReference.mockImplementationOnce(
      () => new Promise((resolve) => { resolveU1Add = resolve; }),
    );
    const referenceForU1 = { id: 'style-ref-stale', title: 'Stale', prompt: 'stale', imageRefs: ['stale.png'] };
    const staleSave = result.current.persistStyleReference({ reference: referenceForU1, adopt: false });

    await act(async () => { rerender({ selectedId: 'u2' }); });
    await waitFor(() => expect(result.current.draft.id).toBe('u2'));
    expect(result.current.draft.styleReferences).toEqual([refB2]);

    await act(async () => {
      resolveU1Add({ ...universe, styleReferences: [referenceForU1] });
      await staleSave;
    });

    // u2's displayed draft is untouched by u1's now-resolved response.
    expect(result.current.draft.id).toBe('u2');
    expect(result.current.draft.styleReferences).toEqual([refB2]);

    // And a removal on u2 targets u2's own reference — no cross-universe leak.
    await act(async () => { await result.current.removeStyleReference(refB2.id); });
    expect(apiMocks.removeUniverseStyleReference).toHaveBeenLastCalledWith('u2', refB2.id, { silent: true });
  });

  it('re-reads instead of applying a hydration GET that raced a mutation (would blank the new reference)', async () => {
    const refA = { id: 'style-ref-a', title: 'Ref A', prompt: 'a', imageRefs: ['a.png'] };
    const refX = { id: 'style-ref-x', title: 'Ref X', prompt: 'x', imageRefs: ['x.png'] };
    serverReferences.set('u1', [refA]);
    // The re-hydration fetch on the return to u1 is held open so it can resolve
    // AFTER the mutation, carrying the PRE-mutation body the server would have
    // returned had it read before the add landed. The client can't tell that
    // from the response alone — hence the re-read.
    let serverStyleNotes = '';
    let serverUpdatedAt = universe.updatedAt;
    let u1Fetches = 0;
    let resolveU1Hydration;
    apiMocks.getUniverse.mockImplementation(async (id) => {
      if (id === 'u2') return universeTwo;
      u1Fetches += 1;
      if (u1Fetches === 2) return new Promise((resolve) => { resolveU1Hydration = resolve; });
      return {
        ...universe,
        styleReferences: serverRefsFor('u1'),
        styleNotes: serverStyleNotes,
        updatedAt: serverUpdatedAt,
      };
    });

    const { result, rerender } = renderSelectable();
    await waitFor(() => expect(result.current.draft.styleReferences).toEqual([refA]));

    let resolveU1Add;
    apiMocks.addUniverseStyleReference.mockImplementationOnce(
      () => new Promise((resolve) => { resolveU1Add = resolve; }),
    );
    const pendingAdd = result.current.persistStyleReference({
      reference: refX,
      proposed: { styleNotes: 'Adopted notes', influences: { embrace: ['ink'], avoid: [] } },
      adopt: true,
    });

    // u1 -> u2 -> u1; the return issues re-hydration GET G, held pending.
    await act(async () => { rerender({ selectedId: 'u2' }); });
    await waitFor(() => expect(result.current.draft.id).toBe('u2'));
    await act(async () => { rerender({ selectedId: 'u1' }); });
    await waitFor(() => expect(resolveU1Hydration).toBeTypeOf('function'));

    // The add resolves first — the reordering this guard exists for. It advances
    // the server clock, which is what makes G's older body detectable.
    const addUpdatedAt = tickServerClock();
    await act(async () => {
      serverReferences.set('u1', [refA, refX]);
      serverStyleNotes = 'Adopted notes';
      serverUpdatedAt = addUpdatedAt;
      resolveU1Add({
        ...universe,
        styleReferences: [refA, refX],
        styleNotes: 'Adopted notes',
        influences: { embrace: ['ink'], avoid: [] },
        updatedAt: addUpdatedAt,
      });
      await pendingAdd;
    });

    // ...then G resolves carrying the stale, pre-mutation body. The hook
    // re-reads (fetch 3, which sees the committed write) rather than applying
    // it, so both the reference AND the guidance the same write adopted stand.
    await act(async () => {
      resolveU1Hydration({
        ...universe, styleReferences: [refA], styleNotes: '', updatedAt: universe.updatedAt,
      });
      await Promise.resolve();
    });

    await waitFor(() => expect(result.current.draft.styleReferences).toEqual([refA, refX]));
    expect(result.current.draft.styleNotes).toBe('Adopted notes');
    // markDraftSaved banked the re-read values, so the adopted guidance is not
    // silently re-saved as the stale '' on the next general Save.
    expect(result.current.isDraftDirty()).toBe(false);
  });

  it('does not re-read when the hydration GET already contains the mutation', async () => {
    // The other half of the gate: it compares the BODY's clock against the newest
    // write seen, not merely "did a write happen" — so the common overlap, where
    // the GET was served after the write committed, costs no extra round-trip.
    const refX = { id: 'style-ref-x', title: 'Ref X', prompt: 'x', imageRefs: ['x.png'] };
    let serverUpdatedAt = universe.updatedAt;
    apiMocks.getUniverse.mockImplementation(async (id) => (id === 'u2'
      ? universeTwo
      : { ...universe, styleReferences: serverRefsFor('u1'), updatedAt: serverUpdatedAt }));

    const { result, rerender } = renderSelectable();
    await waitFor(() => expect(result.current.draft.id).toBe('u1'));
    apiMocks.addUniverseStyleReference.mockImplementationOnce(async (id, { reference }) => {
      serverReferences.set(id, [...serverRefsFor(id), reference]);
      serverUpdatedAt = tickServerClock();
      return { ...universe, id, styleReferences: serverRefsFor(id), updatedAt: serverUpdatedAt };
    });
    await act(async () => {
      await result.current.persistStyleReference({ reference: refX, adopt: false });
    });

    const fetchesBefore = apiMocks.getUniverse.mock.calls.length;
    await act(async () => { rerender({ selectedId: 'u2' }); });
    await waitFor(() => expect(result.current.draft.id).toBe('u2'));
    await act(async () => { rerender({ selectedId: 'u1' }); });
    await waitFor(() => expect(result.current.draft.styleReferences).toEqual([refX]));

    // One GET for u2, one for u1 — no third (re-read) call.
    expect(apiMocks.getUniverse.mock.calls.length).toBe(fetchesBefore + 2);
  });

  it('re-reads after a general Save that a hydration GET raced, not just a reference mutation', async () => {
    // The stale-GET guard keys on the server's clock rather than on anything
    // style-reference-specific, so every writer that stamps its response is
    // covered — including handleSave. Without that, a save → navigate away →
    // back round trip could show the pre-save record.
    let serverPremise = 'Original premise';
    let serverUpdatedAt = universe.updatedAt;
    let u1Fetches = 0;
    let resolveU1Hydration;
    apiMocks.getUniverse.mockImplementation(async (id) => {
      if (id === 'u2') return universeTwo;
      u1Fetches += 1;
      if (u1Fetches === 2) return new Promise((resolve) => { resolveU1Hydration = resolve; });
      return { ...universe, premise: serverPremise, updatedAt: serverUpdatedAt };
    });

    const { result, rerender } = renderSelectable();
    await waitFor(() => expect(result.current.draft.id).toBe('u1'));
    act(() => result.current.updateDraft({ premise: 'Saved premise' }));

    // handleSave sets `saving` synchronously before its first await, so the call
    // itself has to be inside act() (unlike the reference mutators).
    let resolveSave;
    let pendingSave;
    apiMocks.updateUniverse.mockImplementationOnce(() => new Promise((resolve) => { resolveSave = resolve; }));
    await act(async () => { pendingSave = result.current.handleSave(); });

    await act(async () => { rerender({ selectedId: 'u2' }); });
    await waitFor(() => expect(result.current.draft.id).toBe('u2'));
    await act(async () => { rerender({ selectedId: 'u1' }); });
    await waitFor(() => expect(resolveU1Hydration).toBeTypeOf('function'));

    const savedAt = tickServerClock();
    await act(async () => {
      serverPremise = 'Saved premise';
      serverUpdatedAt = savedAt;
      resolveSave({ ...universe, premise: 'Saved premise', updatedAt: savedAt });
      await pendingSave;
    });
    await act(async () => {
      resolveU1Hydration({ ...universe, premise: 'Original premise', updatedAt: universe.updatedAt });
      await Promise.resolve();
    });

    await waitFor(() => expect(result.current.draft.premise).toBe('Saved premise'));
  });

  it('tracks a directly marked import response before a hydration GET can overwrite it', async () => {
    let serverUpdatedAt = universe.updatedAt;
    let u1Fetches = 0;
    let resolveStaleHydration;
    apiMocks.getUniverse.mockImplementation(async (id) => {
      if (id === 'u2') return universeTwo;
      u1Fetches += 1;
      if (u1Fetches === 2) return new Promise((resolve) => { resolveStaleHydration = resolve; });
      return { ...universe, premise: 'Imported premise', updatedAt: serverUpdatedAt };
    });

    const { result, rerender } = renderSelectable();
    await waitFor(() => expect(result.current.draft.id).toBe('u1'));
    const importedAt = tickServerClock();
    const imported = { ...universe, premise: 'Imported premise', updatedAt: importedAt };
    await act(async () => {
      serverUpdatedAt = importedAt;
      result.current.setDraft(imported);
      result.current.markDraftSaved(imported);
    });

    await act(async () => { rerender({ selectedId: 'u2' }); });
    await waitFor(() => expect(result.current.draft.id).toBe('u2'));
    await act(async () => { rerender({ selectedId: 'u1' }); });
    await waitFor(() => expect(resolveStaleHydration).toBeTypeOf('function'));
    await act(async () => {
      resolveStaleHydration({ ...universe, premise: 'Original premise', updatedAt: universe.updatedAt });
      await Promise.resolve();
    });

    await waitFor(() => expect(result.current.draft.premise).toBe('Imported premise'));
    expect(u1Fetches).toBe(3);
  });

  it('lets an un-raced hydration carry a peer edit the client never wrote', async () => {
    // The mirror of the test above: with no mutation in flight, the GET is
    // authoritative — including for writers the client can't see (peer sync,
    // the image-delete purge). The old design cached a base array here and
    // needed an epoch to avoid shadowing them; now there is nothing to shadow.
    const refPeer = { id: 'style-ref-peer', title: 'Peer', prompt: 'peer', imageRefs: ['peer.png'] };
    let u1Fetches = 0;
    apiMocks.getUniverse.mockImplementation(async (id) => {
      if (id === 'u2') return universeTwo;
      u1Fetches += 1;
      return u1Fetches === 1
        ? { ...universe, styleReferences: [], styleNotes: '' }
        : { ...universe, styleReferences: [refPeer], styleNotes: 'Peer notes' };
    });

    const { result, rerender } = renderSelectable();
    await waitFor(() => expect(result.current.draft.styleReferences).toEqual([]));

    await act(async () => { rerender({ selectedId: 'u2' }); });
    await waitFor(() => expect(result.current.draft.id).toBe('u2'));
    await act(async () => { rerender({ selectedId: 'u1' }); });

    await waitFor(() => expect(result.current.draft.styleReferences).toEqual([refPeer]));
    expect(result.current.draft.styleNotes).toBe('Peer notes');
  });

  it('surfaces a failed add without touching the draft', async () => {
    const { result } = renderDraft();
    await waitFor(() => expect(result.current.draft.id).toBe('u1'));
    apiMocks.addUniverseStyleReference.mockRejectedValueOnce(new Error('at capacity'));

    let ok;
    await act(async () => {
      ok = await result.current.persistStyleReference({
        reference: { id: 'style-ref-1', title: 'T', prompt: 'p', imageRefs: ['a.png'] },
        adopt: false,
      });
    });
    expect(ok).toBe(false);
    expect(toastMock.error).toHaveBeenCalledWith('Reference save failed: at capacity');
    expect(result.current.draft.styleReferences).toEqual([]);
  });

  // ---- Destructive: delete (#3290) ----

});
