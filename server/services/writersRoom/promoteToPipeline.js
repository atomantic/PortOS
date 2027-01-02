/**
 * Writers Room ↔ Pipeline bridge (item 6 of the DRY unification).
 *
 * `promoteWorkToPipeline(workId)` creates a Pipeline Series + first Issue from
 * a Writers Room work — carrying over bibles (characters / places / objects),
 * the active draft body, and the latest script-analysis scenes — then records
 * the bidirectional id link on both sides.
 *
 * Idempotent by default: if a work already records a pipelineSeriesId AND
 * the linked series still exists, return that series + issue instead of
 * creating duplicates. Pass `force: true` to make a fresh series anyway
 * (useful for re-syncing after a destructive pipeline-side edit).
 *
 * `force: true` mints a fresh series, reusing an explicitly attached universe
 * or creating a new one if none is attached. It never deletes prior canon.
 * When canon has accumulated across crossover series sharing a universe, a
 * destructive force-rebuild of one series shouldn't take its siblings' shared
 * universe with it. The orphaned link is dropped from the work's manifest;
 * the user can delete the stale universe explicitly if desired.
 *
 * One-way: this is only the WR → Pipeline transfer. The link is stable
 * forever, but content does NOT auto-sync — calling this again on a linked
 * work returns the existing pair without re-copying. A future "re-sync"
 * action will be a separate explicit endpoint.
 */

import { isDeepStrictEqual } from 'node:util';
import { BIBLE_KEYS, BIBLE_LIMITS, normalizeBibleName, normalizeSlugline } from '../../lib/story/storyBible.js';
import { ServerError } from '../../lib/errorHandler.js';
import * as wrLocal from './local.js';
import { listCharacters } from './characters.js';
import { listPlaces } from './places.js';
import { listObjects } from './objects.js';
import { getAnalysis } from './evaluator.js';
import * as seriesSvc from '../pipeline/series.js';
import * as issuesSvc from '../pipeline/issues.js';
import { createUniverse, deleteUniverse, getUniverse, updateUniverse } from '../universeBuilder.js';

export const ERR_NO_DRAFT_BODY = 'WR_PROMOTE_NO_DRAFT_BODY';
export const ERR_ATTACHED_UNIVERSE_MISSING = 'WR_PROMOTE_UNIVERSE_MISSING';

/**
 * Pull the latest script-analysis scenes for the work, if any.
 * Returns the canonical scene shape (visualPrompt + the rich fields) — we
 * apply the `visualPrompt → description` UI-shape alias at the issue-write
 * step below, matching the pipeline storyboards extractor route.
 *
 * A storyboard made from a different text than the one being promoted is left
 * behind (`skipped`): Pipeline voices its dialogue. Same staleness rule as the
 * Boards tab, so a snapshot with no stored hash counts as current.
 */
async function loadScriptScenes(workId, activeHash) {
  const analysis = await getAnalysis(workId, 'script').catch((err) => {
    // No analysis yet → treat as "no scenes to transfer," not an error.
    if (err?.status === 404 || err?.code === 'NOT_FOUND') return null;
    throw err;
  });
  const scenes = analysis?.status === 'succeeded' && Array.isArray(analysis.result?.scenes)
    ? analysis.result.scenes
    : [];
  const skipped = scenes.length > 0
    && !!analysis.sourceContentHash
    && !!activeHash
    && analysis.sourceContentHash !== activeHash;
  return { scenes: skipped ? [] : scenes, skipped };
}

function buildStoryboardScenes(canonicalScenes) {
  // Mirror the adapter in routes/pipeline/issues.js's /extract-scenes handler so the
  // promoted issue's storyboards stage shape is byte-for-byte identical to
  // what the in-pipeline "Generate scenes from {prose|teleplay}" button
  // would produce. Rich fields (heading/summary/dialogue/...) ride along.
  return canonicalScenes.map((s) => ({
    ...s,
    description: s.visualPrompt || '',
    imageJobId: null,
    prompt: null,
  }));
}

// Merge inside the universe's write queue, retaining established canon (and
// its identity) for matches. Places without names still match by slugline.
function appendWriterCanon(current, incoming, addedIds) {
  const patch = {};
  const characterIds = new Map();
  for (const key of BIBLE_KEYS) {
    const next = [...(current[key] || [])];
    const added = [];
    for (const entry of incoming[key]) {
      const name = normalizeBibleName(entry.name);
      const slugline = key === 'places' && normalizeSlugline(entry.slugline);
      const existing = next.find((item) => item.id === entry.id
        || (name && normalizeBibleName(item.name) === name)
        || (slugline && normalizeSlugline(item.slugline) === slugline));
      if (key === 'characters') characterIds.set(entry.id, existing?.id || entry.id);
      if (existing) continue;
      added.push(entry);
      next.push(entry);
    }
    if (!added.length) continue;
    if (next.length > BIBLE_LIMITS.ENTRIES_PER_BIBLE_MAX) {
      throw new ServerError(`Cannot promote — attached universe has too many ${key}. Remove or consolidate entries first.`, { status: 409, code: 'WR_PROMOTE_CANON_LIMIT' });
    }
    addedIds[key] = new Set(added.map((entry) => entry.id));
    patch[key] = next;
  }
  // Relationships authored against a matched Writers Room character must now
  // refer to the existing universe character's ID, not the skipped draft ID.
  if (patch.characters) {
    patch.characters = patch.characters.map((entry) => addedIds.characters.has(entry.id)
      ? { ...entry, relationshipLinks: (entry.relationshipLinks || []).map((link) => ({
        ...link, targetCharacterId: characterIds.get(link.targetCharacterId) || link.targetCharacterId,
      })) }
      : entry);
  }
  return Object.keys(patch).length ? patch : null;
}

// Compensate only unchanged entries added by this promotion. A concurrent
// edit or render result makes an entry shared work; leave it intact.
async function rollbackWriterCanon(universeId, saved, addedIds) {
  await updateUniverse(universeId, (current) => {
    const patch = {};
    for (const key of BIBLE_KEYS) {
      if (!addedIds[key]) continue;
      const added = new Map(saved[key].filter((entry) => addedIds[key].has(entry.id)).map((entry) => [entry.id, entry]));
      const next = current[key].filter((entry) => !isDeepStrictEqual(added.get(entry.id), entry));
      if (next.length !== current[key].length) patch[key] = next;
    }
    return Object.keys(patch).length ? patch : null;
  });
}

export async function promoteWorkToPipeline(workId, { force = false } = {}) {
  const { manifest, body, textPending } = await wrLocal.getWorkWithBody(workId);
  if (textPending) throw wrLocal.draftTextPending();
  const proseBody = (body || '').trim();
  if (!proseBody) {
    const err = new Error('Cannot promote — the active draft has no prose. Write some text first.');
    err.code = ERR_NO_DRAFT_BODY;
    throw err;
  }

  // Idempotent fast-path. Re-validate that the linked series + issue still
  // exist (a user can delete them out-of-band); if either is missing we drop
  // the stale link and fall through to a fresh create.
  if (!force && manifest.pipelineSeriesId && manifest.pipelineIssueId) {
    const existingSeries = await seriesSvc.getSeries(manifest.pipelineSeriesId).catch(() => null);
    const existingIssue = await issuesSvc.getIssue(manifest.pipelineIssueId).catch(() => null);
    // Verify the issue actually belongs to the linked series — otherwise a
    // manual edit / partial delete / future migration could leave the work
    // pointing at a mismatched pair, and we'd return an unrelated issue.
    // A mismatch is treated like a missing record: drop the stale link and
    // fall through to a fresh create.
    if (existingSeries && existingIssue && existingIssue.seriesId === existingSeries.id) {
      return { series: existingSeries, issue: existingIssue, reused: true };
    }
    await wrLocal.linkToPipeline(workId, { seriesId: null, issueId: null });
  }

  const activeDraft = (manifest.drafts || []).find((d) => d.id === manifest.activeDraftVersionId);
  const [characters, places, objects, script] = await Promise.all([
    listCharacters(workId),
    listPlaces(workId),
    listObjects(workId),
    loadScriptScenes(workId, activeDraft?.contentHash),
  ]);

  // Phase B.4: canon lives on the universe, never on the series. When the work
  // is explicitly attached to a universe (e.g. from Start a Story), that
  // universe is the user's destination — never silently mint a different one on
  // lookup failure or a stale/deleted id. Only create a new universe when no
  // destination universe was attached.
  let universe = null;
  let createdUniverse = false;
  if (manifest.universeId) {
    try {
      universe = await getUniverse(manifest.universeId);
    } catch (err) {
      if (err?.code === 'NOT_FOUND' || err?.status === 404) {
        const missing = new Error(
          `Cannot promote — the attached universe (${manifest.universeId}) was not found. Clear or re-select a universe before promoting.`,
        );
        missing.code = ERR_ATTACHED_UNIVERSE_MISSING;
        missing.status = 409;
        throw missing;
      }
      throw err;
    }
  } else {
    universe = await createUniverse({
      name: manifest.title,
      characters,
      places,
      objects,
    });
    createdUniverse = true;
  }

  // Roll back the universe + (partial) series + issue if ANY downstream
  // write fails — otherwise a series/issue/link error would leave an orphan
  // record set with the manifest still unlinked, and the next promote
  // (which only consults manifest ids for the idempotent fast-path) would
  // create duplicates with no path back to the originals. Try/catch is
  // appropriate here (multi-step write that needs atomic-ish rollback, not
  // error swallowing — we re-throw after cleanup so the caller still sees
  // the original error). linkToPipeline is INSIDE the try block because
  // its failure leaves exactly the same orphan state as a createIssue
  // failure: a universe + series + issue with no manifest link.
  let series = null;
  let issue = null;
  let mergedCanon = null;
  const addedIds = {};
  try {
    series = await seriesSvc.createSeries({
      name: manifest.title,
      logline: '',
      premise: '',
      universeId: universe.id,
      styleNotes: '',
      targetFormat: 'comic+tv',
      issueCountTarget: 1,
      writersRoomWorkId: workId,
    });

    const storyboards = buildStoryboardScenes(script.scenes);
    issue = await issuesSvc.createIssue({
      seriesId: series.id,
      title: manifest.title,
      number: 1,
      stages: {
        prose: { status: 'edited', output: proseBody, input: '' },
        storyboards: storyboards.length
          ? { status: 'ready', scenes: storyboards }
          : { status: 'empty' },
      },
    });

    if (!createdUniverse) {
      mergedCanon = await updateUniverse(universe.id, (current) =>
        appendWriterCanon(current, { characters, places, objects }, addedIds));
    }
    await wrLocal.linkToPipeline(workId, { seriesId: series.id, issueId: issue.id });
  } catch (err) {
    // Best-effort cleanup; swallow cleanup errors so the original cause
    // (validation failure, etc.) reaches the caller instead of a misleading
    // delete-failed message. Cleanup in reverse dependency order: issue
    // first (depends on series), then series (depends on universe), then
    // universe.
    if (issue) await issuesSvc.deleteIssue(issue.id).catch(() => {});
    if (series) await seriesSvc.deleteSeries(series.id).catch(() => {});
    if (createdUniverse) await deleteUniverse(universe.id).catch(() => {});
    else if (mergedCanon && Object.keys(addedIds).length) await rollbackWriterCanon(universe.id, mergedCanon, addedIds).catch(() => {});
    throw err;
  }

  return { series, issue, reused: false, ...(script.skipped && { storyboardSkipped: true }) };
}
