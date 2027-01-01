/** Deterministic visual evidence for one refinement: current canonical sources versus its exact parent GLB.
 * The contained Blender check is optional; never substitute generated imagery for an actual render.
 */
import { createHash } from 'node:crypto';
import { lstat, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { atomicWrite } from '../../lib/fileCore.js';
import { CAST_METAHUMAN_BUILD_STALE } from '../../lib/catalog/catalogMetaHumanBuildContract.js';
import { isTopLevelEntryName } from '../../lib/pathSafety.js';

const SHA = bytes => createHash('sha256').update(bytes).digest('hex');
const SIZE = 512;
const LABEL = 38;
const GAP = 12;
const MAX_SOURCE = 128 * 1024 * 1024;
const MAX_PREVIEW = 8 * 1024 * 1024;
const MAX_WAIT_MS = 150_000;
export const CAST_COMPARISON_SHEET = 'comparison.png';
export const CAST_COMPARISON_RECEIPT = 'comparison.json';
export const comparisonInstructions = Object.freeze({
  sheet: CAST_COMPARISON_SHEET, receipt: CAST_COMPARISON_RECEIPT,
  note: 'Current canonical source images beside genuine rest-pose orthographic renders of the selected parent. Source camera, pose, framing and scale may differ; not metric registration.',
});

const localChecks = {
  start: async (...args) => (await import('../blenderChecks/checks.js')).startBlenderCheckOfFile(...args),
  get: async (...args) => (await import('../blenderChecks/checks.js')).getBlenderCheck(...args),
  preview: async (...args) => (await import('../blenderChecks/checks.js')).resolveBlenderCheckPreview(...args),
  cancel: async (...args) => (await import('../blenderChecks/checks.js')).cancelBlenderCheck(...args),
};

const NAMES = Object.freeze({ front: 'Front', side: 'Profile', back: 'Back', face: 'Face' });
const labels = (view) => view === 'face'
  ? ['Canonical portrait (as provided)', 'Selected model · neutral face']
  : [`Canonical source · ${NAMES[view]}`, `Selected model · ${NAMES[view]}`];

export function canonicalComparisonRows(manifest) {
  const rows = ['front', 'side', 'back'].flatMap(view => {
    const reference = manifest.references.find(row => row.mediaKey === manifest.builtFrom[view] && row.view?.slot === view);
    return reference ? [{ view, reference }] : [];
  });
  const portrait = manifest.references.find(row => row.kind === 'portrait');
  if (portrait) rows.push({ view: 'face', reference: portrait });
  return rows;
}

async function verifiedBytes(path, sha256, max) {
  const info = await lstat(path);
  if (!info.isFile() || info.size <= 0 || info.size > max) throw new Error('A comparison input is missing or too large');
  const bytes = await readFile(path);
  if (bytes.length > max || SHA(bytes) !== sha256) throw new Error('A comparison input changed after it was captured');
  return bytes;
}

async function sourceBytes(directory, reference) {
  if (!isTopLevelEntryName(reference.file)) throw new Error('Invalid comparison source');
  return verifiedBytes(join(directory, reference.file), reference.sha256, MAX_SOURCE);
}

async function tile(sharp, bytes) {
  return sharp(bytes, { limitInputPixels: 100_000_000 }).rotate().resize(SIZE, SIZE, {
    fit: 'contain', background: '#232934',
  }).flatten({ background: '#232934' }).png().toBuffer();
}

/** The labels are our own fixed strings. The original image is never cropped or generated. */
async function compose(rows) {
  const { default: sharp } = await import('sharp');
  const width = 2 * SIZE + 3 * GAP;
  const height = rows.length * (LABEL + SIZE + GAP) + GAP;
  const overlays = [];
  for (const [index, row] of rows.entries()) {
    const top = GAP + index * (SIZE + LABEL + GAP);
    for (const [column, bytes] of [row.source, row.render].entries()) {
      const left = GAP + column * (SIZE + GAP);
      const title = labels(row.view)[column];
      const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${LABEL}"><rect width="100%" height="100%" fill="#182031"/><text x="12" y="25" font-family="sans-serif" font-size="18" fill="#fff">${title}</text></svg>`);
      overlays.push({ input: svg, left, top }, { input: await tile(sharp, bytes), left, top: top + LABEL });
    }
  }
  return sharp({ create: { width, height, channels: 3, background: '#111827' } }).composite(overlays).png().toBuffer();
}

const terminal = new Set(['done', 'error', 'canceled']);

const WAIT_REASON = 'The native render did not finish within the refinement preparation window';

async function beforeDeadline(promise, deadline) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(WAIT_REASON)), Math.max(0, deadline - Date.now()));
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function assertCurrent(isCurrent, deadline) {
  if (!await beforeDeadline(Promise.resolve().then(isCurrent), deadline)) {
    const error = new Error('The bound modeling task is no longer active');
    error.code = CAST_METAHUMAN_BUILD_STALE;
    throw error;
  }
}

// Bound even an unfinished start/read and recheck the task while it waits.
// A single rejected/late promise is observed, never left unhandled.
async function whileCurrent(promise, { deadline, pollMs, isCurrent }) {
  const settled = Promise.resolve(promise).then(value => ({ value }), error => ({ failed: true, error }));
  for (;;) {
    await assertCurrent(isCurrent, deadline);
    let timer;
    const outcome = await Promise.race([settled, new Promise(resolve => {
      timer = setTimeout(() => resolve(null), Math.min(Math.max(1, pollMs), Math.max(0, deadline - Date.now())));
    })]).finally(() => clearTimeout(timer));
    if (outcome) {
      if (outcome.failed) throw outcome.error;
      return outcome.value;
    }
    if (Date.now() >= deadline) throw new Error(WAIT_REASON);
  }
}

function cancelActive(check, deps) {
  if (check?.id && !terminal.has(check.status)) {
    // Cancellation is best effort; even a failed/hung cancellation cannot
    // keep the modeling agent parked indefinitely.
    void Promise.resolve().then(() => deps.cancel(check.id)).catch(() => {});
  }
}

async function completedCheck(start, deps, maxWaitMs, pollMs, isCurrent) {
  const deadline = Date.now() + maxWaitMs;
  const waiting = { deadline, pollMs, isCurrent };
  let check, pending;
  try {
    await assertCurrent(isCurrent, deadline);
    pending = Promise.resolve().then(start);
    check = await whileCurrent(pending, waiting);
    await assertCurrent(isCurrent, deadline);
    while (!terminal.has(check.status)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(WAIT_REASON);
      await sleep(Math.min(pollMs, remaining));
      const next = await whileCurrent(deps.get(check.id), waiting);
      if (next?.id !== check.id) throw new Error('The native check identity changed during preparation');
      check = next;
      await assertCurrent(isCurrent, deadline);
    }
    if (check.status !== 'done') throw new Error(check.failure?.message || 'Native Blender comparison render unsuccessful');
    return check;
  } catch (error) {
    if (check) cancelActive(check, deps);
    else if (pending) void pending.then(late => cancelActive(late, deps)).catch(() => {});
    throw error;
  }
}

/**
 * Run at provider admission, before the agent can change local files. Refresh
 * on retry rather than relying on any receipt left by the previous attempt.
 * The comparison is advisory; only the immutable manifest defines the source
 * model and images. A failure writes a truthful receipt, never a fake image.
 */
export async function prepareCastMetaHumanComparison({ directory, manifest, manifestSha256 }, {
  deps = localChecks, maxWaitMs = MAX_WAIT_MS, pollMs = 1000, isCurrent = async () => true,
} = {}) {
  const receipt = { runId: manifest.runId, manifestSha256, model: {
    avatarId: manifest.base.avatarId, revision: manifest.base.revision, sha256: manifest.base.sha256,
  }, note: comparisonInstructions.note };
  // A retry must not mistake an older attempt's sheet for the current check.
  await rm(join(directory, CAST_COMPARISON_SHEET), { force: true });
  await rm(join(directory, CAST_COMPARISON_RECEIPT), { force: true });
  let result;
  try {
    const canonical = canonicalComparisonRows(manifest);
    if (!canonical.length) throw new Error('No current canonical views are available');
    const check = await completedCheck(() => deps.start({
      root: directory, name: manifest.base.file,
      input: { kind: 'cast-metahuman-comparison', runId: manifest.runId, castIngredientId: manifest.castIngredientId, manifestSha256 },
    }, { views: canonical.map(row => row.view), expressions: [], size: SIZE }), deps, maxWaitMs, pollMs, isCurrent);
    if (check.input?.sha256 !== manifest.base.sha256 || check.input?.runId !== manifest.runId
      || check.input?.manifestSha256 !== manifestSha256) throw new Error('Native render did not verify the selected model snapshot');
    const rows = [];
    const provenance = [];
    const omitted = [];
    for (const { view, reference } of canonical) {
      // The checker can fall back to the top of the model when no weighted
      // head bone is resolved. Never label that estimate a real face.
      if (view === 'face' && check.report?.faceFraming !== 'head-bone') {
        omitted.push({ view, reason: 'Native check could not identify weighted head geometry; the estimated face crop is not used.' });
        continue;
      }
      const preview = check.previews?.find(row => row.view === view && !row.expression);
      if (!preview || preview.file !== `${view}.png`) throw new Error('Native render did not return the requested view');
      const source = await sourceBytes(directory, reference);
      const render = await verifiedBytes(await deps.preview(check.id, preview.file), preview.sha256, MAX_PREVIEW);
      rows.push({ view, source, render });
      provenance.push({ view, source: { mediaKey: reference.mediaKey, kind: reference.kind, sha256: reference.sha256 }, render: { sha256: preview.sha256 } });
    }
    if (!rows.length) throw new Error('No verified matched views could be composed');
    const sheet = await compose(rows);
    await atomicWrite(join(directory, CAST_COMPARISON_SHEET), sheet, { mode: 0o400 });
    result = { ...receipt, status: 'ready', file: CAST_COMPARISON_SHEET, sha256: SHA(sheet), rows: provenance, omitted,
      nativeCheck: { id: check.id, recipe: check.recipe, tool: check.tool, driver: check.driver, bounds: check.report?.bounds, faceFraming: check.report?.faceFraming ?? null } };
  } catch (error) {
    if (error.code === CAST_METAHUMAN_BUILD_STALE) throw error;
    result = { ...receipt, status: 'unavailable', reason: String(error.message || 'Native comparison unavailable').slice(0, 500) };
  }
  await atomicWrite(join(directory, CAST_COMPARISON_RECEIPT), result, { mode: 0o400 });
  return result;
}
