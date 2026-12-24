// Writers Room folders — folder CRUD for the library tree, plus the sync conflict-restore entry point.

import { randomUUID } from 'node:crypto';
import { emitRecordDeleted, autoSubscribeRecordToAllPeers } from '../sharing/recordEvents.js';
import { nowIso, badRequest, notFound, queueFolderWrite, restoreBodylessRecord } from './_shared.js';
import { writersRoomStore } from './store.js';
import { WRITERS_ROOM_FOLDER_KIND } from './syncLogic.js';

const store = () => writersRoomStore();

export async function listFolders() {
  return store().listFolders();
}

export async function createFolder({ name, parentId = null, sortOrder = 0 }) {
  return queueFolderWrite(async () => {
    if (!name || !name.trim()) throw badRequest('Folder name required');
    const folders = await store().listFolders();
    if (parentId && !folders.find((f) => f.id === parentId)) throw notFound('Parent folder');
    const folder = {
      id: `wr-folder-${randomUUID()}`,
      parentId,
      name: name.trim(),
      sortOrder,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    await store().writeFolder(folder);
    // Auto-subscribe every writersRoomFolders-enabled peer so brand-new folders
    // (and their later tombstones) propagate without waiting for a reconnect (#1645).
    autoSubscribeRecordToAllPeers(WRITERS_ROOM_FOLDER_KIND, folder.id).catch(() => {});
    return folder;
  });
}

export async function deleteFolder(id) {
  return queueFolderWrite(async () => {
    const folders = await store().listFolders();
    if (!folders.find((f) => f.id === id)) throw notFound('Folder');
    const works = await store().listWorkSummaries();
    if (works.some((w) => w.folderId === id)) {
      throw badRequest('Folder is not empty — move or delete its works first');
    }
    if (folders.some((f) => f.parentId === id)) {
      throw badRequest('Folder has subfolders — delete or reparent them first');
    }
    await store().deleteFolder(id);
    // Push the tombstone so subscribed peers learn of the deletion (the LWW merge
    // never propagates a hard delete — an omitted record gets resurrected) (#1645).
    emitRecordDeleted(WRITERS_ROOM_FOLDER_KIND, id);
    return { ok: true };
  });
}

const FOLDER_RESTORABLE = ['name', 'parentId', 'sortOrder'];
export async function restoreFolder(id, patch) {
  return restoreBodylessRecord(id, patch, {
    queue: queueFolderWrite,
    read: (rid, opts) => store().readFolder(rid, opts),
    write: (f) => store().writeFolder(f),
    kind: WRITERS_ROOM_FOLDER_KIND, fields: FOLDER_RESTORABLE, label: 'Folder',
  });
}
