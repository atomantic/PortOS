/**
 * Hook with the Universe Builder's bucket-scoped LLM actions: `handleGenerateInCategory`,
 * `handlePromoteVariation` and `handleAutoSort`.
 *
 * The Universe Builder's three bucket-scoped LLM mutations — `handleGenerateInCategory` (eager local
 * merge then best-effort save), `handlePromoteVariation`, `handleAutoSort` (both via
 * `useUniverseAction`) — each with its own ref+state in-flight gate. Returns `{ autoSorting,
 * handleAutoSort, handleGenerateInCategory, handlePromoteVariation, promoting }`. Use when: Universe
 * Builder composition shell; keep the stale-snapshot merge rules out of the page and the trunk/Other
 * panels.
 */

import { useRef, useState } from 'react';
import toast from '../ui/Toast';
import {
  autoSortBuckets,
  ensureInfluences,
  generateCategoryVariations,
  promoteVariationToCanon,
  updateUniverse,
} from '../../services/apiUniverseBuilder.js';
import useUniverseAction from './useUniverseAction';
import { upsertByIdPrepend } from '../../lib/upsertByIdPrepend';
import { mergeVariations } from '../../lib/universeBuilderExpand';
import { humanizeCategory } from '../../lib/universeBuilderShared';

/**
 * Owns the Universe Builder's three bucket-scoped LLM mutations: generate more
 * variations inside a bucket, promote a variation into canon, and auto-sort
 * the Other-tab buckets into canon trunks.
 *
 * Promote + auto-sort run through `useUniverseAction` (guard → loading toast →
 * setWorlds → stale-write check); generate keeps its own eager-merge-then-
 * best-effort-save shape, which the scaffolding deliberately doesn't cover.
 *
 * Each action carries a page-level in-flight gate (ref for the synchronous
 * disable check, state to trigger renders) so two writes built from the same
 * stale snapshot can't clobber each other's canon append.
 */
export default function useUniverseBucketActions({
  selectedId,
  selectedIdRef,
  draft,
  draftRef,
  setDraft,
  setWorlds,
  markCategoriesSaved,
  mountedRef,
  flushDraftIfDirty,
}) {
  const [promoting, setPromoting] = useState(false);
  const promotingRef = useRef(false);
  const [autoSorting, setAutoSorting] = useState(false);
  const autoSortingRef = useRef(false);
  // Scaffolding shared by handlePromoteVariation + handleAutoSort:
  // selectedId guard, ref re-entrancy, capturedId + toast lifecycle,
  // setWorlds always-update, stale-write detection. See the hook header.
  const runUniverseAction = useUniverseAction({ selectedId, mountedRef, setWorlds });

  // Auto-sort with AI — one LLM call classifies every Other-tab bucket into
  // characters/places/objects. Each bucket's `kind` is reassigned via a
  // single atomic patch server-side so the universe ends up consistent or
  // unchanged. Renames the LLM suggests are surfaced in the toast but not
  // auto-applied (the user can rename manually if they want it).
  const handleAutoSort = () => runUniverseAction({
    ref: autoSortingRef,
    setBusy: setAutoSorting,
    loadingMessage: 'Auto-sorting buckets with AI…',
    errorPrefix: 'Auto-sort failed',
    notSavedMessage: 'Save the universe first — auto-sort needs the persisted record',
    preflight: flushDraftIfDirty,
    action: (capturedId) => autoSortBuckets(capturedId, {
      providerId: draft.llm?.provider || undefined,
      model: draft.llm?.model || undefined,
    }, { silent: true }),
    onFreshResult: (result) => {
      const updated = result.universe;
      // Merge only the reclassified buckets into the draft — wholesale-
      // replacing `categories` with the server snapshot would discard any
      // user edits to OTHER buckets made while the LLM call was in flight.
      // Compute the merge from draftRef so React strict-mode's double-fire
      // of state updaters doesn't double-stringify the dirty baseline.
      const sortedKeys = new Set((result.results || []).map((r) => r.sourceKey));
      const baseDraft = draftRef.current || draft;
      const sorted = {};
      for (const key of sortedKeys) {
        if (updated.categories?.[key]) sorted[key] = updated.categories[key];
      }
      const newDraft = {
        ...baseDraft,
        // Only the trunk changed on the server; variations edited meanwhile stay.
        categories: { ...(baseDraft.categories || {}), ...Object.fromEntries(Object.entries(sorted).map(([key, bucket]) => (
          [key, { ...bucket, variations: baseDraft.categories?.[key]?.variations || bucket.variations }]))) },
        schemaVersion: updated.schemaVersion,
        updatedAt: updated.updatedAt,
      };
      setDraft(newDraft);
      markCategoriesSaved(sorted, updated);
      const sortedCount = result.results?.length || 0;
      const renames = (result.results || []).filter((r) => r.suggestedKey);
      const summary = sortedCount
        ? `Sorted ${sortedCount} bucket${sortedCount === 1 ? '' : 's'} into canon trunks`
        : 'No buckets were classified';
      const renameHint = renames.length
        ? ` — ${renames.length} rename suggestion${renames.length === 1 ? '' : 's'} available`
        : '';
      return `${summary}${renameHint}`;
    },
  });

  const handleGenerateInCategory = async (cat, count) => {
    // Match the runUniverseAction-based handlers — flush dirty draft so the
    // subsequent auto-save can't clobber unrelated fields with a stale spread.
    const flushed = await flushDraftIfDirty();
    if (!flushed) return;
    const capturedId = selectedId;
    const isCurrent = () => mountedRef.current && selectedIdRef.current === capturedId;
    const current = draft.categories?.[cat]?.variations || [];
    const existingLabels = current.map((v) => v.label).filter(Boolean);
    const result = await generateCategoryVariations({
      category: cat,
      count,
      existingLabels,
      influences: ensureInfluences(draft.influences),
      logline: draft.logline || '',
      premise: draft.premise || '',
      styleNotes: draft.styleNotes || '',
      providerId: draft.llm?.provider || undefined,
      model: draft.llm?.model || undefined,
    }, { silent: true }).catch((e) => { toast.error(`Generate failed: ${e.message}`); return null; });
    // A universe switch mid-flight must not merge this universe's variations
    // into the newly opened draft.
    if (!result || !isCurrent()) return;
    const fresh = Array.isArray(result.variations) ? result.variations : [];
    const merged = mergeVariations(current, fresh);
    const additionCount = merged.length - current.length;
    if (additionCount === 0) {
      toast.error('LLM returned no new variations — try again or adjust the universe context');
      return;
    }
    // Merge onto the live draft, not the pre-request closure, so edits typed
    // while the LLM ran survive.
    const baseDraft = draftRef.current || draft;
    const nextDraft = {
      ...baseDraft,
      // Preserve the bucket's `kind` (mirror of updateCategory's behavior;
      // see comment there). Generate-more is the second write path that
      // could silently reset the trunk to default/other.
      categories: { ...baseDraft.categories, [cat]: { ...(baseDraft.categories?.[cat] || {}), variations: mergeVariations(baseDraft.categories?.[cat]?.variations || [], fresh) } },
    };
    setDraft(nextDraft);
    if (selectedId && nextDraft.name?.trim()) {
      const bucket = { [cat]: nextDraft.categories[cat] };
      const updated = await updateUniverse(selectedId, { categories: bucket }, { silent: true })
        .catch((e) => { toast.error(`Auto-save after generate failed: ${e.message}`); return null; });
      if (updated) {
        setWorlds((prev) => upsertByIdPrepend(prev, updated));
        if (!isCurrent()) return;
        markCategoriesSaved(bucket, updated);
        toast.success(`Added ${additionCount} variation${additionCount === 1 ? '' : 's'} to ${humanizeCategory(cat)} — saved`);
        return;
      }
    }
    toast.success(`Added ${additionCount} variation${additionCount === 1 ? '' : 's'} to ${humanizeCategory(cat)} — review then Save`);
  };

  // Requires `selectedId` — the server action reads the persisted record,
  // so an unsaved draft can't be promoted from. The page-level `promoting`
  // gate prevents two promotes (across buckets or trunks) from racing each
  // other to stale-snapshot writes against the same universe.
  const handlePromoteVariation = (category, variation, { targetKind } = {}) => {
    if (!variation?.label) return Promise.resolve(null);
    return runUniverseAction({
      ref: promotingRef,
      setBusy: setPromoting,
      loadingMessage: `Promoting "${variation.label}" to canon…`,
      errorPrefix: 'Promote failed',
      notSavedMessage: 'Save the universe first — promote needs the persisted record',
      preflight: flushDraftIfDirty,
      action: (capturedId) => promoteVariationToCanon(capturedId, {
        category,
        label: variation.label,
        targetKind,
        providerId: draft.llm?.provider || undefined,
        model: draft.llm?.model || undefined,
      }, { silent: true }),
      onFreshResult: (result) => {
        const updated = result.universe;
        // Selective merge: only the canon array + the affected category bucket
        // changed server-side. Preserve every other draft field (the user may
        // have typed into logline/premise/influences during the LLM call).
        // Compute outside setDraft so strict-mode's double-invoke doesn't
        // re-stringify the dirty baseline.
        const baseDraft = draftRef.current || draft;
        const promoted = { [result.removed.category]: updated.categories?.[result.removed.category] };
        const newDraft = {
          ...baseDraft,
          characters: updated.characters,
          places: updated.places,
          objects: updated.objects,
          categories: { ...baseDraft.categories, ...promoted },
          schemaVersion: updated.schemaVersion,
          updatedAt: updated.updatedAt,
        };
        setDraft(newDraft);
        markCategoriesSaved(promoted, updated);
        return `Promoted "${variation.label}" → ${result.targetKind} canon`;
      },
    });
  };

  return {
    autoSorting,
    handleAutoSort,
    handleGenerateInCategory,
    handlePromoteVariation,
    promoting,
  };
}
