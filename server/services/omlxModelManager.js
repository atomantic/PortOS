/**
 * Download, list and remove the reviewed checkpoints of the managed oMLX server.
 *
 * oMLX serves every directory under its models folder, so a transfer is collected in a sibling folder and moved in
 * once every file is verified and prepared, with a marker that tells it from a directory the operator put there.
 */
import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { assertDownloadFits, assessDownloadPreflight, partialPathFor, siblingDownloadMeta } from '../lib/downloadPreflight.js';
import { ServerError } from '../lib/errorHandler.js';
import { atomicWrite } from '../lib/fileCore.js';
import { buildHfAuthHeaders, buildHfResolveUrl, fetchHuggingfaceModel } from '../lib/huggingfaceLora.js';
import { readJSONFile } from '../lib/jsonIo.js';
import { localModelSafety } from '../lib/localModelSafety.js';
import { OMLX_MODELS, omlxModelById, selectOmlxRepoFiles, withOmlxModelSettings } from '../lib/omlxModels.js';
import { getHfToken } from './hfToken.js';
import { omlxDownloads as downloads, withCheckpointMetadata } from './localLlm/localCheckpointDownloads.js';
import { omlxData } from './omlxManagedRuntime.js';
import { prepareOmlxMtpHead } from './omlxMtpHead.js';

const METADATA_TIMEOUT_MS = 15_000;
const MARKER = '.portos-model.json';

const modelDir = (id) => join(omlxData(), 'models', id);
const downloadDir = (id) => join(omlxData(), 'downloads', id);
const fileSize = (path) => stat(path).then((info) => (info.isFile() ? info.size : 0), () => 0);
const isDirectory = (path) => stat(path).then((info) => info.isDirectory(), () => false);

function requireModel(id) {
  const model = omlxModelById(id);
  if (!model) throw new ServerError('Choose one of the listed oMLX models.', { status: 400, code: 'OMLX_INVALID_MODEL' });
  return model;
}

const isMainWeights = (name) => /^model.*\.safetensors$/.test(name);
const requiredFiles = ({ adapterDir }) => ['config.json', 'mtp.safetensors', `${adapterDir}/adapter_config.json`, `${adapterDir}/adapters.safetensors`];

/**
 * 'ready' for a checkpoint PortOS finished, 'incomplete' for one that has since lost files or is from another
 * revision, 'conflict' for anything else under its name, or null. An incomplete one is PortOS's own, so downloading
 * again replaces it.
 */
async function placedModel(model) {
  const dir = modelDir(model.id);
  if (!await isDirectory(dir)) return null;
  const marker = await readJSONFile(join(dir, MARKER), null, { logError: false });
  if (marker?.repo !== model.repo) return 'conflict';
  if (marker.revision !== model.revision || !marker.files?.some?.(isMainWeights)) return 'incomplete';
  const sizes = await Promise.all([...requiredFiles(model), ...marker.files].map((name) => fileSize(join(dir, name))));
  return sizes.every((size) => size > 0) ? 'ready' : 'incomplete';
}

const conflictError = ({ id }) => new ServerError(
  `The oMLX models folder already has a "${id}" folder that PortOS did not download. Rename or move it, then try again.`,
  { status: 409, code: 'OMLX_MODEL_CONFLICT' },
);

/**
 * The reviewed checkpoints with what is on disk. `resumable` means an interrupted download left files to continue
 * from. `conflict` means the operator has another folder under that name, which PortOS leaves alone.
 */
export async function listOmlxModels() {
  return Promise.all(OMLX_MODELS.map(async (model) => {
    const { id, label, repo, downloadBytes, contextWindow, license } = model;
    const placed = await placedModel(model);
    const installed = placed === 'ready';
    return {
      id, label, repo, downloadBytes, contextWindow, license, installed, conflict: placed === 'conflict', warning: localModelSafety(repo).warning,
      downloading: downloads.isInFlight(downloadDir(id)),
      resumable: !installed && placed !== 'conflict' && await isDirectory(downloadDir(id)),
    };
  }));
}

/** Every servable model id: the reviewed checkpoints plus any directory the operator added. */
export async function installedOmlxModelIds() {
  const entries = await readdir(join(omlxData(), 'models'), { withFileTypes: true }).catch((err) => {
    if (err.code === 'ENOENT') return [];
    throw err;
  });
  const present = await Promise.all(entries.map(async ({ name }) => (
    !name.startsWith('.') && await fileSize(join(modelDir(name), 'config.json')) > 0
      && !(omlxModelById(name) && await placedModel(omlxModelById(name)) === 'incomplete') ? name : null)));
  return present.filter(Boolean).sort();
}

/** Record what each installed reviewed checkpoint needs in oMLX's own settings. Runs before every start. */
export async function writeOmlxModelSettings() {
  const installed = (await listOmlxModels()).filter((model) => model.installed)
    .map(({ id }) => ({ id, adapterPath: join(modelDir(id), omlxModelById(id).adapterDir) }));
  if (!installed.length) return;
  const file = join(omlxData(), 'model_settings.json');
  const saved = await readJSONFile(file, {}, { allowArray: false, strict: true });
  await atomicWrite(file, withOmlxModelSettings(saved, installed));
}

const whileStopped = async (work) => (await import('./omlxServerManager.js')).withStoppedOmlx(work);

async function planDownload(model, { token, signal } = {}) {
  const { repo, revision } = model;
  const metadata = await withCheckpointMetadata({
    repo, signal, timeoutMs: METADATA_TIMEOUT_MS, code: 'OMLX_METADATA_TIMEOUT',
  }, (bounded) => fetchHuggingfaceModel(repo, { token, revision, signal: bounded, blobs: true }));
  const byName = new Map((metadata?.siblings ?? []).map((row) => [row?.rfilename, row]));
  const names = selectOmlxRepoFiles(model, metadata?.siblings);
  const missing = requiredFiles(model).find((name) => !names.includes(name));
  if (missing || !names.some(isMainWeights)) {
    throw new ServerError(`Hugging Face repo ${repo} no longer lists ${missing ?? 'the model weights'} at the reviewed revision.`, {
      status: 502, code: 'OMLX_INCOMPLETE_REPO',
    });
  }
  const plan = { files: [], totalBytes: 0, finishedBytes: 0, partialBytes: 0 };
  for (const name of names) {
    const meta = siblingDownloadMeta(byName.get(name));
    const destPath = join(downloadDir(model.id), name);
    const finished = meta.bytes > 0 && await fileSize(destPath) === meta.bytes;
    plan.totalBytes += meta.bytes;
    if (finished) plan.finishedBytes += meta.bytes;
    else plan.partialBytes += Math.min(await fileSize(partialPathFor(destPath)), meta.bytes);
    plan.files.push({ name, destPath, finished, url: buildHfResolveUrl(repo, revision, name), ...meta });
  }
  return plan;
}

const remainingBytes = (plan) => Math.max(0, plan.totalBytes - plan.finishedBytes - plan.partialBytes);

/** Size, destination and free-disk numbers for the confirm step. Starts nothing. */
export async function previewOmlxDownload({ model: id }) {
  const model = requireModel(id);
  const destPath = modelDir(model.id);
  const placed = await placedModel(model);
  if (placed === 'conflict') throw conflictError(model);
  const plan = await planDownload(model, { token: await getHfToken() });
  const alreadyDownloaded = placed === 'ready';
  const assessment = await assessDownloadPreflight({ destPath, expectedBytes: alreadyDownloaded ? 0 : remainingBytes(plan) });
  return {
    kind: 'omlx', ...assessment, expectedBytes: plan.totalBytes, destPath,
    repo: model.repo, provider: 'Hugging Face', model: model.id, files: plan.files.length, alreadyDownloaded,
  };
}

/** Fetch one reviewed checkpoint. A transfer failure is a returned value, because its progress was already streamed. */
export async function downloadOmlxModel({ model: id, onProgress = () => {} }) {
  const model = requireModel(id);
  const staging = downloadDir(model.id);
  const placed = await placedModel(model);
  if (placed === 'conflict') throw conflictError(model);
  if (placed === 'ready') return { success: true, model: model.id, alreadyDownloaded: true };
  // Replacing an incomplete copy needs oMLX stopped, so say so before the transfer rather than after it.
  if (placed === 'incomplete') await whileStopped(() => {});
  return downloads.download(staging, {
    fields: { model: model.id }, onProgress,
    onFailure: (error, cancelled, emit) => reportFailure(model, error, cancelled, emit),
    busyMessage: `${model.label} is already downloading.`,
    otherBusyMessage: 'Another oMLX model is already downloading. PortOS fetches one at a time.',
    meta: { model: model.id },
  }, async ({ slot, emit, stream }) => {
    const token = await getHfToken();
    emit('start', { message: `Checking ${model.repo} on Hugging Face…` });
    slot.throwIfAborted();
    const plan = await planDownload(model, { token, signal: slot.signal });
    const { totalBytes } = plan;
    assertDownloadFits(await assessDownloadPreflight({ destPath: staging, expectedBytes: remainingBytes(plan) }));
    slot.throwIfAborted();
    await mkdir(join(staging, model.adapterDir), { recursive: true, mode: 0o700 });
    console.log(`⬇️ oMLX model download started: ${model.repo}`);

    let completedBytes = plan.finishedBytes + plan.partialBytes;
    emit('progress', { received: completedBytes, total: totalBytes, message: `Downloading ${model.label}` });
    for (const file of plan.files) {
      slot.throwIfAborted();
      if (file.finished) continue;
      await rm(file.destPath, { force: true });
      const resumedFrom = await fileSize(partialPathFor(file.destPath));
      const { bytes } = await stream({
        url: file.url, headers: buildHfAuthHeaders(token), destPath: file.destPath, expectedSha256: file.sha256,
        file: file.name, completedBytes, resumedFrom, totalBytes,
      });
      if (file.bytes > 0 && bytes !== file.bytes) throw new Error(`Incomplete file: ${file.name} (${bytes}/${file.bytes} bytes)`);
      completedBytes += Math.max(0, bytes - resumedFrom);
    }

    slot.throwIfAborted();
    emit('progress', { received: totalBytes, total: totalBytes, message: `Preparing ${model.label}` });
    if (model.zeroCenteredMtpNorms) await prepareOmlxMtpHead(staging);
    slot.throwIfAborted();
    await mkdir(dirname(modelDir(model.id)), { recursive: true, mode: 0o700 });
    await atomicWrite(join(staging, MARKER), {
      repo: model.repo, revision: model.revision, files: plan.files.map(({ name }) => name),
    });
    await publish(model, staging);
    console.log(`✅ oMLX model ready: ${model.id}`);
    emit('complete', { received: totalBytes, total: totalBytes, message: `${model.label} downloaded` });
    return { success: true, model: model.id, sizeBytes: totalBytes };
  });
}

/** Move a finished download to where oMLX looks. Only PortOS's own incomplete copy is ever replaced, and not while it is served. */
async function publish(model, staging) {
  const place = () => rename(staging, modelDir(model.id));
  const placed = await placedModel(model);
  if (!placed) return place();
  if (placed === 'conflict') throw conflictError(model);
  return whileStopped(async () => {
    await rm(modelDir(model.id), { recursive: true, force: true });
    await place();
  });
}

function reportFailure(model, error, cancelled, emit) {
  if (cancelled) console.log(`⏹️ oMLX model download cancelled: ${model.id}`);
  else console.error(`❌ oMLX model download failed for ${model.id}: ${error.message}`);
  const message = error.path
    ? 'Could not write the oMLX model. Check free space and folder permissions, then retry.'
    : error.message;
  emit(cancelled ? 'canceled' : 'error', { message });
  return {
    success: false, model: model.id, cancelled, error: message,
    code: error.code || null, status: cancelled ? null : (error.status || 502),
  };
}

/** Partial files are kept, so downloading again continues. Returns false when that model is not downloading. */
export const cancelOmlxModelDownload = ({ model }) => downloads.cancel(downloadDir(requireModel(model).id));

/** Delete one reviewed checkpoint and anything an interrupted download left. oMLX must be stopped: it maps the files. */
export async function removeOmlxModel({ model: id }) {
  const model = requireModel(id);
  const busy = () => new ServerError('Wait for the oMLX model download to finish or cancel it first.', {
    status: 409, code: 'OMLX_DOWNLOAD_IN_PROGRESS',
  });
  return downloads.remove(downloadDir(model.id), busy, () => whileStopped(async () => {
    const placed = await placedModel(model);
    if (placed === 'conflict') throw conflictError(model);
    await rm(downloadDir(model.id), { recursive: true, force: true });
    // Moved out first, so an interrupted delete never leaves half a model where oMLX looks.
    if (placed) await rename(modelDir(model.id), downloadDir(model.id));
    await rm(downloadDir(model.id), { recursive: true, force: true });
    return { success: true, model: model.id };
  }));
}

/** Clears in-flight download bookkeeping (used by test suites). */
export const _resetOmlxDownloadsForTests = () => downloads.reset();
