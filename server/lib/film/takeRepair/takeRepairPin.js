/**
 * A pinned repair baseline for a Film or Music Video shot (#25126): request diff, check times, neighbors and verdicts.
 *
 * Browser-safe and pure. A pin names one saved still or clip that later repairs must not
 * lose, whatever the shot's current selection, approval or newest take. Its `request` is the
 * effective request recorded for that take when it was pinned; a field the take never
 * recorded is null (unknown) and stays unknown in every comparison. Prompt wording is text
 * evidence only: matching wording never approves media, and only a recorded visual check
 * can say a protected detail survived.
 */

export const TAKE_REPAIR_PRESERVE_MAX = 8;
export const TAKE_REPAIR_DETAIL_MAX = 200;
export const TAKE_REPAIR_FAULT_MAX = 500;
export const TAKE_REPAIR_CHECKS_MAX = 20;
export const TAKE_REPAIR_PROMPT_MAX = 20000;
export const TAKE_REPAIR_REFERENCES_MAX = 32;
export const TAKE_REPAIR_SETTINGS_MAX = 24;
export const TAKE_REPAIR_MEDIA_KINDS = ['still', 'clip'];
/** Per protected detail: survived, lost, or not looked at yet. */
export const TAKE_REPAIR_DETAIL_RESULTS = ['kept', 'lost', 'unchecked'];
/** The one concrete fault: fixed, still there, or not looked at yet. Recorded apart from the details. */
export const TAKE_REPAIR_FAULT_RESULTS = ['fixed', 'not-fixed', 'unchecked'];
/** A still is also inspected whole, so a fix in one region cannot hide a new break elsewhere. */
export const TAKE_REPAIR_FULL_IMAGE_RESULTS = ['ok', 'problem', 'unchecked'];
/** Scalar request fields, in display order. */
export const TAKE_REPAIR_REQUEST_FIELDS = Object.freeze([['model', 'Model'], ['camera', 'Camera'], ['audio', 'Audio']]);

const known = (value) => value !== null && value !== undefined;
const collapse = (text) => String(text).replace(/\s+/g, ' ').trim();
const sameText = (a, b) => collapse(a) === collapse(b);

/** A request with every field present: anything not recorded is null (unknown). */
export function normalizeTakeRepairRequest(raw) {
  const request = raw && typeof raw === 'object' ? raw : {};
  const text = (value) => (typeof value === 'string' ? value : null);
  const list = (value) => (Array.isArray(value) ? value : null);
  const references = list(request.references)?.filter((ref) => ref && typeof ref.id === 'string' && ref.id)
    .map((ref) => ({ id: ref.id, role: typeof ref.role === 'string' && ref.role ? ref.role : null })) ?? null;
  const settings = request.settings && typeof request.settings === 'object' && !Array.isArray(request.settings)
    ? Object.fromEntries(Object.entries(request.settings).filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value)))
    : null;
  return {
    prompt: text(request.prompt),
    promptAdditions: list(request.promptAdditions)?.filter((item) => typeof item === 'string' && item.trim()) ?? null,
    references,
    model: text(request.model),
    camera: text(request.camera),
    audio: text(request.audio),
    settings,
  };
}

/** Sentences (or lines) of a prompt, whitespace collapsed. */
function sentences(prompt) {
  return String(prompt).split(/(?<=[.!?])\s+|\n+/).map(collapse).filter(Boolean);
}

/** Items in `a` that `b` lacks, counting repeats (a multiset difference). */
function missingFrom(a, b) {
  const left = new Map();
  for (const item of b) left.set(item, (left.get(item) || 0) + 1);
  const out = [];
  for (const item of a) {
    const count = left.get(item) || 0;
    if (count) left.set(item, count - 1);
    else out.push(item);
  }
  return out;
}

/** Non-overlapping, case-insensitive occurrences of `phrase` in `text`. */
export function countPhrase(text, phrase) {
  const haystack = collapse(text).toLowerCase();
  const needle = collapse(phrase).toLowerCase();
  if (!needle) return 0;
  let count = 0;
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + needle.length)) count += 1;
  return count;
}

/**
 * Each protected detail's wording in the baseline prompt against the proposed one. `lost`: no
 * occurrence left; `reduced`: a repeated occurrence was dropped; `absent`: the baseline never
 * worded it, so only a visual check can speak for it; `unknown`: either prompt was not recorded.
 */
export function protectedWordingChanges(baselinePrompt, proposedPrompt, preserve = []) {
  return preserve.map((phrase) => {
    if (!known(baselinePrompt) || !known(proposedPrompt)) return { phrase, status: 'unknown', before: null, after: null };
    const before = countPhrase(baselinePrompt, phrase);
    const after = countPhrase(proposedPrompt, phrase);
    let status = 'kept';
    if (before === 0) status = 'absent';
    else if (after === 0) status = 'lost';
    else if (after < before) status = 'reduced';
    return { phrase, status, before, after };
  });
}

function listDiff(before, after) {
  if (!known(before) || !known(after)) return { status: 'unknown', added: [], removed: [] };
  const added = missingFrom(after, before);
  const removed = missingFrom(before, after);
  return { status: added.length || removed.length ? 'changed' : 'same', added, removed };
}

function referenceDiff(before, after) {
  if (!known(before) || !known(after)) return { status: 'unknown', added: [], removed: [], roleChanged: [], reordered: false };
  const beforeIds = before.map((ref) => ref.id);
  const afterIds = after.map((ref) => ref.id);
  const added = after.filter((ref) => !beforeIds.includes(ref.id));
  const removed = before.filter((ref) => !afterIds.includes(ref.id));
  const roleChanged = after.flatMap((ref) => {
    const prior = before.find((item) => item.id === ref.id);
    return prior && prior.role !== ref.role ? [{ id: ref.id, from: prior.role, to: ref.role }] : [];
  });
  const commonBefore = beforeIds.filter((id) => afterIds.includes(id));
  const commonAfter = afterIds.filter((id) => beforeIds.includes(id));
  const reordered = commonBefore.some((id, index) => commonAfter[index] !== id);
  const changed = added.length || removed.length || roleChanged.length || reordered;
  return { status: changed ? 'changed' : 'same', added, removed, roleChanged, reordered };
}

function scalarDiff(key, label, before, after) {
  if (!known(before) || !known(after)) return { key, label, status: 'unknown', before: before ?? null, after: after ?? null };
  return { key, label, status: sameText(before, after) ? 'same' : 'changed', before, after };
}

/**
 * The pinned baseline's request against the request the next edit, extension or rerender would send.
 * `flagged` counts protected wording that was lost or reduced; it is a text warning, never a verdict.
 */
export function takeRepairRequestDiff(baselineRaw, proposedRaw, preserve = []) {
  const baseline = normalizeTakeRepairRequest(baselineRaw);
  const proposed = normalizeTakeRepairRequest(proposedRaw);
  const prompt = known(baseline.prompt) && known(proposed.prompt)
    ? listDiff(sentences(baseline.prompt), sentences(proposed.prompt))
    : { status: 'unknown', added: [], removed: [] };
  const settingKeys = [...new Set([...Object.keys(baseline.settings || {}), ...Object.keys(proposed.settings || {})])].sort();
  const settings = !baseline.settings || !proposed.settings
    ? (settingKeys.length ? [{ key: '*', label: 'Settings', status: 'unknown', before: null, after: null }] : [])
    : settingKeys.map((key) => {
      const before = baseline.settings[key];
      const after = proposed.settings[key];
      if (!known(before) || !known(after)) return { key, label: key, status: known(before) || known(after) ? 'changed' : 'unknown', before: before ?? null, after: after ?? null };
      return { key, label: key, status: before === after ? 'same' : 'changed', before, after };
    });
  const protectedWording = protectedWordingChanges(baseline.prompt, proposed.prompt, preserve);
  return {
    prompt,
    promptAdditions: listDiff(baseline.promptAdditions, proposed.promptAdditions),
    references: referenceDiff(baseline.references, proposed.references),
    fields: TAKE_REPAIR_REQUEST_FIELDS.map(([key, label]) => scalarDiff(key, label, baseline[key], proposed[key])),
    settings,
    protectedWording,
    flagged: protectedWording.filter((item) => item.status === 'lost' || item.status === 'reduced').length,
  };
}

/**
 * Where to compare a clip against its pin, in seconds from the take's start: the edges of the
 * usable trim (or of the whole take) and its middle. Each point says whether the pinned take and
 * the candidate reach it, so a shorter candidate shows the gap instead of a silently clamped frame.
 * A still has no times; it is inspected by region and in full.
 */
export function takeRepairCheckTimes(pin, { baselineSec = null, candidateSec = null } = {}) {
  if (!pin || pin.media?.kind !== 'clip') return [];
  const inSec = pin.range?.inSec ?? 0;
  const outSec = pin.range?.outSec ?? baselineSec;
  if (!Number.isFinite(outSec) || outSec <= inSec) return [];
  // One frame at 24 fps back from the out edge, so the last checked frame exists in the take.
  const lastSec = Math.max(inSec, outSec - 1 / 24);
  const points = [['in', 'In edge', inSec], ['middle', 'Middle', (inSec + outSec) / 2], ['out', 'Out edge', lastSec]];
  const reaches = (duration, sec) => (Number.isFinite(duration) ? sec < duration : null);
  return points.map(([id, label, sec]) => ({ id, label, sec, inBaseline: reaches(baselineSec, sec), inCandidate: reaches(candidateSec, sec) }));
}

/** The shots on either side of `shotId` in cut order; null at a sequence boundary. */
export function takeRepairNeighbors(shots, shotId, idOf = (shot) => shot?.sceneId) {
  const list = Array.isArray(shots) ? shots : [];
  const index = list.findIndex((shot) => idOf(shot) === shotId);
  if (index === -1) return { previous: null, next: null };
  return { previous: list[index - 1] ?? null, next: list[index + 1] ?? null };
}

/**
 * The pinned media among a shot's current takes. `missing` when the pinned file is no longer a
 * take: the caller shows that and never substitutes another (the newest) take.
 */
export function resolveTakeRepairPin(pin, takes, idOf = (take) => take?.id) {
  if (!pin) return { status: 'none', take: null };
  const take = (Array.isArray(takes) ? takes : []).find((item) => idOf(item) === pin.media.id) ?? null;
  return take ? { status: 'available', take } : { status: 'missing', take: null };
}

/**
 * A recorded check's verdict, kept apart per protected detail and for the fault. A regression is a
 * protected detail marked lost, or (for a still) a problem found in the full image even when the
 * fault itself is fixed. `complete` needs every detail, the fault and a still's full image looked at.
 */
export function summarizeTakeRepairCheck(pin, check) {
  const preserve = pin?.preserve ?? [];
  const details = preserve.map((detail) => ({ detail, result: check?.details?.[detail] ?? 'unchecked' }));
  const still = pin?.media?.kind === 'still';
  const fullImage = still ? (check?.fullImage ?? 'unchecked') : null;
  const fault = check?.fault ?? 'unchecked';
  const lost = details.filter((item) => item.result === 'lost').map((item) => item.detail);
  return {
    details,
    fault,
    fullImage,
    lost,
    regression: lost.length > 0 || fullImage === 'problem',
    complete: Boolean(check) && details.every((item) => item.result !== 'unchecked') && fault !== 'unchecked' && fullImage !== 'unchecked',
  };
}

/** The latest recorded check of `candidateId` against the pin, or null. */
export function latestTakeRepairCheck(pin, candidateId) {
  const checks = (pin?.checks ?? []).filter((check) => check.candidateId === candidateId);
  return checks.length ? checks[checks.length - 1] : null;
}
