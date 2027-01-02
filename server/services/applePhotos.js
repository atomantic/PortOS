/**
 * Reads albums and exports media from the Photos app on this Mac, through Photos' own AppleScript commands.
 *
 * Photos exposes regular albums only: shared albums and smart albums are not in its scripting dictionary.
 * An export without `using originals` writes the edited photo as a JPEG, so HEIC needs no decoder here,
 * and Photos downloads an item that is only in iCloud first.
 *
 * macOS asks once, on the Mac's own screen, whether PortOS may control Photos. The scripts are fixed text;
 * ids and paths travel as literal argv after `--`.
 */

import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { ServerError } from '../lib/errorHandler.js';
import { runCliBounded } from '../lib/runCliBounded.js';

const READ_TIMEOUT_MS = 180_000;
// One long video that is only in iCloud can take minutes to download.
const EXPORT_TIMEOUT_MS = 15 * 60_000;

// Album names can hold any printable text, so fields and rows end in control characters.
const FIELD = '\u001f';
const ROW = '\u001e';

// Photos lists only top-level albums on the application, so folders are walked. Ids and names are read a folder at
// a time; item counts are left out because Photos answers those one album at a time, which takes far longer.
const LIST_ALBUMS = `property fieldEnd : character id 31
property rowEnd : character id 30

on albumRows(albumIds, albumNames, folderPath)
  set output to ""
  repeat with n from 1 to count of albumIds
    set output to output & (item n of albumIds) & fieldEnd & (item n of albumNames) & fieldEnd & folderPath & rowEnd
  end repeat
  return output
end albumRows

on folderRows(theFolders, parentPath)
  set output to ""
  tell application "Photos"
    repeat with aFolder in theFolders
      set folderPath to parentPath & (name of aFolder)
      set output to output & my albumRows(id of every album of aFolder, name of every album of aFolder, folderPath)
      set output to output & my folderRows(every folder of aFolder, folderPath & " / ")
    end repeat
  end tell
  return output
end folderRows

on run
  with timeout of 170 seconds
    tell application "Photos"
      set topRows to my albumRows(id of every album, name of every album, "")
      set topFolders to every folder
    end tell
    return topRows & my folderRows(topFolders, "")
  end timeout
end run`;

const READ_ALBUM = `property fieldEnd : character id 31
property rowEnd : character id 30

on run argv
  with timeout of 170 seconds
    tell application "Photos"
      set theAlbum to album id (item 1 of argv)
      set albumName to name of theAlbum
      set itemIds to id of every media item of theAlbum
      set itemNames to filename of every media item of theAlbum
    end tell
  end timeout
  set rows to {albumName}
  repeat with n from 1 to count of itemIds
    set f to item n of itemNames
    if f is missing value then set f to ""
    set end of rows to (item n of itemIds) & fieldEnd & (f as text)
  end repeat
  set AppleScript's text item delimiters to rowEnd
  return rows as text
end run`;

const EXPORT_ITEMS = `on run argv
  set targetFolder to POSIX file (item 1 of argv)
  set mode to item 2 of argv
  set itemIds to items 3 thru -1 of argv
  with timeout of 890 seconds
    tell application "Photos"
      set theItems to {}
      repeat with anId in itemIds
        set end of theItems to media item id (contents of anId)
      end repeat
      if mode is "originals" then
        export theItems to targetFolder with using originals
      else
        export theItems to targetFolder
      end if
    end tell
  end timeout
end run`;

export const applePhotosSupported = () => process.platform === 'darwin';

function photosError(stderr) {
  if (/\(-1743\)/.test(stderr)) {
    return new ServerError('macOS is not letting PortOS control Photos. On the Mac, open System Settings → Privacy & Security → Automation, turn on Photos for the app that runs PortOS, then try again.', {
      status: 403, code: 'PHOTOS_ACCESS_DENIED',
    });
  }
  if (/\(-1712\)|timed out/.test(stderr)) {
    return new ServerError('Photos did not answer in time. If the Mac is asking whether PortOS may control Photos, allow it, then try again.', {
      status: 504, code: 'PHOTOS_TIMEOUT',
    });
  }
  if (/\(-1728\)/.test(stderr)) {
    return new ServerError('That album or item is no longer in Photos.', { status: 404, code: 'PHOTOS_NOT_FOUND' });
  }
  const number = /\((-?\d+)\)\s*$/.exec(stderr.trim())?.[1];
  return new ServerError(`Photos could not finish the request${number ? ` (error ${number})` : ''}.`, { status: 502, code: 'PHOTOS_FAILED' });
}

async function runPhotosScript(script, args, options) {
  if (!applePhotosSupported()) {
    throw new ServerError('Importing from Photos needs PortOS to run on a Mac.', { status: 400, code: 'PHOTOS_MACOS_REQUIRED' });
  }
  const { code, stdout, stderr } = await runCliBounded('/usr/bin/osascript', ['-e', script, '--', ...args], options);
  if (code !== 0) throw photosError(stderr);
  return stdout.replace(/\n$/, '');
}

/** Every regular album: `[{ id, name, folder }]`, by folder then name. */
export async function listPhotosAlbums() {
  const output = await runPhotosScript(LIST_ALBUMS, [], { timeoutMs: READ_TIMEOUT_MS });
  return output.split(ROW).filter(Boolean).map((row) => {
    const [id, name, folder] = row.split(FIELD);
    return { id, name, folder };
  }).sort((a, b) => a.folder.localeCompare(b.folder) || a.name.localeCompare(b.name));
}

/** `{ name, items: [{ id, filename }] }` of one album, in album order. */
export async function readPhotosAlbum(albumId, { signal } = {}) {
  const [name, ...rows] = (await runPhotosScript(READ_ALBUM, [albumId], { timeoutMs: READ_TIMEOUT_MS, signal })).split(ROW);
  const items = rows.filter(Boolean).map((row) => {
    const [id, filename = ''] = row.split(FIELD);
    return { id, filename };
  }).filter((item) => item.id);
  return { name, items };
}

/** Export one or more items into the empty folder `dir` and return full paths of written files. */
export async function exportPhotosItems(itemIds, dir, { mode = 'rendered', signal } = {}) {
  if (!itemIds.length) return [];
  await runPhotosScript(EXPORT_ITEMS, [dir, mode, ...itemIds], { timeoutMs: EXPORT_TIMEOUT_MS, signal });
  return (await readdir(dir)).filter((file) => !file.startsWith('.')).map((file) => join(dir, file));
}

/**
 * Export one item into the empty folder `dir`, returning full paths of written files. Photos can report
 * success and write nothing for an item it cannot render; its original is asked for then.
 */
export async function exportPhotosItem(itemId, dir, { modes = ['rendered', 'originals'], signal } = {}) {
  for (const mode of modes) {
    const files = await exportPhotosItems([itemId], dir, { mode, signal });
    if (files.length) return files;
  }
  throw new ServerError('Photos did not export this item.', { status: 502, code: 'PHOTOS_EMPTY_EXPORT' });
}

/**
 * Detect macOS exhausting Photos.app's per-process sandbox extension table (`ENOMEM`), which makes every
 * subsequent `export` silently write nothing until Photos restarts.
 */
export async function isPhotosSandboxExhausted({ signal } = {}) {
  if (!applePhotosSupported()) return false;
  try {
    const { code, stdout } = await runCliBounded('/usr/bin/log', [
      'show', '--last', '10s', '--style', 'compact',
      '--predicate', 'process == "Photos" AND eventMessage CONTAINS "sandbox_extension_consume failed: 12"',
    ], { timeoutMs: 5_000, signal });
    return code === 0 && stdout.split('\n').some(
      (line) => /^\d{4}-\d{2}-\d{2}\s/.test(line) && line.includes('sandbox_extension_consume failed: 12'),
    );
  } catch {
    return false;
  }
}
