/**
 * Pipeline — Series targeted field-level mutations (arc field locks, derived
 * cover thumbnail stamping, and serialized per-season patches).
 *
 * Extracted from `series.js` (#21780).
 */

import { emitRecordUpdated } from '../sharing/recordEvents.js';
import { isStr } from '../../lib/textUtils.js';
import { codedError } from '../../lib/codedError.js';
import { ARC_LOCKABLE_FIELDS } from '../../lib/pipeline/pipelineSeriesConfig.js';
import {
  seriesStore as store,
  sanitizeSeries,
  ERR_NOT_FOUND,
  ERR_VALIDATION,
  COVER_IMAGE_MAX,
} from './seriesSanitize.js';

export async function setArcFieldLock(id, field, locked) {
  if (!ARC_LOCKABLE_FIELDS.includes(field)) {
    throw codedError(`Unknown arc lock field: ${field}`, ERR_VALIDATION);
  }
  return store().queueRecordWrite(id, async () => {
    const cur = await store().loadOne(id);
    if (!cur) throw codedError(`Series not found: ${id}`, ERR_NOT_FOUND);
    if (cur.deleted) throw codedError(`Series not found: ${id}`, ERR_NOT_FOUND);
    const arcFields = { ...(cur.locked?.arcFields || {}) };
    if (locked === true) arcFields[field] = true;
    else delete arcFields[field];
    const nextLocked = { ...(cur.locked || {}) };
    if (Object.keys(arcFields).length > 0) nextLocked.arcFields = arcFields;
    else delete nextLocked.arcFields;
    const next = sanitizeSeries({
      ...cur,
      locked: nextLocked,
      updatedAt: new Date().toISOString(),
    });
    if (!next) throw codedError('Invalid series payload', ERR_VALIDATION);
    await store().saveOneNow(next.id, next);
    emitRecordUpdated('series', next.id);
    return next;
  });
}

/**
 * Stamp the derived cover thumbnail (a rendered volume/issue cover filename)
 * onto the series record so the pipeline list can show a thumbnail without
 * scanning issues at read time. Server-set/derived only — see
 * seriesCoverImage.refreshSeriesCoverImage for the recompute that calls this.
 *
 * No-op (no write, no `recordUpdated` emit) when the value is unchanged so
 * repeat cover renders for an already-decorated series don't churn the record
 * or re-broadcast to peers. Mirrors the empty-patch fast-path in
 * `updateSeasonOnSeries`.
 */
export async function setSeriesCoverImage(id, filename) {
  const next = isStr(filename) && filename ? filename.slice(0, COVER_IMAGE_MAX) : null;
  return store().queueRecordWrite(id, async () => {
    const cur = await store().loadOne(id);
    if (!cur) throw codedError(`Series not found: ${id}`, ERR_NOT_FOUND);
    if (cur.deleted) throw codedError(`Series not found: ${id}`, ERR_NOT_FOUND);
    if ((cur.coverImage || null) === next) return cur; // no-op guard
    const merged = sanitizeSeries({ ...cur, coverImage: next, updatedAt: new Date().toISOString() });
    if (!merged) throw codedError('Invalid series payload', ERR_VALIDATION);
    await store().saveOneNow(merged.id, merged);
    emitRecordUpdated('series', merged.id);
    return merged;
  });
}

/**
 * Apply a structured patch to one season inside a series. Routes through the
 * per-series collection-store queue so a season-cover render PATCH, the
 * season-cover filename hook landing, and a user-driven season metadata edit
 * all serialize against the same series record. Returns the updated series.
 *
 * Throws `PIPELINE_SEASON_NOT_FOUND` (the seasons-service ERR_NOT_FOUND
 * value, inlined here to avoid a circular import seasons → series → seasons)
 * when the season is missing so the season-resource routes surface a 404
 * with "Season not found" rather than "Series not found".
 */
export async function updateSeasonOnSeries(seriesId, seasonId, patchFn) {
  return store().queueRecordWrite(seriesId, async () => {
    const cur = await store().loadOne(seriesId);
    if (!cur) throw codedError(`Series not found: ${seriesId}`, ERR_NOT_FOUND);
    if (cur.deleted) throw codedError(`Series not found: ${seriesId}`, ERR_NOT_FOUND);
    const seasons = Array.isArray(cur.seasons) ? cur.seasons : [];
    const seasonIdx = seasons.findIndex((s) => s.id === seasonId);
    if (seasonIdx < 0) {
      throw codedError(`Season not found: ${seasonId}`, 'PIPELINE_SEASON_NOT_FOUND');
    }
    const existing = seasons[seasonIdx];
    const patched = patchFn(existing);
    // No-op short-circuit: `patchFn` returning `null`/`undefined` (or an empty
    // object) means "nothing changed" — typically a filename-hook racing a
    // newer job. Without this guard, every late completion event bumps
    // `season.updatedAt`, rewrites the series file, and re-broadcasts
    // `recordUpdated('series', …)`, which schedules a share re-export and
    // makes LWW comparisons noisy. Mirrors the empty-patch fast-path the
    // issues-side `updateStageWithLatest` already has.
    if (!patched || (typeof patched === 'object' && Object.keys(patched).length === 0)) {
      return cur;
    }
    const nextSeasons = [...seasons];
    // Force a fresh updatedAt on the touched season so LWW comparisons fire.
    nextSeasons[seasonIdx] = { ...existing, ...patched, updatedAt: new Date().toISOString() };
    const merged = sanitizeSeries({
      ...cur,
      seasons: nextSeasons,
      updatedAt: new Date().toISOString(),
    });
    if (!merged) throw codedError('Invalid series payload after season patch', ERR_VALIDATION);
    await store().saveOneNow(merged.id, merged);
    emitRecordUpdated('series', merged.id);
    return merged;
  });
}
