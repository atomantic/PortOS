/**
 * Writers Room — work CRUD, media collections, links and live-mode usage; re-exports the split-out modules.
 *
 * Metadata is persisted via the storage dispatcher (./store.js): PostgreSQL on a
 * normal install, or the legacy JSON layout on the dev/test file escape hatch.
 * Draft PROSE BODIES always stay on disk as works/<workId>/drafts/<id>.md.
 * A work manifest holds metadata + the active-draft pointer + drafts[]; see
 * docs/features/writers-room.md.
 *
 * Storage: `file-primary` (draft `.md` bodies; metadata rows are `db-primary`) —
 * federated through the Writers Room peer sync (sync.js ships bodies as assets).
 * Long prose stays an editable file; the DB only indexes it.
 */

import { ServerError } from '../../lib/errorHandler.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { writersRoomWorksQuerySchema } from '../../lib/pipeline/pipelineValidation.js';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { atomicWrite, ensureDir, rmGuarded } from '../../lib/fileUtils.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { afterTransactionCommit } from '../../lib/db.js';
import { isSafeHref } from '../../lib/isSafeHref.js';
import { isFilmPosterFile } from '../../lib/writersRoomValidation.js';
import { WORK_KINDS, WORK_STATUSES } from '../../lib/writersRoomPresets.js';
import { sanitizeVoiceExemplars } from '../../lib/styleGuide.js';
import { emitRecordUpdated, emitRecordDeleted, autoSubscribeRecordToAllPeers } from '../sharing/recordEvents.js';
import { applyFilmPosters, nowIso, badRequest, notFound, wrWorkDir, wrDraftPath, queueWorkWrite } from './_shared.js';
import { writersRoomStore } from './store.js';
import { WRITERS_ROOM_WORK_KIND } from './syncLogic.js';
import { publishFilmWorkFiles } from './filmBundleWorkFiles.js';
import { buildDraftMeta } from './drafts.js';
import { getWork, saveManifest, announceWorkChanged } from './workManifest.js';
import { readScriptText, matchingScriptLine } from './search/scriptText.js';

// Extracted concerns are re-exported so existing importers keep working.
export { countWords, contentHash, buildSegmentIndex, segmentEvidenceRefs, renderWorkCharacterEvolutions, renderWorkVoiceGuide } from './textIndex.js';
export { getWork, getWorkForEditor, getWorkWithBody, draftTextPending, ERR_DRAFT_TEXT_PENDING } from './workManifest.js';
export { listFolders, createFolder, deleteFolder, restoreFolder } from './folders.js';
export {
  ERR_DRAFT_CONFLICT, saveDraftBody, editActiveDraftBody, editDescendantDraftBody, announceFilmTakeSkipped, onceDraftTextArrives,
  applyPulledDraftBody, snapshotDraft, setActiveDraft, saveDraftSoundtrack, saveDraftFinishing, saveDraftPreviz,
} from './drafts.js';
export {
  listExercises, createExercise, finishExercise, promoteExercise, discardExercise, EXERCISE_RESTORABLE, restoreExercise,
} from './exercises.js';

const store = () => writersRoomStore();

// Hold queueWorkWrite for the entire read/body-write/manifest-write cycle, never
// just saveManifest; saveManifest stays unqueued so composite workflows cannot
// re-enter the queue.

// ---------- work CRUD ----------

// Lazy-import to break a circular dep (mediaCollections doesn't import us, but
// importing it at module-top would still be fine; the function-level import
// just keeps this helper self-contained next to its caller).
export async function ensureWorkMediaCollection(workId) {
  return queueWorkWrite(workId, async () => {
    const manifest = await getWork(workId);
    const { getCollection, createCollection, ERR_NOT_FOUND } = await import('../mediaCollections.js');
    if (manifest.mediaCollectionId) {
      const existing = await getCollection(manifest.mediaCollectionId).catch((err) => {
        // The collection was deleted out-of-band — drop the stale id and recreate.
        if (err?.code === ERR_NOT_FOUND) return null;
        throw err;
      });
      if (existing) return existing;
    }
    const collection = await createCollection({
      name: `Writers Room: ${manifest.title}`.slice(0, 80),
      description: `Auto-generated images for "${manifest.title}"`,
      // Machine-provisioned bucket — this work's renders land here without the
      // user ever asking for a collection (#3311).
      source: 'auto',
    });
    await saveManifest(workId, { ...manifest, mediaCollectionId: collection.id, updatedAt: nowIso() });
    return collection;
  });
}

/** Re-point works filing into any of `fromIds` at collection `toId` (a collection join). */
export async function repointWorkMediaCollections(fromIds, toId) {
  const from = new Set(fromIds);
  const works = (await store().listWorkHeaders()).filter(({ mediaCollectionId }) => from.has(mediaCollectionId));
  for (const { id } of works) {
    await queueWorkWrite(id, async () => {
      const manifest = await getWork(id);
      if (!from.has(manifest.mediaCollectionId)) return;
      await saveManifest(id, { ...manifest, mediaCollectionId: toId, updatedAt: nowIso() });
    });
  }
  return works.length;
}

export async function listWorks() {
  return (await applyFilmPosters(await store().listWorkSummaries()))
    .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
}

// Membership snapshots retain IDs only, never prose or draft histories. They are
// process-local and expire after five minutes (including after a server restart).
const workSnapshots = new Map();
const SNAPSHOT_TTL = 5 * 60 * 1000;
const MAX_SNAPSHOTS = 32;
// Shorter queries match titles only: a two-letter query would match nearly every script.
const SCRIPT_SEARCH_MIN_CHARS = 3;

const titleMatches = (work, lower) => work.title.toLowerCase().includes(lower);

// Titles first, then works whose active draft body contains the query. `filters.q` is the
// title-only match both backends already implement.
async function listOrderedWorkIdsWithScripts(filters) {
  const titleIds = await store().listOrderedWorkIds(filters);
  if (!filters.q || filters.q.length < SCRIPT_SEARCH_MIN_CHARS) return titleIds;
  const lower = filters.q.toLowerCase();
  const titled = new Set(titleIds);
  const others = (await store().listOrderedWorkIds({ ...filters, q: undefined })).filter(id => !titled.has(id));
  const works = await store().listWorkSummaries(others);
  const texts = await mapWithConcurrency(works, 4, work => readScriptText(work).catch(() => ''));
  return [...titleIds, ...works.filter((_, i) => texts[i].toLowerCase().includes(lower)).map(work => work.id)];
}

// A row found by its script (not its title) carries the line that matched.
async function withScriptMatches(items, q) {
  if (!q || q.length < SCRIPT_SEARCH_MIN_CHARS) return items;
  const lower = q.toLowerCase();
  return mapWithConcurrency(items, 4, async (work) => {
    if (titleMatches(work, lower)) return work;
    const scriptMatch = matchingScriptLine(await readScriptText(work).catch(() => ''), lower);
    return scriptMatch ? { ...work, scriptMatch } : work;
  });
}

export async function listWorksPage(query = {}) {
  const { limit, offset, cursor, ...filters } = writersRoomWorksQuerySchema.parse(query);
  const now = Date.now();
  for (const [id, entry] of workSnapshots) if (entry.expires <= now) workSnapshots.delete(id);
  let snapshot;
  let position = offset;
  if (cursor) {
    const [id, index] = cursor.split('.');
    snapshot = workSnapshots.get(id);
    if (!snapshot) throw new ServerError('Library page expired. Restart the library to continue.', {
      status: 409, code: 'CURSOR_EXPIRED',
    });
    position = Number(index);
    if (!Number.isSafeInteger(position) || position > snapshot.ids.length) {
      throw new ServerError('Invalid library cursor', { status: 400, code: 'INVALID_CURSOR' });
    }
  } else {
    snapshot = { id: randomUUID(), q: filters.q, ids: await listOrderedWorkIdsWithScripts(filters), expires: now + SNAPSHOT_TTL };
    while (workSnapshots.size >= MAX_SNAPSHOTS) workSnapshots.delete(workSnapshots.keys().next().value);
    workSnapshots.set(snapshot.id, snapshot);
  }
  const ids = snapshot.ids.slice(position, position + limit);
  const items = await withScriptMatches(await applyFilmPosters(await store().listWorkSummaries(ids)), snapshot.q);
  const next = position + ids.length;
  return { items, total: snapshot.ids.length, limit, offset: position,
    nextCursor: next < snapshot.ids.length ? `${snapshot.id}.${next}` : null };
}

/**
 * How many works listWorks() would return — without rebuilding a single
 * manifest (#2729). A `COUNT(*)` on PG; the shared live-set read on the file
 * backend. Tombstones are excluded on both, exactly as listWorks filters them.
 *
 * Use this for a tally (the Wordsmith skill's engagement score) so
 * `(await listWorks()).length` — two queries plus every work's drafts[] — never
 * has to run just to produce a number.
 */
export async function countWorks() {
  return store().countWorks();
}


/** `body` is the first draft's text, stored exactly as given. */
export async function createWork({ folderId = null, title, kind = 'short-story', universeId = null, body = '' }) {
  if (!title || !title.trim()) throw badRequest('Work title required');
  if (!WORK_KINDS.includes(kind)) throw badRequest(`Invalid kind: ${kind}`);
  if (folderId) {
    const folders = await store().listFolders();
    if (!folders.find((f) => f.id === folderId)) throw notFound('Folder');
  }
  const id = `wr-work-${randomUUID()}`;
  const draftId = `wr-draft-${randomUUID()}`;
  const now = nowIso();
  const manifest = {
    id,
    folderId,
    title: title.trim(),
    kind,
    ...(universeId ? { universeId } : {}),
    status: 'drafting',
    activeDraftVersionId: draftId,
    drafts: [buildDraftMeta(body, {
      id: draftId,
      label: 'Draft 1',
      contentFile: `drafts/${draftId}.md`,
      createdAt: now,
      createdFromVersionId: null,
    }, kind)],
    createdAt: now,
    updatedAt: now,
  };
  // The first draft body and the manifest naming it are one backup-admitted
  // workflow (#9982): a snapshot never dumps a work whose draft file its copy missed.
  await withBackupAssetPublication(async () => {
    await ensureDir(`${wrWorkDir(id)}/drafts`);
    await atomicWrite(wrDraftPath(id, draftId), body);
    await saveManifest(id, manifest);
  });
  announceWorkChanged(id, draftId, 'meta');
  // Auto-subscribe every writersRoomWorks-enabled peer so brand-new works (and
  // their later tombstones) propagate without waiting for a reconnect (#1565).
  autoSubscribeRecordToAllPeers(WRITERS_ROOM_WORK_KIND, id).catch(() => {});
  return manifest;
}

/** Persist a validated Film import under fresh IDs; callers hold the backup publication lease. */
export function createImportedFilmWork({ id, title, kind, status, releaseUrl, posterFile, moodBoardId, universeId, style, drafts, activeDraftVersionId, bibles, provenance, mediaCollectionId, client, timestamp }) {
  return queueWorkWrite(id, async () => withBackupAssetPublication(async () => {
    const directory = wrWorkDir(id);
    if (client) {
      const { rowCount } = await client.query('SELECT id FROM writers_room_works WHERE id = $1', [id]);
      if (rowCount) throw new ServerError('Film import ID already exists', { status: 409, code: 'FILM_BUNDLE_CONFLICT' });
    } else if (await store().readWork(id, { includeDeleted: true })) throw new ServerError('Film import ID already exists', { status: 409, code: 'FILM_BUNDLE_CONFLICT' });
    const now = timestamp ?? nowIso();
    const manifest = { id, folderId: null, title, kind, status, ...(releaseUrl ? { releaseUrl } : {}), ...(posterFile ? { posterFile } : {}), ...(moodBoardId ? { moodBoardId } : {}), ...(universeId ? { universeId } : {}), ...style, activeDraftVersionId, ...(mediaCollectionId ? { mediaCollectionId } : {}),
      drafts: drafts.map(({ body, ...meta }) => buildDraftMeta(body, meta, kind)), createdAt: now, updatedAt: now, filmBundle: provenance };
    if (client) {
      await publishFilmWorkFiles({ id, drafts, bibles, timestamp: now });
      const { persistWorkTx } = await import('./db.js');
      await persistWorkTx(client, manifest, { insertOnly: true });
      afterTransactionCommit(client, () => {
        emitRecordUpdated(WRITERS_ROOM_WORK_KIND, id);
        announceWorkChanged(id, activeDraftVersionId, 'meta');
      });
    } else {
      await ensureDir(dirname(directory));
      try { await mkdir(directory); }
      catch (error) {
        if (error.code === 'EEXIST') throw new ServerError('Film import directory already exists', { status: 409, code: 'FILM_BUNDLE_CONFLICT' });
        throw error;
      }
      await ensureDir(`${directory}/drafts`);
      for (const draft of drafts) await atomicWrite(wrDraftPath(id, draft.id), draft.body);
      for (const [filename, key] of [['characters.json', 'characters'], ['places.json', 'places'], ['objects.json', 'objects']]) {
        if (bibles[key].length) await atomicWrite(`${directory}/${filename}`, { [key]: bibles[key], updatedAt: now });
      }
      await saveManifest(id, manifest);
      announceWorkChanged(id, activeDraftVersionId, 'meta');
    }
    return manifest;
  }));
}

// Default Phase 5 live-mode config. Stored on the manifest only once the user
// opts in; readers (the suggest path) fall back to this when the field is
// absent. `usage` is the server-tracked daily budget counter for text
// suggestions; `renderUsage` is the distinct counter for live render previews
// (renders cost materially more than text, so they get their own budget knob
// `dailyRenderBudget`). Neither counter is accepted from the client (updateWork
// strips both; only recordLiveModeUsage / recordLiveModeRenderUsage write them).
export const DEFAULT_LIVE_MODE = Object.freeze({
  enabled: false,
  debounceMs: 2500,
  dailyCallBudget: 100,
  dailyRenderBudget: 20,
  usage: Object.freeze({ date: null, count: 0 }),
  renderUsage: Object.freeze({ date: null, count: 0 }),
});

function resolveUsageCounter(stored) {
  return {
    date: typeof stored?.date === 'string' ? stored.date : null,
    count: Number.isInteger(stored?.count) ? stored.count : 0,
  };
}

export function resolveLiveMode(manifest) {
  const stored = manifest?.liveMode || {};
  return {
    enabled: stored.enabled === true,
    debounceMs: Number.isInteger(stored.debounceMs) ? stored.debounceMs : DEFAULT_LIVE_MODE.debounceMs,
    dailyCallBudget: Number.isInteger(stored.dailyCallBudget) ? stored.dailyCallBudget : DEFAULT_LIVE_MODE.dailyCallBudget,
    dailyRenderBudget: Number.isInteger(stored.dailyRenderBudget) ? stored.dailyRenderBudget : DEFAULT_LIVE_MODE.dailyRenderBudget,
    usage: resolveUsageCounter(stored.usage),
    renderUsage: resolveUsageCounter(stored.renderUsage),
  };
}


// Fields updateWork takes key by key from a patch. Each must also be classified
// for conflict restore (see the guard in lib/conflictJournal.test.js).
export const WORK_PATCHABLE_FIELDS = Object.freeze(['title', 'folderId', 'kind', 'status', 'imageStyle', 'releaseUrl', 'posterFile', 'moodBoardId', 'universeId']);

export async function updateWork(id, patch) {
  return queueWorkWrite(id, async () => {
    const manifest = await getWork(id);
    const next = { ...manifest, updatedAt: nowIso() };
    for (const key of WORK_PATCHABLE_FIELDS) {
      if (patch[key] === undefined) continue;
      if (key === 'kind' && !WORK_KINDS.includes(patch.kind)) throw badRequest(`Invalid kind: ${patch.kind}`);
      if (key === 'status' && !WORK_STATUSES.includes(patch.status)) throw badRequest(`Invalid status: ${patch.status}`);
      if (key === 'releaseUrl') {
        if (patch.releaseUrl === '') delete next.releaseUrl;
        else if (isSafeHref(patch.releaseUrl) && patch.releaseUrl.length <= 500) next.releaseUrl = patch.releaseUrl;
        else throw badRequest('releaseUrl must be an http(s) URL');
        continue;
      }
      if (key === 'posterFile') {
        if (patch.posterFile === '') delete next.posterFile;
        else if (isFilmPosterFile(patch.posterFile)) next.posterFile = patch.posterFile;
        else throw badRequest('posterFile must be a gallery image filename');
        continue;
      }
      // A null link or style is removed rather than stored, so works without one carry no key (summaries and sync stay unchanged).
      if (['moodBoardId', 'universeId', 'imageStyle'].includes(key) && patch[key] === null) { delete next[key]; continue; }
      next[key] = patch[key];
    }
    // liveMode is a partial merge (the UI PATCHes one knob at a time) onto the
    // resolved current config — and the client-supplied usage counters are
    // dropped so a crafted PATCH can't reset the server-side daily budgets. Only
    // the user-editable knobs flow through; both server-owned counters carry over.
    if (patch.liveMode !== undefined && patch.liveMode !== null) {
      const current = resolveLiveMode(manifest);
      const p = patch.liveMode;
      next.liveMode = {
        enabled: typeof p.enabled === 'boolean' ? p.enabled : current.enabled,
        debounceMs: Number.isInteger(p.debounceMs) ? p.debounceMs : current.debounceMs,
        dailyCallBudget: Number.isInteger(p.dailyCallBudget) ? p.dailyCallBudget : current.dailyCallBudget,
        dailyRenderBudget: Number.isInteger(p.dailyRenderBudget) ? p.dailyRenderBudget : current.dailyRenderBudget,
        usage: current.usage,
        renderUsage: current.renderUsage,
      };
    }
    // Voice exemplars / anti-exemplars (#2179 Writers Room parity). Sanitized
    // through the SAME helper the series style guide uses (drops empty passages,
    // trims to the char caps, caps the list at 3). Key present → replace (an
    // explicit `[]` clears); key absent → carry the stored value untouched. These
    // are consumed by the live-continuation prompt and the Phase 9 polish loop's
    // revision brief so a freeform work anchors its voice the same way a series
    // does.
    if (patch.voiceExemplars !== undefined) {
      next.voiceExemplars = sanitizeVoiceExemplars(patch.voiceExemplars);
    }
    if (patch.voiceAntiExemplars !== undefined) {
      next.voiceAntiExemplars = sanitizeVoiceExemplars(patch.voiceAntiExemplars);
    }
    // Trim title and reject if it becomes empty after trim — keeps parity with
    // createWork's "title required" guard so a PATCH can't blank a title out.
    if (patch.title !== undefined) {
      const trimmed = String(patch.title ?? '').trim();
      if (!trimmed) throw badRequest('Work title required');
      next.title = trimmed;
    }
    // folderId can be set to a real folder id or to null (unfile the work).
    // Anything else would orphan it from the library tree.
    if (patch.folderId !== undefined && patch.folderId !== null) {
      const folders = await store().listFolders();
      if (!folders.find((f) => f.id === patch.folderId)) throw notFound('Folder');
    }
    await saveManifest(id, next);
    announceWorkChanged(id, null, 'meta');
    return next;
  });
}


/**
 * Bidirectional bridge link: record that this work was promoted to a pipeline
 * series + first issue. Set once by `promoteToPipeline`; the WR side reads it
 * to render the "Open in pipeline" CTA on the work detail page. Distinct from
 * `updateWork` because the link isn't user-editable. Pass `null` to unlink.
 */
export async function linkToPipeline(id, { seriesId = null, issueId = null } = {}) {
  return queueWorkWrite(id, async () => {
    const manifest = await getWork(id);
    const next = {
      ...manifest,
      pipelineSeriesId: seriesId ? String(seriesId).slice(0, 64) : null,
      pipelineIssueId: issueId ? String(issueId).slice(0, 64) : null,
      updatedAt: nowIso(),
    };
    await saveManifest(id, next);
    return next;
  });
}

/**
 * Bidirectional bridge link: record that this work seeded a Creative Director
 * project (Phase 5 CD-bridge slice). Set once by liveDirector.sendToCreativeDirector;
 * the WR side reads it to render the "Open in Creative Director" CTA on the work
 * detail page. Distinct from `updateWork` because the link isn't user-editable
 * (the allow-list in updateWork excludes it, so a crafted PATCH can't set it).
 * Mirrors `linkToPipeline`. Pass `null` to unlink.
 */
export async function linkToCreativeDirector(id, { projectId = null } = {}) {
  return queueWorkWrite(id, async () => {
    const manifest = await getWork(id);
    const next = {
      ...manifest,
      cdProjectId: projectId ? String(projectId).slice(0, 64) : null,
      updatedAt: nowIso(),
    };
    await saveManifest(id, next);
    return next;
  });
}

// UTC day key (YYYY-MM-DD) for the daily budget window. UTC (not local) so the
// reset boundary is deterministic across machines a single user federates.
// Exported so the live-director's pre-call budget check compares against the
// same boundary recordLiveModeUsage rolls over on.
export function utcDayKey() {
  return nowIso().slice(0, 10);
}

/**
 * Bump the live-mode daily usage counter for a work, rolling over to a fresh
 * count when the stored date is not today (UTC). Set once per successful
 * suggest call by the live-director path — distinct from `updateWork` because
 * the counter is server-owned, not user-editable. Returns the resolved live
 * config with the new usage so the caller can echo remaining budget.
 */
export async function recordLiveModeUsage(id) {
  return queueWorkWrite(id, async () => {
    const manifest = await getWork(id);
    const live = resolveLiveMode(manifest);
    const today = utcDayKey();
    const count = live.usage.date === today ? live.usage.count + 1 : 1;
    const nextLive = { ...live, usage: { date: today, count } };
    // Do NOT bump updatedAt: this counter is a local-only daily budget (never
    // announced, #1565). updatedAt is the federation LWW key, so advancing it here
    // would let a local counter bump on one peer win LWW over a real manuscript
    // edit pushed from another — silently dropping the edit. Preserving updatedAt
    // keeps the counter local without disturbing the merge order.
    await saveManifest(id, { ...manifest, liveMode: nextLive }, { announce: false });
    return nextLive;
  });
}

/**
 * Bump the live-mode daily RENDER usage counter for a work, rolling over to a
 * fresh count on a new UTC day. Distinct from `recordLiveModeUsage` because
 * render previews carry a different cost profile and their own budget knob
 * (`dailyRenderBudget`). Set once per reserved render-preview by the
 * live-director path. Returns the resolved live config with the new
 * `renderUsage` so the caller can echo remaining render budget.
 */
export async function recordLiveModeRenderUsage(id) {
  return queueWorkWrite(id, async () => {
    const manifest = await getWork(id);
    const live = resolveLiveMode(manifest);
    const today = utcDayKey();
    const count = live.renderUsage.date === today ? live.renderUsage.count + 1 : 1;
    const nextLive = { ...live, renderUsage: { date: today, count } };
    // Same as recordLiveModeUsage above: a local-only render-budget bump must not
    // advance the federation LWW key (updatedAt) and risk dropping a peer's edit.
    await saveManifest(id, { ...manifest, liveMode: nextLive }, { announce: false });
    return nextLive;
  });
}

export async function deleteWork(id) {
  return queueWorkWrite(id, async () => {
    // 404 the caller if the manifest is missing; rm() with force:true would
    // silently succeed on a non-existent dir and the user gets no signal.
    // Tolerate CORRUPTED_MANIFEST so a user can recover from on-disk corruption
    // by deleting the work via the API/UI instead of resorting to `rm -rf`.
    let corrupt = false;
    await getWork(id).catch((err) => {
      if (err?.code === 'CORRUPTED_MANIFEST') {
        console.warn(`⚠️  wr: deleting work ${id} despite corrupted manifest`);
        corrupt = true;
        return;
      }
      throw err;
    });
    if (corrupt) {
      // A tombstone needs a parseable manifest to soft-delete + federate, but a
      // corrupt manifest can't be sanitized for the wire anyway (sanitizeWorkForSync
      // would drop it), so it was never syncable. Hard-remove the dir so the API's
      // "delete a broken work to recover" path still works (the soft-delete store
      // call would otherwise no-op on the unreadable manifest and strand it).
      await withBackupAssetPublication(() => rmGuarded(wrWorkDir(id), { recursive: true, force: true }));
      announceWorkChanged(id, null, 'meta');
      return { ok: true };
    }
    // Soft-delete tombstone (#1565) so the deletion federates and an out-of-date
    // peer can't resurrect the work via the LWW merge. The work row/manifest + its
    // draft rows + the on-disk .md bodies all stay until tombstone GC hard-prunes
    // them (sync.js pruneTombstonedWorks). The record drops out of every user-facing
    // read immediately (readWork/listWorks filter `deleted`).
    await store().deleteWork(id);
    // Push the tombstone to subscribed peers immediately.
    emitRecordDeleted(WRITERS_ROOM_WORK_KIND, id);
    announceWorkChanged(id, null, 'meta');
    return { ok: true };
  });
}

