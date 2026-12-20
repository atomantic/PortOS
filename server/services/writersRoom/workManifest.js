// Writers Room work-manifest access — shared read/save/announce primitives (manifest load, durable save, draft body read) used by the work, draft and exercise modules.

import { readFile } from 'fs/promises';
import { ensureDir } from '../../lib/fileUtils.js';
import { writersRoomEvents } from '../writersRoomEvents.js';
import { emitRecordUpdated } from '../sharing/recordEvents.js';
import { notFound, wrWorkDir, wrDraftPath } from './_shared.js';
import { writersRoomStore } from './store.js';
import { WRITERS_ROOM_WORK_KIND } from './syncLogic.js';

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
export async function saveManifest(workId, manifest, { announce = true } = {}) {
  await ensureDir(`${wrWorkDir(workId)}/drafts`);
  await store().writeWork(manifest);
  if (announce) emitRecordUpdated(WRITERS_ROOM_WORK_KIND, workId);
}

export async function getWork(id) {
  const manifest = await loadManifest(id);
  if (!manifest) throw notFound('Work');
  return manifest;
}

export async function readDraftFile(workId, draftId) {
  return readFile(wrDraftPath(workId, draftId), 'utf-8').catch((err) => {
    if (err.code === 'ENOENT') return '';
    throw err;
  });
}

export async function getWorkWithBody(id) {
  const manifest = await getWork(id);
  const activeId = manifest.activeDraftVersionId;
  if (!activeId) return { manifest, body: '' };
  return { manifest, body: await readDraftFile(id, activeId) };
}

// Tell open pages a work changed after its manifest is durable. `part` says which
// view of the work moved: body | soundtrack | finishing | previz | meta.
export function announceWorkChanged(workId, draftId, part) {
  writersRoomEvents.emit('work-changed', { workId, draftId: draftId ?? null, part });
}
