/**
 * Rules for the code kept with a Music Video: which file paths its folder may hold, and a shot's `code`
 * (the files that draw it, the commands that run them, a note).
 *
 * The files live in the project's `code/` folder (services/musicVideo/shotCodeStore.js). A shot names them
 * by relative path; a name ending in `/` means every file under that folder. A file no shot names is
 * shared by all shots. PortOS keeps, shows and copies this code and never runs it.
 * Pure and browser-safe.
 */

export const SHOT_CODE_LIMITS = Object.freeze({
  pathChars: 400,
  nameChars: 120,
  depth: 12,
  // Below the 4,095 files a project bundle holds.
  files: 4000,
  textBytes: 2 * 1024 * 1024,
  uploadBytes: 2 * 1024 * 1024 * 1024,
  refs: 200,
  runChars: 4000,
  noteChars: 4000,
});

// Rebuilt by the tools that read the code, so never part of it.
const CACHE_NAMES = new Set(['node_modules', '__pycache__']);
const CACHE_FILE = /\.py[co]$/i;
// A name Windows cannot hold would make a project bundle fail there.
const UNSAFE_NAME = /[\\/<>:"|?*\x00-\x1f\x7f]/;
const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/** True when the code folder may hold a file or folder of this name. Hidden names and caches are left out. */
export const isShotCodeName = (name) => typeof name === 'string' && name.length > 0 && name.length <= SHOT_CODE_LIMITS.nameChars
  && !name.startsWith('.') && !/^ |[. ]$/.test(name) && !UNSAFE_NAME.test(name) && !RESERVED_NAME.test(name)
  && !CACHE_NAMES.has(name) && !CACHE_FILE.test(name);

/** True for a relative, `/`-separated file path the code folder may hold. */
export function isShotCodePath(path) {
  if (typeof path !== 'string' || !path || path.length > SHOT_CODE_LIMITS.pathChars) return false;
  const names = path.split('/');
  return names.length <= SHOT_CODE_LIMITS.depth && names.every(isShotCodeName);
}

/** True for what a shot may name: a file, or a folder ending in `/`. */
export const isShotCodeRef = (ref) => isShotCodePath(typeof ref === 'string' && ref.endsWith('/') ? ref.slice(0, -1) : ref);

/** True when `ref` names the file at `path`. */
export const shotCodeRefCovers = (ref, path) => (ref.endsWith('/') ? path.startsWith(ref) : path === ref);

const textOf = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);

/** A shot's `code` as stored: each reference once, trimmed text, and null when it holds nothing. */
export function normalizeShotCode(code) {
  if (!code || typeof code !== 'object') return null;
  const files = [...new Set((Array.isArray(code.files) ? code.files : []).filter(isShotCodeRef))];
  const run = textOf(code.run), note = textOf(code.note);
  return files.length || run || note ? { files, run, note } : null;
}

/** The code of two shots joined into one: every reference, and each different command and note once. */
export function joinShotCode(first, second) {
  const joined = (key) => [...new Set([first?.[key], second?.[key]].filter(Boolean))].join('\n');
  return normalizeShotCode({ files: [...(first?.files || []), ...(second?.files || [])], run: joined('run'), note: joined('note') });
}

/** What each of a shot's references finds in the folder: `[{ ref, files }]`. No files means it is not on this machine. */
export const resolveShotCode = (code, files) => (code?.files || [])
  .map((ref) => ({ ref, files: files.filter((file) => shotCodeRefCovers(ref, file.path)) }));

/** The files a shot names, each once. */
export const shotCodeFiles = (code, files) => files.filter((file) => (code?.files || []).some((ref) => shotCodeRefCovers(ref, file.path)));

/** The ids of the shots that name each file, by path. A path that is absent is shared by all shots. */
export function shotCodeUses(scenes, files) {
  const uses = new Map();
  for (const scene of scenes || []) {
    for (const { path } of shotCodeFiles(scene.code, files)) uses.set(path, [...(uses.get(path) || []), scene.sceneId]);
  }
  return uses;
}
