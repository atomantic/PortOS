/**
 * Lyric lines, phrases, pacing, text cues and title or credit text typed into the open Music Video and not yet saved.
 *
 * These fields save when the director leaves them, so a record that arrives while one is being typed (a clip
 * landed, the lyrics finished aligning, another tab saved) must not put the old text back. The value each field
 * had before the typing is kept on the open project under a symbol, which object spread carries along and
 * JSON leaves out. An incoming record is merged against it entry by entry: what was typed stays, the rest is new.
 */

const TYPED = Symbol('typedProjectFields');
const FIELDS = ['lyricCues', 'phrases', 'pacing', 'composition', 'titleCard', 'creditsOutro'];

const same = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);
const isRecord = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const isEntryList = (value) => Array.isArray(value) && value.every((entry) => isRecord(entry) && entry.id != null);

function mergeTyped(before, mine, next) {
  if (same(before, mine)) return next;
  if ([before, mine, next].every(isEntryList)) {
    const byId = (list) => new Map(list.map((entry) => [entry.id, entry]));
    const [old, held] = [byId(before), byId(mine)];
    return next.map((entry) => (old.has(entry.id) && held.has(entry.id) ? mergeTyped(old.get(entry.id), held.get(entry.id), entry) : entry));
  }
  if (![before, mine, next].every(isRecord)) return mine;
  const merged = { ...next };
  for (const key of new Set([...Object.keys(before), ...Object.keys(mine)])) {
    const value = mergeTyped(before[key], mine[key], next[key]);
    if (value === undefined) delete merged[key];
    else merged[key] = value;
  }
  return merged;
}

const withMarks = (project, marks) => ({ ...project, [TYPED]: marks });

/** `project` with a local edit applied, remembering what each typed field held before it. */
export function typeProjectFields(project, patch) {
  const marks = { ...project[TYPED] };
  for (const field of FIELDS) if (field in patch && !(field in marks)) marks[field] = project[field];
  return withMarks({ ...project, ...patch }, marks);
}

/** `project` once `saved` (the patch) reached the server: only text typed since that save still counts as typed. */
export function settleTypedFields(project, saved) {
  const marks = { ...project[TYPED] };
  for (const field of Object.keys(saved)) {
    if (!(field in marks)) continue;
    if (same(project[field], saved[field])) delete marks[field];
    else marks[field] = saved[field];
  }
  return withMarks(project, marks);
}

/** `next` (a newer record) keeping the text typed into `held` and not saved yet. */
export function keepTypedFields(held, next) {
  const kept = { ...next };
  const marks = {};
  for (const [field, before] of Object.entries(held?.[TYPED] || {})) {
    const value = mergeTyped(before, held[field], next[field]);
    if (same(value, next[field])) continue;
    kept[field] = value;
    marks[field] = next[field];
  }
  return withMarks(kept, marks);
}
