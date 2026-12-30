/**
 * Pipeline — Issues CRUD (#2531)
 *
 * Create / read / list / update / delete of Issue records, plus the
 * numbering + season-reassignment passes. Split out of the former monolithic
 * `issues.js`; shares the store facade, per-series write queue, sanitizers, and
 * renumberInline via `./issuesShared.js`. All mutations route through the
 * per-series write tail so concurrent writes to different issues in the same
 * series serialize against the shared series index.
 */

import { randomUUID } from 'node:crypto';
import { pickRenderedFilename } from '../../lib/renderSlot.js';
import { UNSCOPED_ANCHOR } from '../../lib/pipeline/pipelineIssueOrder.js';
import { emitRecordUpdated } from '../sharing/recordEvents.js';
import * as seriesSvc from './series.js';
import {
  store, queueSeriesIssuesWrite, queueIssueSeriesWrites, queueIssueInsert, readState, readStateForSeries,
  saveIssueNow, saveIssuesNow, renumberInline, sanitizeIssue, sanitizeIssueSummary,
  snapshotRunHistory, ISSUE_ID_RE,
  ERR_NOT_FOUND, ERR_VALIDATION, ERR_DUPLICATE, ERR_SEASON_LOCKED, ERR_ARC_POSITION_CONFLICT,
  TITLE_MAX, SERIES_ID_MAX, ISSUES_PER_RESPONSE_MAX, ISSUE_STATUSES, issueError as codedError,
} from './issuesShared.js';
import { isNonBlankStr, isStr, trimTo } from '../../lib/textUtils.js';

export async function listIssues({
  seriesId = null,
  offset = 0,
  limit = ISSUES_PER_RESPONSE_MAX,
  paginated = false,
  withHistory = true,
  includeDeleted = false,
} = {}) {
  // Scope the read to one series when filtering by it — avoids loading every
  // issue in the install just to discard the rest (the `seriesId.localeCompare`
  // tiebreak below is a no-op within a single series).
  const { issues } = seriesId ? await readStateForSeries(seriesId, { withHistory }) : await readState({ withHistory });
  const live = includeDeleted ? issues : issues.filter((i) => !i.deleted);
  const filtered = seriesId ? live.filter((i) => i.seriesId === seriesId) : live;
  const sorted = [...filtered].sort((a, b) => {
    if (a.seriesId !== b.seriesId) return a.seriesId.localeCompare(b.seriesId);
    return (a.number || 0) - (b.number || 0);
  });
  const safeLimit = Math.min(Math.max(1, limit), ISSUES_PER_RESPONSE_MAX);
  const safeOffset = Math.max(0, offset);
  if (paginated) {
    return {
      items: sorted.slice(safeOffset, safeOffset + safeLimit),
      total: sorted.length,
      offset: safeOffset,
      limit: safeLimit,
    };
  }
  return sorted.slice(0, ISSUES_PER_RESPONSE_MAX);
}

const normalizeRecentSummary = (row, seriesNames) => {
  if (!row || typeof row !== 'object') return null;
  if (!isStr(row.id) || !row.id) return null;
  const seriesId = trimTo(row.seriesId, SERIES_ID_MAX);
  if (!seriesId) return null;
  const title = trimTo(row.title, TITLE_MAX);
  if (!title) return null;
  const number = Number.isFinite(row.number) ? Math.max(0, Math.floor(row.number)) : 0;
  const status = ISSUE_STATUSES.includes(row.status) ? row.status : 'draft';
  const updatedAt = isStr(row.updatedAt) ? row.updatedAt : new Date().toISOString();
  const rawSeriesName = Object.hasOwn(row, 'seriesName') ? row.seriesName : seriesNames?.get(seriesId);
  const seriesName = isNonBlankStr(rawSeriesName) ? rawSeriesName : null;
  return { id: row.id, seriesId, seriesName, number, title, status, updatedAt };
};

/**
 * Compact per-series issue summaries (metadata + cover + hasTextContent, no
 * stage bodies) for list views and live refreshes. Excludes soft-deleted
 * issues, sorts by `number`, and mirrors `listIssues` pagination.
 */
export async function listIssueSummaries({
  seriesId,
  offset = 0,
  limit = ISSUES_PER_RESPONSE_MAX,
  paginated = false,
} = {}) {
  const raw = await store().listSummariesBySeries(seriesId);
  const live = raw
    .filter((i) => i && !i.deleted)
    .map(sanitizeIssueSummary)
    .filter((i) => i != null && i.seriesId === seriesId);
  const sorted = [...live].sort((a, b) => (a.number || 0) - (b.number || 0));
  const safeLimit = Math.min(Math.max(1, limit), ISSUES_PER_RESPONSE_MAX);
  const safeOffset = Math.max(0, offset);
  if (paginated) {
    return {
      items: sorted.slice(safeOffset, safeOffset + safeLimit),
      total: sorted.length,
      offset: safeOffset,
      limit: safeLimit,
    };
  }
  return sorted.slice(0, ISSUES_PER_RESPONSE_MAX);
}

/**
 * The most recently edited live issues across every series, as list-row summaries (no stage bodies or history),
 * with the matching total so a caller can say how many more exist. `statuses` narrows to those issue statuses.
 * Backs the dashboard's in-flight read; it is a bounded head, not a pager.
 *
 * Ordering is intentionally chronological by parsed timestamp instant (`updatedAt` with `createdAt` fallback,
 * `id` descending tie-break) rather than lexical string order, so timezone offsets and noncanonical ISO
 * timestamps sort by actual recency across both PostgreSQL and file backends.
 */
export async function listRecentIssues({ limit = 10, statuses = null } = {}) {
  if (Array.isArray(statuses) && statuses.length === 0) return { items: [], total: 0 };
  const { items: rawItems, total } = await store().listRecentSummaries({ limit, statuses });
  const needsSeriesNames = rawItems.some((row) => !Object.hasOwn(row, 'seriesName'));
  const seriesNames = needsSeriesNames
    ? new Map((await seriesSvc.listSeriesNames()).map((series) => [series.id, series.name]))
    : null;
  return {
    items: rawItems.map((row) => normalizeRecentSummary(row, seriesNames)).filter(Boolean),
    total: Number.isFinite(total) ? Math.max(0, Math.floor(total)) : 0,
  };
}

/**
 * Every live (or, with `includeDeleted`, every) issue id — UNCAPPED.
 *
 * `listIssues` slices at `ISSUES_PER_RESPONSE_MAX` (1000) even unpaginated, so
 * it can't back a "does this id still exist?" membership check: an install with
 * >1000 issues would report ids beyond the cap as missing. Callers that need
 * the complete id set (e.g. the conflict-journal orphan-base-hash sweep, which
 * would otherwise prune a live issue's base hash and silently disable conflict
 * detection for it) use this. Returns ids only — no projection, no history.
 *
 * Sources from the store's `SELECT id` projection (#2540) rather than
 * `readState()` → `loadAll()`, which would pull every issue's full `data` JSONB
 * (up to ~12MB of stage runHistory each) into memory only to read the ids. The
 * PG backend filters tombstones via the mirrored `deleted` column, so the
 * whole-record load is avoided entirely for the default live-membership sweep.
 */
export async function listIssueIds({ includeDeleted = false } = {}) {
  return store().listIds({ includeDeleted });
}

/**
 * Every live issue record — UNCAPPED, unsorted, unpaginated.
 *
 * Same rationale as `listIssueIds`: `listIssues` slices at
 * `ISSUES_PER_RESPONSE_MAX` (1000) even unpaginated, so it cannot back
 * whole-library scans such as canon-usage tallies.
 *
 * @param {object} [options]
 * @param {boolean} [options.includeDeleted=false]
 * @param {boolean} [options.withHistory=true] - false strips per-stage run history
 * @param {string[]} [options.seriesIds] - scopes the uncapped read to these series
 */
export async function listAllIssues({ includeDeleted = false, withHistory = true, seriesIds = null } = {}) {
  const scopedSeriesIds = Array.isArray(seriesIds)
    ? [...new Set(seriesIds.filter((id) => typeof id === 'string' && id))]
    : null;
  const issues = scopedSeriesIds
    ? await store().loadAllForSeriesIds(scopedSeriesIds, { withHistory })
    : (await readState({ withHistory })).issues;
  const live = includeDeleted ? issues : issues.filter((i) => !i.deleted);
  return live;
}

/**
 * Every live issue record for one series — UNCAPPED, sorted by issue number.
 *
 * Same cap rationale as `listAllIssues`/`listIssueIds`: `listIssues({ seriesId })`
 * slices at `ISSUES_PER_RESPONSE_MAX` (1000), so a series holding >1000 issues
 * loses its tail. Per-series scans that MUST see every issue (the editorial
 * runner's storyboard-continuity and comic-lettering projections, #1469) use
 * this — with `listIssues` those checks would silently skip every storyboard
 * scene / comic page past the 1000th issue. Sorted by `number` to match the
 * ordering `listIssues` produces within a single series.
 *
 * @param {string} seriesId
 * @param {object} [options]
 * @param {boolean} [options.includeDeleted=false]
 * @param {boolean} [options.withHistory=true] - false strips per-stage run history
 */
export async function listIssuesForSeries(seriesId, { includeDeleted = false, withHistory = true } = {}) {
  const { issues } = await readStateForSeries(seriesId, { withHistory });
  const live = includeDeleted ? issues : issues.filter((i) => !i.deleted);
  const sorted = [...live].sort((a, b) => (a.number || 0) - (b.number || 0));
  return sorted;
}

export async function getIssue(id, { includeDeleted = false } = {}) {
  const found = await store().loadOne(id);
  if (!found) throw codedError(`Issue not found: ${id}`, ERR_NOT_FOUND);
  if (found.deleted && !includeDeleted) throw codedError(`Issue not found: ${id}`, ERR_NOT_FOUND);
  return found;
}

// A queued single-row edit can wake up after a sync or a local series move.
// Rejoin the new parent's queue before exposing the record to its writer.
export async function withLiveIssueWrite(id, work, { withSiblings = false } = {}) {
  let issue = await getIssue(id, { includeDeleted: true });
  const moved = Symbol('issue moved');
  while (true) {
    const seriesId = issue.seriesId;
    const result = await queueSeriesIssuesWrite(seriesId, async () => {
      const state = withSiblings ? await readStateForSeries(seriesId) : null;
      const index = state?.issues.findIndex((row) => row.id === id);
      issue = index >= 0 ? state.issues[index] : await getIssue(id);
      if (issue.seriesId !== seriesId) return moved;
      if (issue.deleted || index === -1) throw codedError(`Issue not found: ${id}`, ERR_NOT_FOUND);
      return work(issue, state, index);
    });
    if (result !== moved) return result;
  }
}

export function createIssue(input = {}, { preloadedSeries = null } = {}) {
  return queueNewIssue(`iss-${randomUUID()}`, input, { preloadedSeries }).then(({ issue }) => issue);
}

/**
 * Create an issue under an id the caller planned in advance — or, when that id
 * already exists live in the same series, return it untouched. This is the
 * idempotent boundary a resumable batch (the manuscript importer, #10762) needs:
 * replaying a planned create after a crash or a lost receipt recognizes the
 * record it already wrote instead of minting a second identity, and never
 * overwrites edits made to it since. Resolves `{ issue, created }`.
 *
 * A tombstoned id, or one living in another series, is refused (ERR_DUPLICATE)
 * rather than resurrected — the caller re-plans a fresh id for that slot.
 *
 * A NEW issue's planned `arcPosition` is re-checked against the series' live
 * issues inside the series write queue (#10763): the caller validated it
 * against an earlier read, and any other writer queued in between may have
 * taken it. A taken position is refused (ERR_ARC_POSITION_CONFLICT) rather
 * than landed as a duplicate.
 */
export function ensureIssueWithId(id, input = {}) {
  if (!isStr(id) || !ISSUE_ID_RE.test(id)) {
    return Promise.reject(codedError(`ensureIssueWithId: invalid id "${id}" (expected iss-<uuid>)`, ERR_VALIDATION));
  }
  return queueNewIssue(id, input, { reuseExisting: true });
}

// Renumber mutates full issue records in place. Compare only their derived
// numbers and retain the rows the caller already changed for another reason.
async function renumberAndSave(state, seriesId, edited, fromSeasonId = null, preloadedSeries = null) {
  const before = state.issues.map((issue) => issue.number);
  await renumberInline(state, seriesId, fromSeasonId, preloadedSeries);
  const changed = new Set(edited);
  state.issues.forEach((issue, i) => {
    if (issue.number !== before[i]) changed.add(issue);
  });
  await saveIssuesNow([...changed]);
  return changed.size > 0;
}

// Shared by createIssue (fresh random id) and ensureIssueWithId (planned id).
function queueNewIssue(id, input, { preloadedSeries = null, reuseExisting = false } = {}) {
  const seriesId = trimTo(input.seriesId, SERIES_ID_MAX);
  if (!seriesId) return Promise.reject(codedError('seriesId is required', ERR_VALIDATION));
  const title = trimTo(input.title, TITLE_MAX);
  if (!title) return Promise.reject(codedError(`title is required (1..${TITLE_MAX} chars)`, ERR_VALIDATION));
  return queueIssueInsert(seriesId, id, async () => {
    const state = await readStateForSeries(seriesId);
    if (reuseExisting) {
      const existing = state.issues.find((i) => i.id === id);
      if (existing && !existing.deleted) return { issue: existing, created: false };
      if (existing || await store().getDeletionStatus(id) !== null) throw codedError(`Issue id already used: ${id}`, ERR_DUPLICATE);
      const pos = input.arcPosition;
      if (Number.isInteger(pos) && pos >= 1
          && state.issues.some((i) => !i.deleted && i.arcPosition === pos)) {
        throw codedError(`arcPosition ${pos} is already held by another issue in this series`, ERR_ARC_POSITION_CONFLICT);
      }
    }
    const next = sanitizeIssue({
      id,
      seriesId,
      // Placeholder — `renumberInline` below derives the canonical number.
      number: 0,
      title,
      status: 'draft',
      // Phase 2: optional arc pointers passed by the season-episodes generator
      // (and any future caller wiring an issue to a season at create time).
      seasonId: 'seasonId' in input ? input.seasonId : null,
      arcPosition: 'arcPosition' in input ? input.arcPosition : null,
      arcRole: 'arcRole' in input ? input.arcRole : null,
      lengthProfile: 'lengthProfile' in input ? input.lengthProfile : undefined,
      pageTarget: 'pageTarget' in input ? input.pageTarget : null,
      minutesTarget: 'minutesTarget' in input ? input.minutesTarget : null,
      stages: input.stages || {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      ephemeral: input.ephemeral === true,
    });
    if (!next) throw codedError('Invalid issue payload', ERR_VALIDATION);
    state.issues.push(next);
    await renumberAndSave(state, seriesId, [next], next.seasonId || UNSCOPED_ANCHOR, preloadedSeries);
    // New issue = series-level change for any active share subscription.
    emitRecordUpdated('series', next.seriesId);
    return { issue: next, created: true };
  });
}

export function recomputeIssueNumbersForSeries(seriesId, fromSeasonId = null) {
  return queueSeriesIssuesWrite(seriesId, async () => {
    const state = await readStateForSeries(seriesId);
    const changed = await renumberAndSave(state, seriesId, [], fromSeasonId);
    if (!changed) return { changed: false };
    emitRecordUpdated('series', seriesId);
    return { changed: true };
  });
}

/**
 * Reassign every issue under `(seriesId, fromSeasonId)` to `toSeasonId` in a
 * single collection load → in-memory mutate → per-record save pass.
 * Used by `deleteSeason` (and any future bulk season-move flow) to collapse
 * N per-issue write cycles into one — the legacy N+1 pattern was
 * `for (iss of children) await updateIssue(iss.id, { seasonId: toSeasonId }, { skipRenumber: true })`
 * which paid N read/write round-trips and N debounced re-exports even with
 * `withReexportSuppressed`.
 *
 * Returns `{ reassigned, fromSeasonId, toSeasonId }`. `toSeasonId` may be
 * `null` (un-grouped). A re-export of the parent series is emitted once, after
 * the renumber pass — callers under `withReexportSuppressed` get exactly one
 * `series:updated` event regardless of the issue count.
 */
export function bulkReassignSeason(seriesId, fromSeasonId, toSeasonId = null, { _preloadedSeries = null } = {}) {
  return queueSeriesIssuesWrite(seriesId, async () => {
    // Honor per-season locks — refuse to move issues OUT of or INTO a locked
    // volume. Series lives in a different write queue, so this is best-effort
    // single-user gating, not strict serialization (fine per AGENTS.md).
    // Callers that already hold a fresh series (e.g. `deleteSeason` reads it
    // for the reassign-target validation) can pass `_preloadedSeries` to skip
    // the duplicate read.
    if (fromSeasonId || toSeasonId) {
      const series = _preloadedSeries || await seriesSvc.getSeries(seriesId);
      const seasons = Array.isArray(series.seasons) ? series.seasons : [];
      const findLocked = (id) => (id ? seasons.find((s) => s.id === id && s.locked === true) : null);
      const blocker = findLocked(fromSeasonId) || findLocked(toSeasonId);
      if (blocker) {
        throw codedError(
          `Season "${blocker.title || blocker.number}" is locked — unlock it before reassigning issues`,
          ERR_SEASON_LOCKED,
        );
      }
    }
    if ((fromSeasonId || null) === (toSeasonId || null)) return { reassigned: 0, fromSeasonId, toSeasonId };
    const state = await readStateForSeries(seriesId);
    const moved = [];
    const now = new Date().toISOString();
    for (let i = 0; i < state.issues.length; i += 1) {
      const iss = state.issues[i];
      // Skip tombstones — moving a soft-deleted issue would bump its
      // `updatedAt`, which then loses LWW races with the originator's
      // tombstone and can resurrect the record on every peer.
      if (iss.deleted) continue;
      if ((iss.seasonId || null) !== (fromSeasonId || null)) continue;
      // Re-sanitize through the same pipeline updateIssue uses so the
      // in-memory rewrite gets the same shape guarantees as a route PATCH.
      const merged = sanitizeIssue({
        ...iss,
        seasonId: toSeasonId,
        updatedAt: now,
      });
      if (!merged) continue;
      state.issues[i] = merged;
      moved.push(merged);
    }
    if (moved.length === 0) return { reassigned: 0, fromSeasonId, toSeasonId };
    // One renumber pass after the bulk move — the source AND destination
    // volume both reshuffled, so use the series-wide form (fromSeasonId=null).
    await renumberAndSave(state, seriesId, moved);
    emitRecordUpdated('series', seriesId);
    return { reassigned: moved.length, fromSeasonId, toSeasonId };
  });
}

/**
 * Reassign every live issue from `fromSeriesId` to `toSeriesId` — used by the
 * series-merge engine (recordMerge.js) so a duplicate series' issues survive
 * the merge instead of being orphaned under the tombstoned loser.
 *
 * Issue→season grouping is preserved across the move via `seasonIdMap` — a
 * `{ loserSeasonId: survivorSeasonId }` map the caller (`mergeSeries`) builds by
 * pairing the loser's seasons to the survivor's by `number`. An issue whose
 * `seasonId` resolves through the map lands in the matching survivor season; one
 * with no `seasonId`, or a `seasonId` the map doesn't cover (a stale ref, or a
 * loser season that didn't survive the union), lands UN-GROUPED (`seasonId:
 * null`). A single renumber pass on the survivor sequences the combined set.
 * Returns `{ reassigned }`.
 *
 * Serialized on the SURVIVOR's issues queue so the renumber can't race a
 * concurrent survivor edit. Tombstoned issues are skipped (moving them would
 * bump updatedAt and lose the originator's delete LWW race).
 */
export function reassignIssuesToSeries(fromSeriesId, toSeriesId, { seasonIdMap = {} } = {}) {
  if (!isStr(fromSeriesId) || !isStr(toSeriesId) || fromSeriesId === toSeriesId) {
    return Promise.reject(codedError('reassignIssuesToSeries: fromSeriesId and toSeriesId must differ', ERR_VALIDATION));
  }
  // This reads/mutates issues belonging to BOTH series (it moves source issues
  // and renumbers the destination), so serialize on both per-series queues, not
  // just the destination — otherwise a concurrent edit/renumber on the source
  // (e.g. a peer-sync merge landing on the loser mid-merge) could interleave and
  // be lost. Acquire in sorted order so a future two-series caller can't deadlock.
  const body = async () => {
    const state = { issues: await store().loadAllForSeriesIds([fromSeriesId, toSeriesId]) };
    const now = new Date().toISOString();
    const moved = [];
    for (let i = 0; i < state.issues.length; i += 1) {
      const iss = state.issues[i];
      if (iss.seriesId !== fromSeriesId || iss.deleted) continue;
      // Map the issue's loser season to the survivor's same-number season so the
      // grouping survives; fall back to un-grouped when there's no mapping.
      const seasonId = (iss.seasonId && seasonIdMap[iss.seasonId]) || null;
      const merged = sanitizeIssue({ ...iss, seriesId: toSeriesId, seasonId, updatedAt: now });
      if (!merged) continue;
      state.issues[i] = merged;
      moved.push(merged);
    }
    if (moved.length === 0) return { reassigned: 0 };
    await renumberAndSave(state, toSeriesId, moved);
    emitRecordUpdated('series', toSeriesId);
    emitRecordUpdated('series', fromSeriesId);
    return { reassigned: moved.length };
  };
  return queueIssueSeriesWrites([fromSeriesId, toSeriesId], body);
}

/**
 * Insert an issue with a caller-supplied id (used by the share-bucket importer
 * so re-imports of the same issue LWW-merge onto the same local row).
 * Throws ERR_DUPLICATE / ERR_VALIDATION on contract violations.
 */
export function insertIssueWithId(input = {}) {
  if (!isStr(input.id) || !ISSUE_ID_RE.test(input.id)) {
    return Promise.reject(codedError(`insertIssueWithId: invalid id "${input.id}" (expected iss-<uuid>)`, ERR_VALIDATION));
  }
  const seriesId = trimTo(input.seriesId, SERIES_ID_MAX);
  if (!seriesId) return Promise.reject(codedError('seriesId is required', ERR_VALIDATION));
  const title = trimTo(input.title, TITLE_MAX);
  if (!title) return Promise.reject(codedError(`title is required (1..${TITLE_MAX} chars)`, ERR_VALIDATION));
  return queueIssueInsert(seriesId, input.id, async () => {
    const state = await readStateForSeries(seriesId);
    // Tombstone-overwrite: same contract as universeBuilder.insertUniverseWithId.
    const existingIdx = state.issues.findIndex((i) => i.id === input.id);
    const deleted = existingIdx >= 0 ? state.issues[existingIdx].deleted : await store().getDeletionStatus(input.id);
    if (deleted === false) {
      throw codedError(`Issue id already exists: ${input.id}`, ERR_DUPLICATE);
    }
    const wasResurrection = deleted === true;
    const next = sanitizeIssue({ ...input, seriesId, title });
    if (!next) throw codedError('Invalid issue payload', ERR_VALIDATION);
    if (wasResurrection) {
      console.log(`♻️  insertIssueWithId: overwriting tombstone for ${input.id}`);
    }
    if (existingIdx >= 0) {
      state.issues[existingIdx] = next;
    } else {
      state.issues.push(next);
    }
    // Imported `number` is a starting hint — local canonical numbering still
    // comes from (volume order, arcPosition) of the local state.
    await renumberAndSave(state, seriesId, [next], next.seasonId || UNSCOPED_ANCHOR);
    // Mirror createIssue's federation side-effect on tombstone-overwrite:
    // issues ride series-level events, so notify peers via the parent series.
    if (wasResurrection) emitRecordUpdated('series', next.seriesId);
    return next;
  });
}

function mergeIssuePatch(cur, patch = {}, updatedAt = null) {
  // Per-stage merge: a stage patch carries only the fields the caller is
  // changing (e.g. `{ genConfig }` or `{ cover }`). Without this, the top-level
  // spread would replace the entire stage object and silently drop sibling
  // fields like `scenes` / `pages` / `genConfig`. Sanitization then defaults
  // those back to empty arrays/null, erasing work the user (or LLM) just did.
  // Callers that need stage-level changes without touching issue-level fields
  // should use `updateStage`, which does a shallow merge of the patch over the
  // existing stage (`{ ...cur.stages[stageId], ...patch }`) before sanitizing.
  //
  // `cover`, `backCover` and `genConfig` are treated as deep-merge sub-objects:
  // a partial `{ cover: { script } }` (or `backCover`) patch from a textarea-blur
  // save must not wipe the sibling render slots (`proofImage`/`finalImage`/
  // `imageJobId`/`prompt`) that a parallel "Render" mutation just persisted.
  // Passing `null` explicitly still clears the sub-object.
  const NESTED_DEEP_MERGE_KEYS = ['cover', 'backCover', 'genConfig'];
  let mergedStages = cur.stages;
  if ('stages' in patch && patch.stages && typeof patch.stages === 'object') {
    mergedStages = { ...cur.stages };
    for (const [stageId, stagePatch] of Object.entries(patch.stages)) {
      const prev = cur.stages?.[stageId];
      if (prev && stagePatch && typeof prev === 'object' && typeof stagePatch === 'object') {
        const merged = { ...prev, ...stagePatch };
        merged.runHistory = snapshotRunHistory(prev, stagePatch, stageId);
        for (const key of NESTED_DEEP_MERGE_KEYS) {
          if (key in stagePatch
              && stagePatch[key] && typeof stagePatch[key] === 'object'
              && prev[key] && typeof prev[key] === 'object') {
            merged[key] = { ...prev[key], ...stagePatch[key] };
          }
        }
        if ('status' in stagePatch && stagePatch.status !== 'error'
            && stagePatch.status !== 'generating'
            && !('errorMessage' in stagePatch)) {
          merged.errorMessage = '';
        }
        mergedStages[stageId] = merged;
      } else {
        mergedStages[stageId] = stagePatch;
      }
    }
  }

  const merged = sanitizeIssue({
    ...cur,
    ...('title' in patch ? { title: patch.title } : {}),
    ...('number' in patch ? { number: patch.number } : {}),
    ...('status' in patch ? { status: patch.status } : {}),
    ...('seasonId' in patch ? { seasonId: patch.seasonId } : {}),
    ...('arcPosition' in patch ? { arcPosition: patch.arcPosition } : {}),
    ...('arcRole' in patch ? { arcRole: patch.arcRole } : {}),
    ...('lengthProfile' in patch ? { lengthProfile: patch.lengthProfile } : {}),
    ...('pageTarget' in patch ? { pageTarget: patch.pageTarget } : {}),
    ...('minutesTarget' in patch ? { minutesTarget: patch.minutesTarget } : {}),
    ...('origin' in patch ? { origin: patch.origin } : {}),
    // Local-only "don't sync" marker. Issues piggyback on their parent
    // series' subscription, so an ephemeral issue is dropped from the
    // series push payload via sanitizeRecordForWire returning null.
    ...('ephemeral' in patch ? { ephemeral: patch.ephemeral } : {}),
    stages: mergedStages,
    updatedAt: isNonBlankStr(updatedAt) ? updatedAt : new Date().toISOString(),
  });
  if (!merged) throw codedError('Invalid issue payload', ERR_VALIDATION);
  return merged;
}

const frontCoverFilename = (issue) => pickRenderedFilename(issue?.stages?.comicPages?.cover);

async function returnIssueAfterCoverRefresh({ issue, frontCoverChanged }) {
  if (frontCoverChanged) {
    // General issue PATCHes can clear or replace comicPages.cover without
    // passing through the stage helpers. Refresh after the serialized write so
    // series.coverImage always derives from the freshly persisted issue set.
    const { refreshSeriesCoverImage } = await import('./seriesCoverImage.js');
    await refreshSeriesCoverImage(issue.seriesId).catch(() => {});
  }
  return issue;
}

// `patchOrMutator` overloads (mirrors updateSeries / updateUniverse):
//   - Plain object: patch is applied directly inside the queue.
//   - `async (latest) => patch | null`: runs INSIDE the series write queue
//     against the freshest persisted issue; `null`/`undefined` skips the write
//     (no clock bump, no emit) and resolves with the unchanged issue. A mutator
//     always takes the full-state path, since whether it renumbers isn't known
//     until its patch is.
// `updatedAt` stamps that clock instead of receipt time — only the share-bucket
// importer's remote LWW apply passes it, so the winning source revision's clock
// survives and the next one can still win (#10761).
export function updateIssue(id, patchOrMutator = {}, { skipRenumber = false, updatedAt = null } = {}) {
  const isMutator = typeof patchOrMutator === 'function';
  const resolvePatch = async (cur) => {
    if (!isMutator) return patchOrMutator;
    const patch = await patchOrMutator(cur);
    if (patch === null || patch === undefined) return null;
    if (Array.isArray(patch) || typeof patch !== 'object') {
      throw codedError('updateIssue mutator must return a plain object or null', ERR_VALIDATION);
    }
    return patch;
  };
  const skippedResult = (cur) => ({ issue: cur, frontCoverChanged: false });
  const needsRenumber = !skipRenumber
    && (isMutator || 'seasonId' in patchOrMutator || 'arcPosition' in patchOrMutator);
  if (!needsRenumber) {
    return withLiveIssueWrite(id, async (cur) => {
      const patch = await resolvePatch(cur);
      if (!patch) return skippedResult(cur);
      const merged = mergeIssuePatch(cur, patch, updatedAt);
      await saveIssueNow(merged);
      emitRecordUpdated('series', merged.seriesId);
      return {
        issue: merged,
        frontCoverChanged: frontCoverFilename(cur) !== frontCoverFilename(merged),
      };
    }).then(returnIssueAfterCoverRefresh);
  }

  return withLiveIssueWrite(id, async (cur, state, index) => {
    const patch = await resolvePatch(cur);
    if (!patch) return skippedResult(cur);
    const merged = mergeIssuePatch(cur, patch, updatedAt);
    state.issues[index] = merged;
    // A seasonId move affects both source and destination volumes, so full
    // renumber. An arcPosition change only reorders within the current volume.
    if ('seasonId' in patch && cur.seasonId !== merged.seasonId) {
      await renumberAndSave(state, merged.seriesId, [merged]);
    } else if ('arcPosition' in patch && cur.arcPosition !== merged.arcPosition) {
      await renumberAndSave(state, merged.seriesId, [merged], merged.seasonId || UNSCOPED_ANCHOR);
    } else {
      await saveIssueNow(merged);
    }
    // Issues are exported as part of their parent series — re-export the
    // series so any active subscription picks up the issue change.
    emitRecordUpdated('series', merged.seriesId);
    return {
      issue: merged,
      frontCoverChanged: frontCoverFilename(cur) !== frontCoverFilename(merged),
    };
  }, { withSiblings: true }).then(returnIssueAfterCoverRefresh);
}

export function deleteIssue(id) {
  // Soft-delete — same tombstone-in-record pattern as universes/series. The
  // record stays on disk with `deleted: true` so the next sync propagates the
  // delete to peers; the orchestrator's GC sweep prunes it once all peers ack.
  // `renumberInline` filters tombstones, so surviving issues stay contiguous.
  return withLiveIssueWrite(id, async (cur, state, index) => {
    const seriesId = cur.seriesId;
    const now = new Date().toISOString();
    const tombstone = { ...cur, deleted: true, deletedAt: now, updatedAt: now };
    state.issues[index] = tombstone;
    await renumberAndSave(state, seriesId, [tombstone], cur.seasonId || UNSCOPED_ANCHOR);
    // Series export bundles every issue, so a deletion is an update on the
    // parent series for any active share-bucket subscription.
    emitRecordUpdated('series', seriesId);
    return { id, seriesId };
  }, { withSiblings: true }).then(async (result) => {
    // The deleted issue may have owned the series' list thumbnail
    // (`series.coverImage`). Recompute outside the queue (it reads fresh
    // post-delete state) so the Pipeline list falls back to the next eligible
    // cover instead of pointing at a tombstone. Dynamic import dodges the
    // static cycle (seriesCoverImage → issues). Best-effort — a cosmetic
    // thumbnail must never fail the delete.
    const { refreshSeriesCoverImage } = await import('./seriesCoverImage.js');
    await refreshSeriesCoverImage(result.seriesId).catch(() => {});
    return { id: result.id };
  });
}
