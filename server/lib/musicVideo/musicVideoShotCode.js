/**
 * Rules for the code kept with a Music Video: which file paths its folder may hold, and a shot's `code`
 * (the files that draw it, the command that runs them, a note) in one or more versions.
 *
 * The files live in the project's `code/` folder (services/musicVideo/shotCodeStore.js). A shot names them
 * by relative path; a name ending in `/` means every file under that folder. A file no shot names is
 * shared by all shots.
 *
 * `files`, `run` and `note` are always those of the version in use, and `version` says which one that is.
 * Without it, it is Version 1: the project's own files, which other shots may name too. A fork keeps copies
 * in a folder of its own, `shot-versions/<version id>/<path of the file it stands in for>`, and a render
 * lays them over the project's files (services/musicVideo/shotCodeRender.js). `versions` holds the others.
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
  versions: 40,
  runChars: 4000,
  noteChars: 4000,
});

// `node_modules` and this are rebuilt by the tools that read the code, so never part of it.
const CACHE_FILE = /\.py[co]$/i;
// A name Windows cannot hold would make a project bundle fail there.
const UNSAFE_NAME = /[\\/<>:"|?*\x00-\x1f\x7f]/;
const RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/** True for what Python leaves behind when it runs code. */
export const isShotCodeCache = (name) => name === '__pycache__' || CACHE_FILE.test(name);

/** True when the code folder may hold a file or folder of this name. Hidden names and caches are left out. */
export const isShotCodeName = (name) => typeof name === 'string' && name.length > 0 && name.length <= SHOT_CODE_LIMITS.nameChars
  && !name.startsWith('.') && !/^ |[. ]$/.test(name) && !UNSAFE_NAME.test(name) && !RESERVED_NAME.test(name)
  && name !== 'node_modules' && !isShotCodeCache(name);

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

/** The folder of the code folder that holds the forks. */
export const SHOT_CODE_VERSIONS_FOLDER = 'shot-versions/';
/** The id of a shot's first version, the project's own files. */
export const FIRST_SHOT_CODE_VERSION = 'v1';

const isForkId = (id) => isShotCodeName(id) && id !== FIRST_SHOT_CODE_VERSION;
export const shotCodeVersionFolder = (id) => `${SHOT_CODE_VERSIONS_FOLDER}${id}/`;

/** The path of the project file that a fork's file stands in for, or null for a file of the project itself. */
export const shotCodeOriginalPath = (path) => (path.startsWith(SHOT_CODE_VERSIONS_FOLDER) ? path.split('/').slice(2).join('/') || null : null);

/** Which version an entry (a shot's `code`, or one of its `versions`) is. */
export const shotCodeVersionId = (entry) => entry?.version?.id || FIRST_SHOT_CODE_VERSION;
const numberOf = (entry) => entry.version?.number || 1;
/** A shot's versions as stored, the one in use first. */
const entriesOf = (code) => {
  const { versions = [], ...inUse } = code || {};
  return [inUse, ...versions];
};

const textOf = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);

function normalizeEntry({ files, run, note, version }) {
  const forked = isForkId(version?.id) && Number.isInteger(version.number) && version.number > 1;
  return {
    files: [...new Set((Array.isArray(files) ? files : []).filter(isShotCodeRef))], run: textOf(run), note: textOf(note),
    ...(forked ? { version: { id: version.id, number: version.number, from: isShotCodeName(version.from) ? version.from : null } } : {}),
  };
}

/**
 * A shot's `code` as stored: each reference once, trimmed text, every version once and under a number of its
 * own, and null when it holds nothing.
 */
export function normalizeShotCode(code) {
  if (!code || typeof code !== 'object') return null;
  const inUse = normalizeEntry(code), kept = [inUse];
  for (const stored of Array.isArray(code.versions) ? code.versions : []) {
    const entry = normalizeEntry(stored || {});
    if (kept.some((other) => shotCodeVersionId(other) === shotCodeVersionId(entry))) continue;
    if (kept.some((other) => numberOf(other) === numberOf(entry))) entry.version.number = Math.max(...kept.map(numberOf)) + 1;
    kept.push(entry);
  }
  const versions = kept.slice(1);
  if (!versions.length) return inUse.files.length || inUse.run || inUse.note || inUse.version ? inUse : null;
  return { ...inUse, versions };
}

/** A shot's versions by number: `[{ id, number, from, files, run, note, inUse }]`. None for a shot without code. */
export const shotCodeVersions = (code) => (code ? entriesOf(code) : []).map((entry, index) => ({
  id: shotCodeVersionId(entry), number: numberOf(entry), from: entry.version?.from || null, files: entry.files, run: entry.run, note: entry.note, inUse: index === 0,
})).sort((a, b) => a.number - b.number);

/** The code with version `id` in use. */
export function selectShotCodeVersion(code, id) {
  const [inUse, ...others] = entriesOf(code);
  const chosen = others.find((entry) => shotCodeVersionId(entry) === id);
  return chosen ? { ...chosen, versions: [...others.filter((entry) => entry !== chosen), inUse] } : code;
}

/** The code with a new version `id` in use: what version `from` runs, with `files` as its own. */
export function forkShotCode(code, { id, from, files }) {
  const entries = entriesOf(code);
  const { run, note } = entries.find((entry) => shotCodeVersionId(entry) === from);
  return normalizeShotCode({ files, run, note, version: { id, number: Math.max(...entries.map(numberOf)) + 1, from }, versions: entries });
}

/** The code without version `id`, which must not be the one in use. */
export const dropShotCodeVersion = (code, id) => normalizeShotCode({ ...code, versions: (code.versions || []).filter((entry) => shotCodeVersionId(entry) !== id) });

/**
 * The code of two shots joined into one. In use: every reference, and each different command and note once.
 * The other versions of both stay. Where both have the same one, such as Version 1, the first shot's is kept.
 */
export function joinShotCode(first, second) {
  const joined = (key) => [...new Set([first?.[key], second?.[key]].filter(Boolean))].join('\n');
  return normalizeShotCode({
    files: [...(first?.files || []), ...(second?.files || [])], run: joined('run'), note: joined('note'), version: first ? first.version : second?.version,
    versions: [...(first?.versions || []), ...(second?.versions || [])],
  });
}

/**
 * The clip a version drew: the one the shot plays, or else its newest. A clip that was rejected while its version
 * was not in use still counts. A clip from before clips said which version drew them (`codeClip` alone) is the one
 * of the version in use.
 */
export function shotCodeClip(scene, versionId) {
  const inUse = versionId === shotCodeVersionId(scene.code);
  const clips = (scene.takes || []).filter((take) => take?.kind === 'video');
  const playing = clips.find((take) => take.assetId === scene.videoHistoryId);
  const drawn = clips.filter((take) => take.code?.version === versionId), kept = drawn.filter((take) => take.status !== 'rejected');
  if (kept.length) return kept.includes(playing) ? playing : kept.at(-1);
  if (inUse) return scene.codeClip && playing && !playing.code ? playing : null;
  return drawn.at(-1) || null;
}

/** `takes` with the clip the shot plays marked as drawn by the version in use (`take.code`), where only `codeClip` said so. */
export const markShotCodeClip = (scene, takes) => (scene?.codeClip ? takes?.map((take) => (take?.kind === 'video' && take.assetId === scene.videoHistoryId && !take.code
  ? { ...take, code: { version: shotCodeVersionId(scene.code) } } : take)) : takes);

/** `codeClip` describes the clip in the slot. A clip drawn from code says so itself too (`take.code`), so it can leave the slot and come back. */
export function keepCodeClipWithItsClip(before, after) {
  if (before?.videoHistoryId === after.videoHistoryId) return after;
  const { codeClip: _earlier, ...rest } = after;
  const takes = markShotCodeClip(before, after.takes);
  const drawn = (takes || []).some((take) => take?.kind === 'video' && take.assetId === after.videoHistoryId && take.code);
  return { ...rest, ...(takes ? { takes } : {}), ...(drawn ? { codeClip: true } : {}) };
}

const SHOT_CODE_INDEX = Symbol('shotCodeIndex');
const isShotCodeIndex = (value) => Boolean(value?.[SHOT_CODE_INDEX]);

/**
 * Pure path index over `files`: maps each exact file path and each ancestor folder prefix (bounded by
 * `SHOT_CODE_LIMITS.depth`) to matching indices in `files` order. Pass the result to `resolveShotCode`,
 * `shotCodeFiles`, or `shotCodeUses` to reuse one index across repeated queries on the same file list.
 */
export function indexShotCodeFiles(files) {
  if (isShotCodeIndex(files)) return files;
  const list = files || [];
  const exact = new Map();
  const prefixes = new Map();
  for (let i = 0; i < list.length; i += 1) {
    const path = list[i]?.path;
    if (typeof path !== 'string') continue;
    let exactBucket = exact.get(path);
    if (!exactBucket) { exactBucket = []; exact.set(path, exactBucket); }
    exactBucket.push(i);
    let slash = path.indexOf('/');
    while (slash !== -1) {
      const prefix = path.slice(0, slash + 1);
      let bucket = prefixes.get(prefix);
      if (!bucket) { bucket = []; prefixes.set(prefix, bucket); }
      bucket.push(i);
      slash = path.indexOf('/', slash + 1);
    }
  }
  return Object.freeze({ [SHOT_CODE_INDEX]: true, files: list, exact, prefixes });
}

const lookupShotCodeRef = (index, ref) => (typeof ref === 'string' && ref.endsWith('/') ? index.prefixes.get(ref) : index.exact.get(ref));

function matchedIndices(index, refs) {
  const count = Array.isArray(refs) ? refs.length : refs.size;
  if (count === 0) return [];
  if (count === 1) {
    const [only] = refs;
    return lookupShotCodeRef(index, only) || [];
  }
  const seen = new Set();
  for (const ref of refs) {
    const bucket = lookupShotCodeRef(index, ref);
    if (!bucket) continue;
    for (let i = 0; i < bucket.length; i += 1) seen.add(bucket[i]);
  }
  if (!seen.size) return [];
  const indices = [...seen];
  indices.sort((a, b) => a - b);
  return indices;
}

/** What each of a shot's references finds in the folder: `[{ ref, files }]`. No files means it is not on this machine. */
export function resolveShotCode(code, files) {
  const refs = code?.files;
  if (!refs?.length) return [];
  const index = indexShotCodeFiles(files);
  return refs.map((ref) => {
    const bucket = lookupShotCodeRef(index, ref);
    return { ref, files: bucket ? bucket.map((i) => index.files[i]) : [] };
  });
}

/** The files a shot names, each once. */
export function shotCodeFiles(code, files) {
  const refs = code?.files;
  if (!refs?.length) return [];
  const index = indexShotCodeFiles(files);
  const indices = matchedIndices(index, refs);
  return indices.map((i) => index.files[i]);
}

/** The ids of the shots that name each file in any of their versions, by path. */
export function shotCodeUses(scenes, files) {
  const uses = new Map();
  if (!scenes?.length) return uses;
  const index = indexShotCodeFiles(files);
  if (!index.files.length) return uses;
  for (const scene of scenes) {
    if (!scene?.code) continue;
    const refs = new Set();
    for (const entry of entriesOf(scene.code)) {
      for (const ref of entry.files || []) refs.add(ref);
    }
    if (!refs.size) continue;
    const indices = matchedIndices(index, refs);
    for (let i = 0; i < indices.length; i += 1) {
      const { path } = index.files[indices[i]];
      let list = uses.get(path);
      if (!list) { list = []; uses.set(path, list); }
      list.push(scene.sceneId);
    }
  }
  return uses;
}

/** The files every shot may use: no shot names them, and they are not what a deleted shot's fork left behind. `uses` is shotCodeUses. */
export const sharedShotCodeFiles = (files, uses) => files.filter(({ path }) => !uses.has(path) && !shotCodeOriginalPath(path));
