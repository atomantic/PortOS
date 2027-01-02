// Writers Room drafts — draft body persistence, lineage edits, version snapshots and the Film soundtrack/finishing/previz slot saves, all under the per-work write queue.

import { isTimelineImportWorkId } from '../../lib/film/timelineImportIdentity.js';
import { ServerError } from '../../lib/errorHandler.js';
import { randomUUID } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { isDeepStrictEqual } from 'node:util';
import { readFile, rm } from 'node:fs/promises';
import { filmScript, stableFilmShotIds } from '../../lib/film/filmScript.js';
import { applyShotPatch, cleanShotFinishing } from '../../lib/film/shotFinishing.js';
import { unknownShotMessage } from '../../lib/film/shotEditRefusal.js';
import { shotTextPatchProblem } from '../../lib/film/shotTextPatch.js';
import { cleanCameraSetups } from '../../lib/film/camera/filmCameraSetups.js';
import { isDefaultFrame, normalizeFrame } from '../../lib/film/filmFrame.js';
import { filmLookFromInput, isFilmLookNeutral } from '../../lib/film/filmLook.js';
import { filmDraftSummary } from '../../lib/film/filmDraftSummary.js';
import { trackFilenames } from '../../lib/film/soundtrack/takes.js';
import { atomicWrite } from '../../lib/fileUtils.js';
import { writersRoomEvents } from '../writersRoomEvents.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { journalConflict, WRITERS_ROOM_DRAFT_BODY_CONFLICT_KIND } from '../../lib/conflictJournal.js';
import { parseTsMs } from '../../lib/lwwTimestamp.js';
import { countWords } from '../../lib/textUtils.js';
import { statMusicTrack } from '../pipeline/musicLibrary.js';
import { nowIso, badRequest, notFound, wrDraftPath, queueWorkWrite } from './_shared.js';
import { contentHash, buildSegmentIndex } from './textIndex.js';
import {
  announceWorkChanged, draftTextPending, getWork, getWorkWithBody, isDraftTextPending, loadManifest, readActiveDraftText, readDraftFile, saveManifest,
} from './workManifest.js';

export const ERR_DRAFT_CONFLICT = 'DRAFT_CONFLICT';

// A screenplay draft also carries its Film progress summary so the library lists
// runtime and coverage without reading a body. It refreshes on the next save of
// each draft; a non-screenplay or shot-less body keeps none.
export function buildDraftMeta(text, base = {}, kind) {
  const rest = { ...base };
  delete rest.film;
  const film = kind === 'screenplay' ? filmDraftSummary(text) : null;
  return {
    ...rest,
    contentHash: contentHash(text),
    wordCount: countWords(text),
    segmentIndex: buildSegmentIndex(text),
    ...(film ? { film } : {}),
  };
}

// The draft body replaces its .md in place and the manifest row records its new
// hash, word count and segment index, so the pair is one backup-admitted workflow
// (#9982): a cut never copies the old prose beside a row that describes the new.
export function saveDraftBody(workId, body, options) {
  return queueWorkWrite(workId, () => saveDraftBodyNow(workId, body, options));
}

// A track that follows the shots plays a file built from them, so a save that moves a shot starts the next build. The save never waits for it.
function shotsSaved(workId, draft) {
  if (!draft.soundtrack?.tracks?.some((track) => track.followShots)) return;
  import('./film/followShotsBuild.js').then(({ rebuildFollowShots }) => rebuildFollowShots(workId, draft.id))
    .catch((error) => console.warn(`⚠️ wr: Follow shots build not started: ${error.message}`));
}

// A snapshot can have identical text and a different owner. Check both
// under the same work queue as the write, including when taking a snapshot.
// `current` is what `readActiveDraftText` read: the row alone cannot tell that its text has not arrived.
function checkActiveDraft(manifest, current, { baseDraft, replacePendingText = false }) {
  const active = manifest.drafts.find(item => item.id === manifest.activeDraftVersionId);
  const conflict = () => new ServerError('This draft changed elsewhere. Keep a copy of your edits and reload the latest version.', {
    status: 409, code: ERR_DRAFT_CONFLICT,
  });
  if (baseDraft && active?.id !== baseDraft.id) throw conflict();
  if (current.textPending && !replacePendingText) throw draftTextPending();
  // For a pending draft an editor holds the hash of the text it was given (see `getWorkForEditor`).
  const currentHash = current.textPending ? contentHash(current.body) : active?.contentHash;
  if (baseDraft && currentHash !== baseDraft.contentHash) throw conflict();
}

// What is in a draft's file, or null while it has none.
const readDraftBytes = (path) => readFile(path).catch((err) => {
  if (err.code === 'ENOENT') return null;
  throw err;
});

/**
 * An editor save sends `baseDraft`; `replacePendingText` lets it replace a text that has not arrived yet.
 * A write to the active draft without `baseDraft` passes `replacePendingText: false` to be refused then too.
 * `finishing`, `soundtrack` and `previz` replace those settings in the same manifest write; absent ones stay.
 * `origin` is the tab that saves and applies the reply (`announceWorkChanged`), here and in the slot saves below.
 */
export function saveDraftBodyNow(workId, body, { referencedIngredientIds, draftId, expectedContentHash, baseDraft, replacePendingText, finishing, soundtrack, previz, origin } = {}) {
  return withBackupAssetPublication(async () => {
    const manifest = await getWork(workId);
    if (baseDraft || replacePendingText === false) checkActiveDraft(manifest, await readActiveDraftText(manifest), { baseDraft, replacePendingText });
    const targetId = draftId ?? manifest.activeDraftVersionId;
    if (!targetId) throw badRequest('Work has no active draft');
    const draftIdx = manifest.drafts.findIndex((d) => d.id === targetId);
    if (draftIdx < 0) throw notFound(draftId ? 'Draft version' : 'Active draft');
    // Optimistic concurrency guard: evaluated inside queueWorkWrite so a
    // concurrent manual save or peer merge cannot interleave between the check
    // and the overwrite. Omitted (`undefined`) skips the check for callers that
    // intentionally overwrite; any supplied value (including null/empty) fails
    // closed against the persisted hash.
    if (expectedContentHash !== undefined) {
      const currentHash = manifest.drafts[draftIdx].contentHash;
      if (typeof currentHash !== 'string' || currentHash !== expectedContentHash) {
        throw new ServerError('Draft was modified concurrently — refusing to overwrite', {
          status: 409,
          code: ERR_DRAFT_CONFLICT,
          context: { draftId: targetId, expectedContentHash, actualContentHash: currentHash ?? null },
        });
      }
    }
    const text = String(body ?? '');
    const path = wrDraftPath(workId, targetId);
    const previous = await readDraftBytes(path);
    await atomicWrite(path, text);
    const meta = buildDraftMeta(text, manifest.drafts[draftIdx], manifest.kind);
    // Distinguish "caller omitted the field" (preserve the existing snapshot of
    // referenced ids) from "caller passed an empty array" (the prose no longer
    // mentions any linked ingredient — clear it). An absent field must NOT wipe
    // a previously-computed reference list.
    if (Array.isArray(referencedIngredientIds)) {
      meta.referencedIngredientIds = referencedIngredientIds;
    }
    const settings = { ...(finishing && { finishing }), ...(soundtrack && { soundtrack }), ...(previz && { previz }) };
    Object.assign(meta, settings);
    manifest.drafts[draftIdx] = meta;
    // A restore must win against the current federated timestamp, even if the
    // peer's clock is ahead of this install's.
    manifest.updatedAt = draftId
      ? new Date(Math.max(Date.now(), (parseTsMs(manifest.updatedAt) ?? -Infinity) + 1)).toISOString()
      : nowIso();
    await saveManifest(workId, manifest, { ownEvent: true }).catch(async (error) => {
      // The text goes back as it was when its row cannot be written, so neither changes alone.
      await (previous === null ? rm(path, { force: true }) : atomicWrite(path, previous))
        .catch((err) => console.error(`❌ wr: draft ${targetId.slice(0, 14)}… was not saved and its old text could not be put back: ${err.message}`));
      throw error;
    });
    // One event for the whole save, so a page never applies the text without the settings that belong to it. That one
    // names no tab: no page has the settings from a reply of its own.
    if (Object.keys(settings).length) announceWorkChanged(workId, targetId, 'all');
    else announceWorkChanged(workId, targetId, 'body', origin);
    shotsSaved(workId, meta);
    console.log(`📝 wr: saved draft ${targetId.slice(0, 14)}… (${meta.wordCount} words)`);
    return { manifest, body: text };
  });
}

// `finishing` with one shot's entry replaced (or dropped), under a new revision.
function withShotFinishing(finishing, shotId, entry) {
  const { filmLook = null, shots = {} } = finishing ?? {};
  const { [shotId]: _previous, ...others } = shots;
  const cleaned = cleanShotFinishing(entry);
  return { ...finishing, revision: randomUUID(), filmLook, shots: { ...others, ...(cleaned ? { [shotId]: cleaned } : {}) } };
}

/**
 * Change the active draft's text together with its Film settings, checked against the text the caller saw.
 * `change({ manifest, draft, body })` resolves to the new `{ body, finishing, soundtrack, previz, referencedIngredientIds }` with what
 * changed, or to null to save nothing; it throws to refuse. All land in one manifest write.
 * A process that dies between the text file and that write leaves the draft reading as text pending, like any save.
 */
export function editActiveDraft(workId, { draftVersionId, expectedContentHash }, change) {
  return queueWorkWrite(workId, async () => {
    const { manifest, ...current } = await getWorkWithBody(workId);
    const baseDraft = { id: draftVersionId, contentHash: expectedContentHash };
    checkActiveDraft(manifest, current, { baseDraft });
    const next = await change({ manifest, draft: manifest.drafts.find((d) => d.id === draftVersionId), body: current.body });
    if (next === null) return { manifest, body: current.body };
    const { body, ...settings } = next;
    return saveDraftBodyNow(workId, body, { baseDraft, ...settings });
  });
}

/**
 * Change the active draft's text and one shot's finishing entry together, checked against the text and finishing the
 * director saw. `change(body, entry)` returns `{ body, entry }`; it throws to refuse.
 */
export function saveDraftShotTakes(workId, shotId, { expectedFinishingRevision, ...base }, change) {
  return editActiveDraft(workId, base, ({ draft: { finishing }, body }) => {
    if ((finishing?.revision ?? null) !== expectedFinishingRevision) {
      throw new ServerError('The shot settings changed elsewhere. Reload the draft and try again.', { status: 409, code: 'FINISHING_CONFLICT' });
    }
    const next = change(body, finishing?.shots?.[shotId] ?? null);
    return { body: next.body, finishing: withShotFinishing(finishing, shotId, next.entry) };
  });
}

/**
 * Rewrite draft `draftId`'s saved body with `edit(body)` while it is still the active
 * version, reading and writing inside the work queue so a concurrent save cannot land
 * between the two. Resolves `{ status: 'inactive' | 'unchanged' }`,
 * `{ status: 'text-pending', draftId }` without calling `edit` while the active version's text has not
 * arrived from another machine, or `{ status: 'saved', manifest, body }` when `edit` returned a different body.
 */
export function editActiveDraftBody(workId, draftId, edit) {
  return editLineageDraftBody(workId, draftId, edit, false);
}

/**
 * Like `editActiveDraftBody`, but the edit also lands when the active version descends from
 * `draftId` through `createdFromVersionId` (New version snapshots the draft a render was
 * requested for). An unrelated active version resolves `{ status: 'inactive' }`.
 */
export function editDescendantDraftBody(workId, draftId, edit) {
  return editLineageDraftBody(workId, draftId, edit, true);
}

// Whether `ancestorId` is `draftId` or an ancestor of it; the visited set stops a corrupt cycle.
function descendsFrom(drafts, draftId, ancestorId) {
  const seen = new Set();
  for (let id = draftId; id && !seen.has(id); id = drafts.find((d) => d.id === id)?.createdFromVersionId) {
    if (id === ancestorId) return true;
    seen.add(id);
  }
  return false;
}

function editLineageDraftBody(workId, draftId, edit, allowDescendant) {
  return queueWorkWrite(workId, async () => {
    const manifest = await getWork(workId);
    const activeId = manifest.activeDraftVersionId;
    const draft = manifest.drafts.find((d) => d.id === activeId);
    const lineage = activeId === draftId || (allowDescendant && descendsFrom(manifest.drafts, activeId, draftId));
    if (!draft || !manifest.drafts.some((d) => d.id === draftId) || !lineage) return { status: 'inactive' };
    const { body, textPending } = await readActiveDraftText(manifest);
    if (textPending) return { status: 'text-pending', draftId: activeId };
    const next = edit(body);
    if (next === body) return { status: 'unchanged' };
    const saved = await saveDraftBodyNow(workId, next, { expectedContentHash: draft.contentHash });
    return { status: 'saved', ...saved };
  });
}

/** Tell open Film pages a finished render could not be filed into the saved script (`reason`: 'inactive' | 'shot-gone' | 'text-pending'). */
export function announceFilmTakeSkipped(workId, shotId, reason) {
  writersRoomEvents.emit('work-changed', { workId, draftId: null, part: 'take-skipped', shotId, reason });
}

const textWaiters = new Map(); // draftId -> Map(key -> retry)

function retryWaiters({ draftId, part }) {
  const retries = part === 'body' || part === 'all' ? textWaiters.get(draftId) : null;
  if (!retries) return;
  textWaiters.delete(draftId);
  if (textWaiters.size === 0) writersRoomEvents.off('work-changed', retryWaiters);
  // The announcing write still holds the work queue; a retry waits for its own turn.
  for (const [key, retry] of retries) {
    Promise.resolve().then(retry).catch((err) => console.log(`⏭️ wr: ${key} not added to draft ${draftId.slice(0, 14)}…: ${err.message}`));
  }
}

/**
 * Run `retry` when draft `draftId`'s pending text is on this machine, or the writer saved over it.
 * One retry per `key`. Kept in memory only: a restart drops it, and the take or sprint stays where it was saved.
 */
export function onceDraftTextArrives(draftId, key, retry) {
  if (textWaiters.size === 0) writersRoomEvents.on('work-changed', retryWaiters);
  if (!textWaiters.has(draftId)) textWaiters.set(draftId, new Map());
  textWaiters.get(draftId).set(key, retry);
}

/** Publish verified peer bytes without advancing the work's federation timestamp. */
export function applyPulledDraftBody({ workId, draftId, sha256 }, bytes, source) {
  if (isTimelineImportWorkId(workId)) return Promise.resolve(false);
  return queueWorkWrite(workId, () => withBackupAssetPublication(async () => {
    const manifest = await loadManifest(workId);
    const draft = Array.isArray(manifest?.drafts) ? manifest.drafts.find((d) => d?.id === draftId) : null;
    // A save during the download may already have changed the manifest hash.
    // Hold the work's write queue through the journal and file write as well.
    if (!draft || draft.contentHash !== sha256) return false;

    const path = wrDraftPath(workId, draftId);
    const localBytes = await readDraftBytes(path);
    if (localBytes?.equals(bytes)) return true;
    if (!isUtf8(bytes) || (localBytes && !isUtf8(localBytes))) {
      throw new Error('Invalid UTF-8 in Writers Room draft body');
    }
    if (localBytes) {
      // The accepted manifest describes the incoming file. The incumbent is
      // independent of it and may contain edits the sender never received.
      await journalConflict({
        kind: WRITERS_ROOM_DRAFT_BODY_CONFLICT_KIND,
        id: `${workId}/${draftId}`,
        local: { body: localBytes.toString('utf8') },
        remote: { body: bytes.toString('utf8') },
        source,
        hashes: { localHash: contentHash(localBytes), remoteHash: sha256 },
      });
    }
    await atomicWrite(path, bytes);
    announceWorkChanged(workId, draftId, 'body');
    return true;
  }));
}

// The new version's body file and the manifest row that adds it are one
// backup-admitted workflow (#9982).
export function snapshotDraft(workId, { label, baseDraft } = {}) {
  return queueWorkWrite(workId, () => {
    return withBackupAssetPublication(async () => {
      const { manifest, ...current } = await getWorkWithBody(workId);
      checkActiveDraft(manifest, current, { baseDraft });
      const { body } = current;
      const newDraftId = `wr-draft-${randomUUID()}`;
      const fromId = manifest.activeDraftVersionId;
      const fromDraft = manifest.drafts.find((d) => d.id === fromId);
      const draftLabel = label || `Draft ${manifest.drafts.length + 1}`;
      await atomicWrite(wrDraftPath(workId, newDraftId), body);
      // The new draft copies the source's body verbatim, so carry its referenced
      // ingredient ids forward — otherwise the freshly-snapshotted version would
      // render no chips (despite identical prose) until the next save re-scans.
      manifest.drafts.push(buildDraftMeta(body, {
        id: newDraftId,
        label: draftLabel,
        contentFile: `drafts/${newDraftId}.md`,
        createdAt: nowIso(),
        createdFromVersionId: fromId,
        // A new version starts with the same soundtrack, finishing and previz; rebinding is per version.
        ...(fromDraft?.soundtrack ? { soundtrack: fromDraft.soundtrack } : {}),
        ...(fromDraft?.finishing ? { finishing: fromDraft.finishing } : {}),
        ...(fromDraft?.previz ? { previz: fromDraft.previz } : {}),
        ...(Array.isArray(fromDraft?.referencedIngredientIds)
          ? { referencedIngredientIds: fromDraft.referencedIngredientIds }
          : {}),
      }, manifest.kind));
      manifest.activeDraftVersionId = newDraftId;
      manifest.updatedAt = nowIso();
      // The new version starts with the Film continuity of its source for the same shot IDs.
      // Copied first: a version that is saved always has them; a copy whose version never
      // saved is pruned by the next manifest write.
      if (manifest.kind === 'screenplay' && fromId) {
        const { copyFilmDraftBindings } = await import('../continuityAudit/scopeLifecycle.js');
        await copyFilmDraftBindings(workId, fromId, newDraftId, [...stableFilmShotIds(filmScript(body).scenes)]);
      }
      await saveManifest(workId, manifest, { ownEvent: true });
      announceWorkChanged(workId, newDraftId, 'body');
      console.log(`📚 wr: snapshot ${newDraftId.slice(0, 14)}… for work ${workId}`);
      return manifest;
    });
  });
}

export async function setActiveDraft(workId, draftId) {
  return queueWorkWrite(workId, async () => {
    const manifest = await getWork(workId);
    if (!manifest.drafts.find((d) => d.id === draftId)) throw notFound('Draft version');
    manifest.activeDraftVersionId = draftId;
    manifest.updatedAt = nowIso();
    await saveManifest(workId, manifest, { ownEvent: true });
    announceWorkChanged(workId, draftId, 'body');
    return manifest;
  });
}

/**
 * Replace one draft version's Film soundtrack bindings. The bindings carry their
 * own revision, so a level change never conflicts with a prose save (or the
 * reverse) but two soundtrack editors cannot overwrite each other. A file that
 * is already bound may be kept while missing, so the other tracks stay editable.
 */
export function saveDraftSoundtrack(workId, draftId, { tracks, voices, baseRevision }, origin) {
  return queueWorkWrite(workId, async () => {
    const manifest = await getWork(workId);
    const draft = manifest.drafts.find((d) => d.id === draftId);
    if (!draft) throw notFound('Draft version');
    return saveDraftSoundtrackNow(manifest, draft, { tracks, voices, baseRevision }, origin);
  });
}

// Caller holds queueWorkWrite; a generated cue and its candidate transition share the same manifest write.
export async function saveDraftSoundtrackNow(manifest, draft, { tracks, voices, baseRevision }, origin) {
  if ((draft.soundtrack?.revision ?? null) !== baseRevision) {
    throw new ServerError('This soundtrack changed elsewhere. Reload the draft to get the latest tracks.', {
      status: 409, code: 'SOUNDTRACK_CONFLICT',
    });
  }
  const { checkAudioTrackGrowth } = await import('../videoTimeline/audioTrackLimit.js');
  await checkAudioTrackGrowth(draft.soundtrack?.tracks?.length ?? 0, tracks.length);
  const bound = new Set((draft.soundtrack?.tracks ?? []).flatMap(trackFilenames));
  for (const filename of new Set(tracks.flatMap(trackFilenames))) {
    if (!bound.has(filename) && !(await statMusicTrack(filename))) {
      throw new ServerError('Audio file not found in the music library', { status: 404, code: 'SOUNDTRACK_AUDIO_NOT_FOUND' });
    }
  }
  let saved = tracks;
  if (tracks.some((track) => track.followShots || track.takes?.some((take) => take.followShots))) {
    const { readFollowPieces } = await import('./film/followShotsBuild.js');
    saved = await readFollowPieces(manifest.id, draft, tracks);
  }
  // Absent `voices` keeps the saved speaker voices; an empty map clears them.
  const kept = voices ?? draft.soundtrack?.voices;
  draft.soundtrack = { revision: randomUUID(), tracks: saved, ...(kept && Object.keys(kept).length ? { voices: kept } : {}) };
  manifest.updatedAt = nowIso();
  await saveManifest(manifest.id, manifest, { ownEvent: true });
  announceWorkChanged(manifest.id, draft.id, 'soundtrack', origin);
  shotsSaved(manifest.id, draft);
  return draft.soundtrack;
}

function checkFinishingRevision(finishing, baseRevision) {
  if ((finishing?.revision ?? null) === baseRevision) return;
  throw new ServerError('This film finishing changed elsewhere. Reload the draft to get the latest look and effects.', {
    status: 409, code: 'FINISHING_CONFLICT',
  });
}

// `finishing` with the film-wide settings that were sent. A neutral look, the default frame and empty camera setups are
// stored as absent (`filmLook` as null), so a draft that never chose one stays unchanged (#25113). Undefined keeps the saved one.
function withFilmSettings(finishing, { filmLook, frame, cameras }) {
  const next = { ...finishing };
  if (filmLook !== undefined) {
    const look = filmLook ? filmLookFromInput(filmLook) : null;
    next.filmLook = look && !isFilmLookNeutral(look) ? look : null;
  }
  if (frame !== undefined) {
    delete next.frame;
    if (frame && !isDefaultFrame(frame)) next.frame = normalizeFrame(frame);
  }
  if (cameras !== undefined) {
    delete next.cameras;
    const cleaned = cleanCameraSetups(cameras);
    if (cleaned) next.cameras = cleaned;
  }
  return next;
}

async function storeFinishing(workId, manifest, draft, origin) {
  manifest.updatedAt = nowIso();
  await saveManifest(workId, manifest, { ownEvent: true });
  announceWorkChanged(workId, draft.id, 'finishing', origin);
  shotsSaved(workId, draft);
  return draft.finishing;
}

/**
 * Replace one draft version's Film finishing state (project-wide film look and frame, per-shot
 * film looks, cut transitions, wipes, cut handovers, in-shot glitches and camera assignments,
 * and the draft's camera setups). Carries its own
 * revision so finishing edits never conflict with prose or soundtrack saves.
 */
export function saveDraftFinishing(workId, draftId, { filmLook = null, frame = null, shots = {}, cameras = null, baseRevision }, origin) {
  return queueWorkWrite(workId, async () => {
    const manifest = await getWork(workId);
    const draft = manifest.drafts.find((d) => d.id === draftId);
    if (!draft) throw notFound('Draft version');
    checkFinishingRevision(draft.finishing, baseRevision);
    const cleanedShots = {};
    for (const [shotId, entry] of Object.entries(shots || {})) {
      const cleaned = cleanShotFinishing(entry);
      if (cleaned) cleanedShots[shotId] = cleaned;
    }
    draft.finishing = withFilmSettings({ revision: randomUUID(), filmLook: null, shots: cleanedShots }, { filmLook, frame, cameras });
    return storeFinishing(workId, manifest, draft, origin);
  });
}

function checkShotIds(script, shotIds) {
  const ids = filmScript(script).scenes.map((scene) => scene.sceneId);
  const unknown = shotIds.filter((id) => !ids.includes(id));
  if (unknown.length === 0) return;
  throw new ServerError(unknown.map((id) => unknownShotMessage(ids, id)).join(' '), { status: 422, code: 'FINISHING_SHOT_UNKNOWN', context: { unknownShotIds: unknown, shotIds: ids } });
}

/**
 * Change only the sent parts of one draft version's Film finishing state. A missing key keeps the saved value, null clears
 * it, and a shot set to null loses all its settings. Without `baseRevision` the change lands on the latest record.
 * Resolves to `{ finishing, changedShotIds }`.
 */
export function patchDraftFinishing(workId, draftId, { baseRevision, shots = {}, ...filmSettings }) {
  return queueWorkWrite(workId, async () => {
    const manifest = await getWork(workId);
    const draft = manifest.drafts.find((d) => d.id === draftId);
    if (!draft) throw notFound('Draft version');
    if (baseRevision !== undefined) checkFinishingRevision(draft.finishing, baseRevision);
    const script = await readDraftFile(workId, draftId);
    // While a peer's text is still arriving, the shot list here is not the version's.
    if (!isDraftTextPending(draft, script)) checkShotIds(script, Object.keys(shots));
    const saved = draft.finishing?.shots ?? {};
    let nextShots = saved;
    for (const [shotId, patch] of Object.entries(shots)) {
      if (patch === null) {
        const { [shotId]: _removed, ...others } = nextShots;
        nextShots = others;
        continue;
      }
      const { textEffect, ...fields } = patch;
      const problem = shotTextPatchProblem(nextShots[shotId]?.textEffect, textEffect);
      if (problem) throw badRequest(`shots.${shotId}.textEffect.${problem.field}: ${problem.message}`);
      // A `textEffect` object merges into the saved one; null clears it.
      nextShots = applyShotPatch(nextShots, shotId, textEffect ? { ...fields, textFields: textEffect } : patch);
    }
    const changedShotIds = Object.keys(shots).filter((id) => !isDeepStrictEqual(saved[id], nextShots[id]));
    draft.finishing = { ...withFilmSettings({ filmLook: null, ...draft.finishing }, filmSettings), revision: randomUUID(), shots: nextShots };
    return { finishing: await storeFinishing(workId, manifest, draft), changedShotIds };
  });
}

/**
 * Change one shot's finishing in place for work the server finishes itself (a designed title, an accepted suggestion), after
 * whatever the editor saved meanwhile. `change(entry, script, { active })` gets the shot's current finishing (null when it has
 * none), the version's saved text (null while a peer's text is still arriving) and whether the version is the active one.
 * Returning undefined saves nothing and throwing refuses. Resolves to whether it saved.
 */
export function updateDraftShotFinishing(workId, draftId, shotId, change) {
  return queueWorkWrite(workId, async () => {
    const manifest = await getWork(workId);
    const draft = manifest.drafts.find((d) => d.id === draftId);
    if (!draft) throw notFound('Draft version');
    const script = await readDraftFile(workId, draftId);
    const changed = change(draft.finishing?.shots?.[shotId] ?? null, isDraftTextPending(draft, script) ? null : script, { active: draftId === manifest.activeDraftVersionId });
    if (changed === undefined) return false;
    draft.finishing = withShotFinishing(draft.finishing, shotId, changed);
    await storeFinishing(workId, manifest, draft);
    return true;
  });
}

/**
 * Replace one draft version's Film previz (3D blocking, sets and cameras keyed by shot ID).
 * Its own revision keeps blocking edits independent of prose, soundtrack and finishing saves,
 * but blocking edited against an older saved screenplay, or over another editor's blocking,
 * is refused whole.
 */
export function saveDraftPreviz(workId, draftId, { previz, baseRevision, baseContentHash }, origin) {
  return queueWorkWrite(workId, async () => {
    const manifest = await getWork(workId);
    const draft = manifest.drafts.find((d) => d.id === draftId);
    if (!draft) throw notFound('Draft version');
    if (draft.contentHash !== baseContentHash) {
      throw new ServerError('The screenplay changed since this blocking was edited. Reload the draft to get the latest shots.', {
        status: 409, code: 'PREVIZ_DRAFT_CONFLICT',
      });
    }
    if ((draft.previz?.revision ?? null) !== baseRevision) {
      throw new ServerError('This previz changed elsewhere. Reload the draft to get the latest blocking.', {
        status: 409, code: 'PREVIZ_CONFLICT',
      });
    }
    const body = await readDraftFile(workId, draftId);
    if (contentHash(body) !== baseContentHash) {
      throw new ServerError('The saved screenplay and its revision do not match. Reload before saving blocking.', {
        status: 409, code: 'PREVIZ_DRAFT_CONFLICT',
      });
    }
    const stableIds = stableFilmShotIds(filmScript(body).scenes);
    const retained = draft.previz?.shots || {};
    for (const [id, shot] of Object.entries(previz.shots)) {
      if (stableIds.has(id) || (Object.hasOwn(retained, id) && isDeepStrictEqual(shot, retained[id]))) continue;
      throw new ServerError(`Shot ${id} needs a unique, explicit [[SHOT]] ID before blocking can be saved.`, {
        status: 409, code: 'PREVIZ_SHOT_ID_REQUIRED',
      });
    }
    draft.previz = { revision: randomUUID(), cast: previz.cast, shots: previz.shots };
    manifest.updatedAt = nowIso();
    await saveManifest(workId, manifest, { ownEvent: true });
    announceWorkChanged(workId, draftId, 'previz', origin);
    return draft.previz;
  });
}
