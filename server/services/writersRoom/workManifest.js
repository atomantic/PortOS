// Writers Room work-manifest access — shared read/save/announce primitives (manifest load, durable save, draft body read) used by the work, draft and exercise modules.

import { isTimelineImportWorkId } from '../../lib/film/timelineImportIdentity.js';
import { readFile } from 'node:fs/promises';
import { ServerError } from '../../lib/errorHandler.js';
import { ensureDir } from '../../lib/fileUtils.js';
import { writersRoomEvents } from '../writersRoomEvents.js';
import { emitRecordUpdated } from '../sharing/recordEvents.js';
import { notFound, wrWorkDir, wrDraftPath } from './_shared.js';
import { writersRoomStore } from './store.js';
import { WRITERS_ROOM_WORK_KIND } from './syncLogic.js';
import { contentHash } from './textIndex.js';

const store = () => writersRoomStore();

// Manifest read/write go through the storage dispatcher (PG metadata, or the
// legacy on-disk JSON on the file escape hatch). The drafts dir is ensured on
// every save because the draft .md bodies are written there independently (the
// file backend also persists manifest.json into the work dir, and ensureDir is
// idempotent + cheap).
export async function loadManifest(workId) {
  // Validate the work id (path-traversal guard) before it reaches the backend.
  wrWorkDir(workId);
  return store().readWork(workId);
}

// Announce a persisted work change to the per-record peer-sync pipeline (#1565)
// so any existing subscription pushes the new state (+ its draft-body manifest).
// Routed through the recordEvents subscription adapter (a no-op until peerSync
// registers it at boot) so this store doesn't import peerSync — peerSync
// statically imports mergeWorksFromSync from writersRoom/sync.js, so importing
// it back would close a load-order cycle. Mirrors creativeDirector/local.js.
//
// `announce: false` opts the hot-path live-mode usage-counter writes out of a
// push (they fire once per suggest call) — the bumped counter rides the next
// structural push, exactly as Creative Director's recordRun does NOT emit.
//
// `ownEvent: true` says that the caller names what it changed with `announceWorkChanged` right after this. Peers
// still get the push, but open pages get only that event, not a second one that says everything changed.
export async function saveManifest(workId, manifest, { announce = true, ownEvent = false } = {}) {
  await ensureDir(`${wrWorkDir(workId)}/drafts`);
  await store().writeWork(manifest);
  if (announce && !isTimelineImportWorkId(workId)) emitRecordUpdated(WRITERS_ROOM_WORK_KIND, workId, ownEvent ? { meta: { ownEvent } } : undefined);
}

export async function getWork(id) {
  const manifest = await loadManifest(id);
  if (!manifest) throw notFound('Work');
  return manifest;
}

export async function getActiveDraftsByWorkIds(workIds) {
  const ids = [...new Set([...(workIds || [])].filter((id) => typeof id === 'string' && id.length > 0))];
  if (ids.length === 0) return new Map();
  for (const id of ids) wrWorkDir(id);
  return store().readActiveDraftsByWorkIds(ids);
}

export async function readDraftFile(workId, draftId) {
  return readFile(wrDraftPath(workId, draftId), 'utf-8').catch((err) => {
    if (err.code === 'ENOENT') return '';
    throw err;
  });
}

/**
 * The active draft's text, and whether it is the text its row describes. Peer sync merges the row
 * first and downloads the file afterwards, so until then the file is old or missing: `textPending`.
 * A `.md` file edited by hand differs from its row in the same way.
 */
export async function readActiveDraftText(manifest) {
  const activeId = manifest.activeDraftVersionId;
  if (!activeId) return { body: '', textPending: false };
  const body = await readDraftFile(manifest.id, activeId);
  return { body, textPending: isActiveTextPending(manifest, body) };
}

/** Whether `body`, read from the active draft's file, is not the text the row describes. */
export function isActiveTextPending(manifest, body) {
  return isDraftTextPending(manifest.drafts?.find((d) => d.id === manifest.activeDraftVersionId), body);
}

/** The same for any saved version: `draft` is its manifest entry. */
export const isDraftTextPending = (draft, body) => Boolean(draft?.contentHash) && contentHash(body) !== draft.contentHash;

export async function getWorkWithBody(id) {
  const manifest = await getWork(id);
  return { manifest, ...(await readActiveDraftText(manifest)) };
}

/**
 * `work` with the Film settings (soundtrack, finishing, previz and audioCue) of version `slotsFor` and of the active one
 * only. Every other version gets `slotsOmitted: true` in their place, so that settings which were not sent never read as
 * settings which do not exist. Without `slotsFor` the work stays complete.
 */
function sendSlotsFor(work, slotsFor) {
  if (!slotsFor || !work.drafts) return work;
  return {
    ...work,
    drafts: work.drafts.map((draft) => {
      // The reply can open the active version, which another tab may just have changed.
      if (draft.id === slotsFor || draft.id === work.activeDraftVersionId) return draft;
      const { soundtrack: _soundtrack, finishing: _finishing, previz: _previz, audioCue: _audioCue, ...version } = draft;
      return { ...version, slotsOmitted: true };
    }),
  };
}

// The film opens without this answer too.
async function filmFilesNotHere(manifest, body) {
  const { missingFilmFiles } = await import('./film/missingFiles.js');
  return missingFilmFiles(manifest.drafts?.find((d) => d.id === manifest.activeDraftVersionId), body).catch((error) => {
    console.warn(`⚠️ wr: could not check the files of work ${manifest.id}: ${error.message}`);
    return undefined;
  });
}

/**
 * A work as an editor opens it. The active draft's `contentHash` always describes the text sent with
 * it. While that text is pending it is not the row's hash, so a save based on the old text is still
 * refused after the new text arrives. `slotsFor` leaves out the Film settings of other versions (`sendSlotsFor`) and adds
 * `missingFiles`, the files of the active film that are not on this machine; absent when they could not be checked.
 */
export async function getWorkForEditor(id, { slotsFor } = {}) {
  const { manifest, body, textPending } = await getWorkWithBody(id);
  const missingFiles = slotsFor ? await filmFilesNotHere(manifest, body) : undefined;
  const work = sendSlotsFor({ ...manifest, activeDraftBody: body, ...(missingFiles && { missingFiles }) }, slotsFor);
  if (!textPending) return work;
  const drafts = work.drafts.map((d) => (d.id === manifest.activeDraftVersionId ? { ...d, contentHash: contentHash(body) } : d));
  return { ...work, drafts, activeDraftTextPending: true };
}

export const ERR_DRAFT_TEXT_PENDING = 'DRAFT_TEXT_PENDING';
export const draftTextPending = (next = 'Try again when it is here, or save the text in the editor to keep that instead.') => new ServerError(
  `The latest text of this draft is not on this machine yet. ${next}`,
  { status: 409, code: ERR_DRAFT_TEXT_PENDING },
);

// Tell open pages a work changed after its manifest is durable. `part` says which
// view of the work moved: body | soundtrack | finishing | previz | meta | ingredients,
// or all for a draft's text together with its settings.
//
// `origin` names the tab whose own save this was: its page shows the reply, so it skips the event. Only the route of
// that save passes it. Never read it from the async context (`currentWriteOrigin`) here: work that a request started,
// such as a render filed later, still runs in that context, and the tab has not seen its result.
export function announceWorkChanged(workId, draftId, part, origin) {
  writersRoomEvents.emit('work-changed', { workId, draftId: draftId ?? null, part, ...(origin ? { origin } : {}) });
}
