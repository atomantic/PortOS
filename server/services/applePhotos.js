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

const READ_ALBUM = `on run argv
  with timeout of 170 seconds
    tell application "Photos"
      set albumName to name of album id (item 1 of argv)
      set itemIds to id of every media item of album id (item 1 of argv)
    end tell
  end timeout
  set AppleScript's text item delimiters to (character id 30)
  return ({albumName} & itemIds) as text
end run`;

const EXPORT_ITEM = `on run argv
  set targetFolder to POSIX file (item 2 of argv)
  with timeout of 890 seconds
    tell application "Photos"
      set theItem to media item id (item 1 of argv)
      set itemName to filename of theItem
      if (item 3 of argv) is "originals" then
        export {theItem} to targetFolder with using originals
      else
        export {theItem} to targetFolder
      end if
    end tell
  end timeout
  return itemName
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

/** `{ name, itemIds }` of one album, in album order. */
export async function readPhotosAlbum(albumId, { signal } = {}) {
  const [name, ...itemIds] = (await runPhotosScript(READ_ALBUM, [albumId], { timeoutMs: READ_TIMEOUT_MS, signal })).split(ROW);
  return { name, itemIds: itemIds.filter(Boolean) };
}

/**
 * Export one item into the empty folder `dir`: `{ name, files }` with the name it has in Photos and the full
 * paths written. Photos can report success and write nothing for an item it cannot render; its original is
 * asked for then.
 */
export async function exportPhotosItem(itemId, dir, { signal } = {}) {
  for (const mode of ['rendered', 'originals']) {
    const name = await runPhotosScript(EXPORT_ITEM, [itemId, dir, mode], { timeoutMs: EXPORT_TIMEOUT_MS, signal });
    const files = (await readdir(dir)).filter((file) => !file.startsWith('.')).map((file) => join(dir, file));
    if (files.length) return { name, files };
  }
  throw new ServerError('Photos did not export this item.', { status: 502, code: 'PHOTOS_FAILED' });
}
