/**
 * Native Blender checks: import one staged GLB or FBX on the host for an agent, measure it, and render fixed views and expressions.
 *
 * Storage: `ephemeral-file` for `data/blender-checks/<id>/` (result.json and its
 * PNGs), excluded from backups and pruned to the newest few. The source asset
 * is read once and never written; the hash in the result is of the exact bytes
 * Blender opened.
 *
 * The operator's Trusted local choice is what allows a check, as for every
 * other Blender lane PortOS runs for an agent, and nothing here changes it. The
 * check itself still runs in the contained worker (driver.js). It measures a
 * file; it does not replace the MetaHuman importer's own rig checks.
 */
import { constants } from 'node:fs';
import { lstat, mkdir, open, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { blenderCheckFindings, blenderCheckViewFile } from '../../lib/blenderCheckRecipes.js';
import { blenderCheckIdSchema, blenderCheckReportSchema } from '../../lib/blenderCheckValidation.js';
import { CANCEL_ALREADY_TERMINAL } from '../../lib/cancelResponse.js';
import { atomicWrite, sha256File, sha256Text } from '../../lib/fileCore.js';
import { fileRevision } from '../../lib/fileRevisionCache.js';
import { createFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { readGlbDocument } from '../../lib/humanoidAvatars/glbContainer.js';
import { PATHS } from '../../lib/paths.js';
import { MAX_VOICE_RIG_BYTES } from '../../lib/voice/riggedAvatar.js';
import { assertInsideWithoutSymlinks, blenderRefusal } from '../blenderWorkspace/containment.js';
import { createBlenderJobRegistry } from '../blenderWorkspace/jobRegistry.js';
import { BLENDER_CHECK_NEEDS_TRUSTED_LOCAL } from '../blenderWorkspace/toolState.js';
import { requireTrustedLocalBlender } from '../blenderWorkspace/worker.js';
import { currentContainmentMechanism } from '../codeAnimation/containedWorker.js';
import { trackedRenderMap } from '../renderActivity.js';
import { BLENDER_CHECK_LIMITS, BLENDER_CHECK_SAMPLES, readBlenderCheckDriver, runBlenderCheckDriver } from './driver.js';

const KEPT = 20;
// Each waiting check holds its asset in memory.
const MAX_UNFINISHED = 3;
const MAX_REPORT_BYTES = 8 * 1024 * 1024;
const FBX_MAGIC = Buffer.from('Kaydara FBX Binary  \0', 'latin1');
const NOTE = 'Measured in Blender. MetaHuman import and rig validation are separate and still required.';

const OWNER = { emit: () => {} };
const registry = createBlenderJobRegistry({ keyOf: () => 'checks', label: 'Blender check', keptPerOwner: KEPT, targetOf: ({ id }) => id });
const inFlight = trackedRenderMap('blender-check', { noun: 'Blender check' });
const queueRun = createFileWriteQueue();

const checkDir = (id) => join(PATHS.blenderChecks, id);
const notFound = () => blenderRefusal('That Blender check is not on this machine', 'NOT_FOUND', 404);

/** One regular file's bytes: no link on the way to it or at it, and no larger than the GLB importer takes. */
async function readAsset(root, path) {
  await assertInsideWithoutSymlinks(root, path);
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0)).catch((error) => {
    if (error.code === 'ENOENT') throw blenderRefusal('That file is not on this machine', 'NOT_FOUND', 404);
    throw blenderRefusal('That file could not be opened for a Blender check', 'BLENDER_CHECK_INPUT');
  });
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw blenderRefusal('A Blender check needs a regular file', 'BLENDER_CHECK_INPUT');
    if (info.size > MAX_VOICE_RIG_BYTES) throw blenderRefusal('The file is over the 128 MiB limit of a Blender check', 'BLENDER_CHECK_INPUT', 413);
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** The asset's format from its content; its name decides nothing. */
function assetFormat(bytes) {
  if (bytes.subarray(0, FBX_MAGIC.length).equals(FBX_MAGIC)) return 'fbx';
  try {
    readGlbDocument(bytes);
  } catch (error) {
    throw blenderRefusal(`The file is not a self-contained GLB or a binary FBX: ${error.message}`, 'BLENDER_CHECK_INPUT', 422);
  }
  return 'glb';
}

async function readSource(source) {
  if (source.kind === 'upload') {
    return { bytes: await readAsset(PATHS.uploads, join(PATHS.uploads, source.filename)), input: { kind: 'upload', name: source.filename } };
  }
  const { blenderModelWorkspaceDir, resolveBlenderModelBuildFile } = await import('../blenderModels/workspace.js');
  const { requireBlenderModel } = await import('../blenderModels/models.js');
  const model = await requireBlenderModel(source.modelId);
  if (!model.builds.some((build) => build.id === source.buildId && build.status === 'complete')) {
    throw blenderRefusal('That build has not completed', 'NOT_FOUND', 404);
  }
  const { absolute } = await resolveBlenderModelBuildFile(source.modelId, source.buildId, 'model.glb');
  return { bytes: await readAsset(blenderModelWorkspaceDir(source.modelId), absolute), input: { kind: 'blender-model', name: 'model.glb', modelId: source.modelId, buildId: source.buildId } };
}

// A Blender binary is hundreds of megabytes: hash it once per installed file.
let hashedTool = null;
async function toolHash(executable) {
  const identity = `${executable}:${await fileRevision(executable)}`;
  if (hashedTool?.identity !== identity) hashedTool = { identity, sha256: await sha256File(executable) };
  return hashedTool.sha256;
}

/** Check and keep what the worker left: exactly the report and the pictures it should have made. */
async function keepOutputs(id, recipe, directory, outputs) {
  const report = outputs.find((file) => file.path === 'report.json');
  if (!report || report.bytes > MAX_REPORT_BYTES) throw new Error('The check left no usable report.');
  const parsed = blenderCheckReportSchema.safeParse(JSON.parse(await readFile(join(directory, 'report.json'), 'utf8')));
  if (!parsed.success) throw new Error('The check left a report PortOS does not understand.');
  const posed = new Set(parsed.data.expressions.filter((entry) => entry.shapes.length).map((entry) => entry.id));
  const expected = [
    ...recipe.views.flatMap((view) => recipe.looks.map((look) => ({ file: blenderCheckViewFile(view, look), view, look }))),
    ...recipe.expressions.filter((expression) => posed.has(expression)).map((expression) => ({ file: `expression-${expression}.png`, view: 'face', expression })),
  ];
  const allowed = new Set(['report.json', ...expected.map(({ file }) => file)]);
  if (outputs.length !== allowed.size || outputs.some((file) => !allowed.has(file.path))) throw new Error('The check did not leave exactly the files it was asked for.');
  const { default: sharp } = await import('sharp');
  const previews = [];
  for (const entry of expected) {
    const bytes = await readFile(join(directory, entry.file));
    const image = sharp(bytes, { limitInputPixels: recipe.size ** 2 });
    const { format, width, height } = await image.metadata();
    if (format !== 'png' || width !== recipe.size || height !== recipe.size) throw new Error(`The check left an unusable picture: ${entry.file}`);
    // Decodes every pixel, so a truncated file is refused here and not by whoever opens it.
    await image.stats();
    await atomicWrite(join(checkDir(id), entry.file), bytes);
    previews.push({ ...entry, bytes: bytes.length, sha256: sha256Text(bytes), width, height, url: `/api/blender-checks/${id}/files/${entry.file}` });
  }
  return { report: parsed.data, findings: blenderCheckFindings(parsed.data), previews };
}

async function prune() {
  const unfinished = new Set(registry.active(OWNER).map(({ job }) => job.id));
  const folders = await Promise.all((await readdir(PATHS.blenderChecks)).filter((name) => !unfinished.has(name) && blenderCheckIdSchema.safeParse(name).success)
    .map(async (name) => ({ name, at: (await lstat(checkDir(name))).mtimeMs })));
  for (const { name } of folders.sort((a, b) => b.at - a.at).slice(KEPT)) await rm(checkDir(name), { recursive: true, force: true });
}

async function runCheck(entry, { tool, driver, asset, recipe, limits }) {
  const { id } = entry.job;
  const { signal } = entry.abort;
  const facts = { input: entry.job.input, recipe: entry.job.recipe, tool: entry.job.tool, driver: entry.job.driver, limits };
  let kept = null;
  let failure = signal.aborted ? { code: 'canceled', stage: 'queued', message: 'Blender was canceled.' } : null;
  try {
    await mkdir(checkDir(id), { recursive: true });
    if (!failure) {
      registry.update(entry, { status: 'running', stage: 'start' });
      ({ failure } = await runBlenderCheckDriver({
        tool, driver, asset, recipe, limits, signal,
        onStage: (stage) => registry.update(entry, { stage }),
        onOutput: async (directory, outputs) => { kept = await keepOutputs(id, recipe, directory, outputs); },
      }));
      if (!failure && !kept) throw new Error('The check left no files.');
    }
  } catch (error) {
    failure = { code: 'invalid-output', stage: entry.job.stage, message: error.message };
  }
  const status = !failure ? 'done' : failure.code === 'canceled' ? 'canceled' : 'error';
  const result = {
    id, status, ...facts, failure, ...(failure ? { report: null, findings: [], previews: [] } : kept), note: NOTE,
    queuedAt: entry.job.queuedAt, startedAt: entry.job.startedAt, finishedAt: new Date().toISOString(),
  };
  // Written last, so a folder without it is a check that never finished.
  await atomicWrite(join(checkDir(id), 'result.json'), result).catch((error) => console.error(`❌ Blender check ${id} could not be saved: ${error.message}`));
  registry.update(entry, { status, result });
  console.log(`🧊 Blender check ${id}: ${status}${failure ? ` at ${failure.stage} (${failure.code}: ${failure.message})` : ` (pictures: ${result.previews.length}, findings: ${result.findings.length})`}`);
  await prune().catch((error) => console.error(`❌ Old Blender checks were not removed: ${error.message}`));
}

const shown = ({ result, ...job }) => result ?? { ...job, failure: null };

/**
 * Queue a check of `bytes`. `input` says where they came from. The same bytes
 * under the same recipe while one is unfinished answer with that check.
 */
export async function startBlenderCheckOfBytes({ bytes, input }, { views, looks = ['textured'], expressions, size }, { limits = BLENDER_CHECK_LIMITS } = {}) {
  const tool = await requireTrustedLocalBlender(BLENDER_CHECK_NEEDS_TRUSTED_LOCAL);
  const mechanism = await currentContainmentMechanism();
  if (!mechanism.supported) throw blenderRefusal(`A Blender check runs only inside the worker sandbox. ${mechanism.reason}`, 'BLENDER_CHECK_NEEDS_SANDBOX', 409);
  const format = assetFormat(bytes);
  const recipe = { views, looks, expressions, size };
  const [driver, executableSha256] = await Promise.all([readBlenderCheckDriver(), toolHash(tool.executable)]);
  const described = {
    input: { ...input, format, bytes: bytes.length, sha256: sha256Text(bytes) },
    recipe: { ...recipe, samples: BLENDER_CHECK_SAMPLES, engine: 'CYCLES', device: 'CPU' },
    tool: { name: 'Blender', version: tool.version, executableSha256, sandbox: mechanism.id },
    driver: { sha256: driver.sha256 },
  };
  const unfinished = registry.active(OWNER);
  const same = unfinished.find(({ job, abort }) => !abort.signal.aborted && JSON.stringify([job.input, job.recipe]) === JSON.stringify([described.input, described.recipe]));
  if (same) return shown(same.job);
  if (unfinished.length >= MAX_UNFINISHED) throw blenderRefusal('Three Blender checks are already waiting or running. Wait for one to finish, or cancel it.', 'BLENDER_CHECK_BUSY', 409);
  const entry = registry.create(OWNER, { kind: 'check', stage: 'queued', ...described });
  inFlight.set(entry.job.id, true);
  const queued = shown({ ...entry.job });
  void queueRun(() => runCheck(entry, { tool, driver, asset: { format, bytes }, recipe, limits }).finally(() => inFlight.delete(entry.job.id)))
    .catch((error) => console.error(`❌ Blender check ${entry.job.id} failed: ${error.message}`));
  return queued;
}

/** Queue a check of an uploaded file or a completed Blender model build (`blenderCheckSchema`). */
export async function startBlenderCheck({ source, ...recipe }) {
  return startBlenderCheckOfBytes(await readSource(source), recipe);
}

/** Queue a check of one file inside `root`, a workspace its caller has already bound to a run. */
export async function startBlenderCheckOfFile({ root, name, input }, recipe) {
  return startBlenderCheckOfBytes({ bytes: await readAsset(root, join(root, name)), input: { ...input, name } }, recipe);
}

/** A check's progress, or its result: from memory, else from disk. */
export async function getBlenderCheck(id) {
  const entry = registry.entry(OWNER, id);
  if (entry) return shown(entry.job);
  const saved = await readFile(join(checkDir(id), 'result.json'), 'utf8').catch((error) => {
    if (error.code === 'ENOENT') throw notFound();
    throw error;
  });
  return JSON.parse(saved);
}

export async function cancelBlenderCheck(id) {
  const entry = registry.entry(OWNER, id);
  if (!entry) return (await getBlenderCheck(id)) && CANCEL_ALREADY_TERMINAL;
  if (!registry.isActive(entry)) return CANCEL_ALREADY_TERMINAL;
  entry.abort.abort();
  return true;
}

/** One picture the finished check lists: its absolute path. */
export async function resolveBlenderCheckPreview(id, file) {
  const { previews = [] } = await getBlenderCheck(id);
  if (!previews.some((preview) => preview.file === file)) throw notFound();
  return join(checkDir(id), file);
}

/** Test seam: wait for every queued check. */
export const blenderChecksSettled = () => queueRun.idle();
