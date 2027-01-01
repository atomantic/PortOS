/** Deterministic visual evidence for one refinement: current canonical sources versus its exact parent GLB.
 * The contained Blender check is optional; never substitute generated imagery for an actual render.
 */
import { createHash } from 'node:crypto';
import { lstat, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { atomicWrite } from '../../lib/fileCore.js';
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

async function completedCheck(check, deps, maxWaitMs, pollMs) {
  const deadline = Date.now() + maxWaitMs;
  while (!terminal.has(check.status)) {
    if (Date.now() >= deadline) {
      await deps.cancel(check.id).catch(() => {});
      throw new Error('The native render did not finish within the refinement preparation window');
    }
    await sleep(pollMs);
    check = await deps.get(check.id);
  }
  if (check.status !== 'done') throw new Error(check.failure?.message || 'Native Blender comparison render unsuccessful');
  return check;
}

/**
 * Run at provider admission, before the agent can change local files. Refresh
 * on retry rather than relying on any receipt left by the previous attempt.
 * The comparison is advisory; only the immutable manifest defines the source
 * model and images. A failure writes a truthful receipt, never a fake image.
 */
export async function prepareCastMetaHumanComparison({ directory, manifest, manifestSha256 }, {
  deps = localChecks, maxWaitMs = MAX_WAIT_MS, pollMs = 1000,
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
    const check = await completedCheck(await deps.start({
      root: directory, name: manifest.base.file,
      input: { kind: 'cast-metahuman-comparison', runId: manifest.runId, castIngredientId: manifest.castIngredientId, manifestSha256 },
    }, { views: canonical.map(row => row.view), expressions: [], size: SIZE }), deps, maxWaitMs, pollMs);
    if (check.input?.sha256 !== manifest.base.sha256 || check.input?.runId !== manifest.runId
      || check.input?.manifestSha256 !== manifestSha256) throw new Error('Native render did not verify the selected model snapshot');
    const rows = [];
    const provenance = [];
    for (const { view, reference } of canonical) {
      const preview = check.previews?.find(row => row.view === view && !row.expression);
      if (!preview || preview.file !== `${view}.png`) throw new Error('Native render did not return the requested view');
      const source = await sourceBytes(directory, reference);
      const render = await verifiedBytes(await deps.preview(check.id, preview.file), preview.sha256, MAX_PREVIEW);
      rows.push({ view, source, render });
      provenance.push({ view, source: { mediaKey: reference.mediaKey, kind: reference.kind, sha256: reference.sha256 }, render: { sha256: preview.sha256 } });
    }
    const sheet = await compose(rows);
    await atomicWrite(join(directory, CAST_COMPARISON_SHEET), sheet, { mode: 0o400 });
    result = { ...receipt, status: 'ready', file: CAST_COMPARISON_SHEET, sha256: SHA(sheet), rows: provenance,
      nativeCheck: { id: check.id, recipe: check.recipe, tool: check.tool, driver: check.driver, bounds: check.report?.bounds } };
  } catch (error) {
    result = { ...receipt, status: 'unavailable', reason: String(error.message || 'Native comparison unavailable').slice(0, 500) };
  }
  await atomicWrite(join(directory, CAST_COMPARISON_RECEIPT), result, { mode: 0o400 });
  return result;
}
