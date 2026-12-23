/**
 * Image Gen — Antigravity (`agy`) CLI provider.
 *
 * Agy is an opt-in cloud CLI backend. Each request runs in a throwaway scratch
 * directory and directs the built-in `image-generator` subagent (agy >= 1.2.16)
 * or direct `generate_image` tool (older agy builds) to one PortOS-owned staging
 * path. Only signature-verified image bytes are moved into the gallery.
 *
 * `generate_image` (and the `image-generator` subagent wrapping it) takes input
 * images through `ImagePaths` — up to 3, usable to "edit, combine, or use as
 * references" — so an init image and the reference slots both reach it. Unlike
 * codex/grok, `Prompt` is a REQUIRED tool parameter, so an image-only agy render
 * is rejected up front.
 */

import { spawn } from '../../lib/childProcess.js';
import { mkdir } from 'fs/promises';
import { randomUUID } from 'crypto';
import { basename, join } from 'path';
import { tmpdir } from 'os';
import {
  ANTIGRAVITY_CLI_ID,
  ensureAntigravityPrintArgs,
  isAntigravityModelId,
  parseAntigravityModelList,
  prepareAntigravityPrompt,
} from '../../lib/antigravity.js';
import {
  antigravityCatalogListsModel,
  isConfiguredDefaultModel,
  pickAntigravityRelayModel,
  splitAntigravityModel,
} from '../../lib/provider/providerModels.js';
import { killProcessTree, prepareCliSpawn } from '../../lib/bufferedSpawn.js';
import { safeChildProcessOptions } from '../../lib/processEnv.js';
import { ensureDir, PATHS } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { buildNoImageReason } from './noImageReason.js';
import { noFabricationClause } from './fabricationGuard.js';
import {
  AGY_IMAGEGEN_IMAGE_MODEL, IMAGE_GEN_MODE, IMAGE_TOOL_NAMES, describeFidelity,
  nearestAgyAspectRatio, visualReferenceRole,
} from './modes.js';
import { cliPromptImageNames, resolveInputImages, stageCliPromptImages } from './inputImages.js';
import { CLI_IMAGE_INPUT_PROVENANCE } from '../../lib/image/imageInputProvenance.js';
import { assertSnapshotForAdapter } from './reviewedReference.js';
import { cloudPromptRequired } from './cloudProviderConfig.js';
import { agentInstructionsAddition, carriedPromptAdditions, sentPromptRecord } from '../../lib/modelInput.js';
import { checkCliVersionConnection, createCliImageJobRunner, harvestStagedImage } from './cliJobRunner.js';

const AGY_TIMEOUT_MS = (() => {
  const n = Number(process.env.AGY_IMAGEGEN_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 20 * 60 * 1000;
})();
const OUTPUT_NAME = 'output.png';
const DEFAULT_BIN = 'agy';
const DEFAULT_HARVEST_TIMEOUT_MS = 5000;
const LIST_MODELS_TIMEOUT_MS = 15_000;
const LIST_MODELS_MAX_BUFFER_BYTES = 1024 * 1024;
let harvestTimeoutMs = DEFAULT_HARVEST_TIMEOUT_MS;

const runner = createCliImageJobRunner({
  mode: IMAGE_GEN_MODE.AGY, provider: 'Agy', logName: 'agy', defaultBin: DEFAULT_BIN, timeoutMs: AGY_TIMEOUT_MS,
});

export const { getActiveJob, getActiveJobs, attachSseClient, cancel, cancelAll } = runner;

// A version probe establishes CLI availability without spending image quota.
export async function checkConnection({ agyPath } = {}) {
  return checkCliVersionConnection({
    bin: agyPath || DEFAULT_BIN, mode: IMAGE_GEN_MODE.AGY, label: 'Agy', modelPrefix: 'agy',
  });
}

const appendBounded = (buf, chunk) => {
  if (buf.length >= LIST_MODELS_MAX_BUFFER_BYTES) return buf;
  const remaining = LIST_MODELS_MAX_BUFFER_BYTES - buf.length;
  const text = chunk.toString();
  return text.length <= remaining ? buf + text : buf + text.slice(0, remaining);
};

/**
 * The live `agy models` list plus the Antigravity preset's default model, which a render with no
 * agent model of its own drives with (`presetDefault` is null when agy picks its own default).
 */
export async function listModelsWithPresetDefault({ agyPath } = {}) {
  const [listed, preset] = await Promise.all([listModels({ agyPath }), readAntigravityPreset()]);
  return { ...listed, presetDefault: agyPresetDefaultModel(preset) };
}

// `agy models` waits for stdin EOF before printing its catalog, so this probe
// intentionally owns the child instead of using bufferedSpawn.
export function listModels({ agyPath } = {}) {
  const bin = agyPath || DEFAULT_BIN;
  const { command, args } = prepareCliSpawn(bin, ['models']);
  return new Promise((resolve) => {
    const proc = spawn(command, args, safeChildProcessOptions({ shell: false, stdio: ['pipe', 'pipe', 'pipe'] }));
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      killProcessTree(proc);
      finish({ models: [], error: 'agy models timed out' });
    }, LIST_MODELS_TIMEOUT_MS);
    timer.unref?.();
    proc.stdin.on('error', () => {});
    proc.stdin.end();
    proc.stdout.on('data', (chunk) => { stdout = appendBounded(stdout, chunk); });
    proc.stderr.on('data', (chunk) => { stderr = appendBounded(stderr, chunk); });
    proc.on('error', (err) => finish({ models: [], error: `Failed to run ${bin}: ${err.message}` }));
    proc.on('close', (code) => {
      if (code !== 0) {
        finish({ models: [], error: stderr.trim() || `agy models exited ${code}` });
        return;
      }
      // Shared with the provider-catalog refresh so the two never disagree
      // about what a `models` row looks like — see parseAntigravityModelList.
      const models = parseAntigravityModelList(stdout);
      finish(models.length ? { models, error: null } : { models: [], error: 'agy models returned no model ids' });
    });
  });
}

const AGY_TOOL = IMAGE_TOOL_NAMES[IMAGE_GEN_MODE.AGY];
// Since agy 1.2.16, image generation moved from a top-level `generate_image`
// tool to the built-in `image-generator` subagent invoked via `invoke_subagent`.
// Older installs still expose `generate_image` directly, so the prompt accepts
// either while keeping `noFabricationClause` strict against code-drawn stand-ins.
const AGY_SUBAGENT = 'image-generator';

const AGY_NO_IMAGE_HINT =
  'Agy returned no image — the selected model may not expose image-generator or generate_image, or the model declined. Check Media Gen Settings → Agy CLI.';

export const noImageReason = (stdoutTail = '') => buildNoImageReason(stdoutTail, {
  hint: AGY_NO_IMAGE_HINT,
  describe: (said) => `Agy did not produce an image at the directed path. Agy said: "${said}"`,
});

/**
 * Directs agy's `image-generator` subagent (or legacy `generate_image` tool) at
 * whatever input images the render carries.
 *
 * `ImagePaths` is a real tool parameter — "Optional absolute paths to the images
 * to use in generation. You can pass in images here if you would like to edit,
 * combine, or use as references… you cannot pass in more than 3 images" (schema
 * probed 2026-08-09). The 3-image ceiling is enforced upstream by
 * resolveInputImages, which also fixes the order and splits out the init image
 * — so this takes that resolver's `{ paths, initPath, referencePaths }` shape
 * directly rather than re-deriving "init leads" a second time.
 *
 * Naming the paths on their own line keeps them out of the tool's `Prompt`, for
 * the same reason the AspectRatio directive is separated: anything that lands
 * inside `Prompt` becomes part of what gets drawn.
 */
const agyImagePathsDirective = ({ paths, initPath, referencePaths, initImageStrength }) => {
  if (!paths.length) return '';
  const refCount = referencePaths.length;
  const role = initPath
    ? `The first is the source image to edit — ${describeFidelity(initImageStrength)}.${refCount ? ` The rest are ${visualReferenceRole(refCount)}.` : ''}`
    : `Use ${refCount === 1 ? 'it' : 'them'} as ${visualReferenceRole(refCount)}.`;
  return `\nUse these files from the working directory as input images (ImagePaths), in this order: ${paths.join(', ')}\nResolve those files locally against the working directory and pass their absolute paths to ${AGY_SUBAGENT} (or to ${AGY_TOOL}'s ImagePaths parameter).\n${role}`;
};

export function buildAgyPrompt({
  prompt, negativePrompt, width, height,
  inputImages = { paths: [], initPath: null, referencePaths: [] }, initImageStrength,
}) {
  const avoid = negativePrompt?.trim() ? `\nAvoid: ${negativePrompt.trim()}` : '';
  // `AspectRatio` is a real generate_image parameter and it defaults to '1:1'.
  // Naming the pixel dimensions alone is not enough — the agent has to be told
  // which ratio to pass, or every render comes back square regardless of the
  // requested size. Directed on its own line so it reads as an instruction to
  // the agent rather than as image content: anything that lands inside the
  // tool's `Prompt` becomes part of what gets drawn.
  //
  // The exact pixel dimensions are deliberately NOT stated. AspectRatio is the
  // only size knob generate_image exposes (#3231), so a "target dimensions"
  // line is an instruction the tool cannot satisfy — which invites the agent to
  // reach for code that can. It also leaks into the artwork: the render that
  // exposed this failure mode captioned itself "DIMENSIONS: 832 x 1216 (2:3)".
  const ratio = nearestAgyAspectRatio(width, height);
  const aspect = ratio ? `\nPass AspectRatio "${ratio}" to ${AGY_SUBAGENT} (or ${AGY_TOOL}).` : '';
  const images = agyImagePathsDirective({ ...cliPromptImageNames(inputImages), initImageStrength });
  // `image-generator` saves into the conversation's artifacts directory (often
  // as JPEG) and replies with the saved path, so the parent agent must copy the
  // returned file as-is to `OUTPUT_NAME`; cliJobRunner sniffs magic bytes and
  // converts non-PNG files to PNG via sharp.
  return `Use your built-in ${AGY_SUBAGENT} subagent (via invoke_subagent with TypeName "${AGY_SUBAGENT}") — or your built-in ${AGY_TOOL} tool if available directly — to generate exactly one image.
Image prompt: ${prompt.trim()}${avoid}${aspect}${images}
Save the generated image at exactly this path in the working directory: ${OUTPUT_NAME} (when using ${AGY_SUBAGENT}, wait for it to reply with the saved image path and copy that file as-is to ${OUTPUT_NAME} without converting or re-encoding it).
${noFabricationClause(AGY_TOOL, { subagent: AGY_SUBAGENT })}
Do not create any other files, do not modify any code or workspace content, and do not run unrelated tools. When ${OUTPUT_NAME} is written, you are done.`;
}

// The Antigravity provider preset (Settings → Providers), read through the provider service's
// cache. The deferred import keeps `services/provider/providers.js` and the toolkit behind it out
// of every image-gen suite closure (server suite import budget, `lib/importScoping.test.js`);
// `.catch` covers an uninitialized toolkit.
const readAntigravityPreset = () => import('../provider/providers.js')
  .then(({ getProviderById }) => getProviderById(ANTIGRAVITY_CLI_ID))
  .catch(() => null);

/**
 * The agent model Agy runs a render on when neither the render nor Media Gen Settings names one:
 * the Antigravity provider preset's default model. Null when the preset leaves the choice to agy
 * (the configured-default sentinel) or names nothing, so the CLI's own default applies.
 * @param {{defaultModel?: unknown}|null|undefined} preset
 * @returns {string|null}
 */
export function agyPresetDefaultModel(preset) {
  const id = typeof preset?.defaultModel === 'string' ? preset.defaultModel.trim() : '';
  return id && !isConfiguredDefaultModel(id) ? id : null;
}

/**
 * The agy session model + catalog this render should drive.
 *
 *  - No model chosen for the render or in Settings (`shippedDefault`): drive with the
 *    Antigravity preset's default model, so image renders follow the provider the user already
 *    configured instead of a PortOS pin that the vendor can retire. Without a readable preset,
 *    the shipped `AGY_IMAGEGEN_DEFAULT_MODEL` stays, and is re-pointed to the cheapest listed
 *    tier when the catalog no longer lists it.
 *  - agy validates the (model, effort) PAIR and rejects a tier the base does not offer, so
 *    `ensureAntigravityPrintArgs` gets the catalog to clamp the ladder to the tiers the base has.
 *  - A model the user chose is never substituted: agy's own "unknown model" error, explained by
 *    `describeAgyFailure`, is more honest than a silently different render.
 */
async function resolveAgyDriverModel(model, shippedDefault) {
  const preset = await readAntigravityPreset();
  const models = Array.isArray(preset?.models) ? preset.models : null;
  // A preset that names a default (a model, or the sentinel that leaves it to agy) decides.
  if (shippedDefault && typeof preset?.defaultModel === 'string' && preset.defaultModel.trim()) {
    return { model: agyPresetDefaultModel(preset), models };
  }
  if (!model) return { model: null, models };
  if (shippedDefault && splitAntigravityModel(model).effort && !antigravityCatalogListsModel(model, models)) {
    const replacement = pickAntigravityRelayModel(models);
    if (replacement) {
      console.log(`🔀 agy default model ${model} is no longer listed — driving with ${replacement}`);
      return { model: replacement, models };
    }
  }
  return { model, models };
}

// agy refuses a model id it no longer offers, or an --effort the model does not take, before
// generating anything. Name the fix instead of quoting the CLI's model dump.
const AGY_MODEL_REFUSED = /invalid model selection|is not recognized as a known model|--effort is not supported for model|conflicts with --effort/i;

/**
 * A short, actionable error for an agy exit that refused the model, or null to keep the default.
 * @param {string} [stdoutTail]
 * @param {string} [stderrTail]
 * @param {string|null} [model] - the agent model this render drove
 * @returns {string|null}
 */
export function describeAgyFailure(stdoutTail = '', stderrTail = '', model = null) {
  if (!AGY_MODEL_REFUSED.test(`${stderrTail}\n${stdoutTail}`)) return null;
  const which = model ? `the agent model ${model}` : 'its default agent model';
  return `Agy refused ${which}, so no image was made. Agy no longer offers it, or it does not take that effort level. Pick a model from the list in Media Gen Settings → Agy (or clear the field to use the Antigravity preset's default), then retry.`;
}

/**
 * The exact message agy receives and the record of what PortOS added to the
 * user's prompt (#11317). Shared by the render and the compose preview.
 */
export function agySentPrompt({ prompt = '', negativePrompt, width, height, inputImages, initImageStrength, promptAdditions = [] }) {
  const buildWith = (text) => buildAgyPrompt({
    prompt: text, negativePrompt, width, height, inputImages, initImageStrength,
  });
  const fullPrompt = buildWith(prompt);
  return {
    fullPrompt,
    record: sentPromptRecord({ sentPrompt: fullPrompt, carried: carriedPromptAdditions({ promptAdditions }),
      added: [agentInstructionsAddition('Antigravity image tool instructions', buildWith)] }),
  };
}

export const generateImage = (params) => runner.preparations.run(params, generateImagePrepared);

async function generateImagePrepared({
  promptAdditions = [],
  agyPath,
  model,
  modelIsShippedDefault = false,
  prompt = '',
  width,
  height,
  negativePrompt,
  initImagePath,
  initImageStrength,
  referenceImagePaths = [],
  visualConditioning = null,
  jobId: providedJobId = null, reviewedReferenceSnapshot = null,
  cleanC2PA = false,
  denoise = false,
}) {
  // The ingestion instant `renderTimingFields` measures from — the queue calls
  // generateImage the moment it picks this job up. See lib/renderTiming.js.
  const renderStartedAtMs = Date.now();
  // Re-anchors every path to the approved image roots and caps at agy's
  // 3-image ImagePaths ceiling — see inputImages.js.
  const inputImages = resolveInputImages({
    mode: IMAGE_GEN_MODE.AGY, initImagePath, referenceImagePaths,
  });
  // Unlike codex/grok, agy always needs a prompt even with input images:
  // `Prompt` is in generate_image's `required` list, which the provider spec
  // records as `promptRequiredWithInputImage`.
  if (cloudPromptRequired(IMAGE_GEN_MODE.AGY, inputImages.paths.length > 0) && !prompt.trim()) {
    throw new ServerError('Prompt is required', { status: 400, code: 'VALIDATION_ERROR' });
  }
  if (model && !isAntigravityModelId(model)) {
    throw new ServerError('Invalid Agy model id', { status: 400, code: 'VALIDATION_ERROR' });
  }

  await ensureDir(PATHS.images);
  const jobId = providedJobId || randomUUID();
  const filename = `${jobId}.png`;
  const scratchDir = join(tmpdir(), `portos-agy-${jobId}`);
  const stagingPath = join(scratchDir, OUTPUT_NAME);

  // `driverModel` is what agy actually runs on — a retired shipped default is
  // re-pointed here, so every record below reports the model that rendered
  // rather than the one the caller asked for. See resolveAgyDriverModel.
  const { model: driverModel, models } = await resolveAgyDriverModel(model, modelIsShippedDefault);
  const baseArgs = ensureAntigravityPrintArgs([], { model: driverModel, models });
  // Before registration, clean up here if reference validation or staging fails.
  await mkdir(scratchDir, { recursive: true, mode: 0o700 });
  try {
    const reviewedReferenceBytes = await assertSnapshotForAdapter(reviewedReferenceSnapshot, jobId, inputImages.initPath, inputImages.referencePaths);
    await stageCliPromptImages({ paths: inputImages.paths, scratchDir, reviewedReferenceBytes });
  } catch (error) {
    await runner.removeScratchDirectory(scratchDir);
    throw error;
  }
  const { fullPrompt, record: sentRecord } = agySentPrompt({
    prompt, negativePrompt, width, height, inputImages, initImageStrength, promptAdditions,
  });
  const { args } = prepareAntigravityPrompt(baseArgs, fullPrompt);
  const meta = {
    id: jobId,
    prompt: prompt.trim(),
    negativePrompt: negativePrompt || '',
    width: width ? Number(width) : null,
    height: height ? Number(height) : null,
    filename,
    mode: IMAGE_GEN_MODE.AGY,
    model: driverModel,
    // The agent/session model above drives the CLI; the image itself always
    // renders on Antigravity's fixed server-side backend — record it so
    // provenance names the model that actually produced the pixels (#3231).
    imageModel: AGY_IMAGEGEN_IMAGE_MODEL,
    inputProvenance: CLI_IMAGE_INPUT_PROVENANCE[IMAGE_GEN_MODE.AGY],
    initImageFilename: inputImages.initPath ? basename(inputImages.initPath) : null,
    referenceImageFilenames: inputImages.referencePaths.map(path => basename(path)),
    ...(visualConditioning ? { visualConditioning } : {}),
    ...sentRecord,
    createdAt: new Date().toISOString(),
  };
  const job = await runner.registerJob({ meta, renderStartedAtMs, scratchDir });
  runner.run(job, {
    bin: agyPath || undefined, args, scratchDir, meta, cleanC2PA, denoise,
    prepareAttempt: () => ({
      describeFailure: (stdoutTail, stderrTail) => describeAgyFailure(stdoutTail, stderrTail, driverModel),
      discover: ({ stdoutTail }) => runner.discoverStagedImage({
        stagingPath, harvestTimeoutMs, scratchDir, toolName: AGY_TOOL, noImageReason, stdoutTail,
      }),
    }),
    async recordUsage(renderMeta) {
      const { recordAgyImageUsage } = await import('../agyMediaUsage.js');
      await recordAgyImageUsage({
        jobId,
        createdAt: renderMeta.createdAt,
        inputImages: (inputImages.initPath ? 1 : 0) + inputImages.referencePaths.length,
        model: renderMeta.imageModel || AGY_IMAGEGEN_IMAGE_MODEL,
      });
    },
  });

  return {
    jobId,
    filename,
    path: `/data/images/${filename}`,
    generationId: jobId,
    mode: IMAGE_GEN_MODE.AGY,
    model: driverModel,
    status: 'running',
  };
}

export const _internals = {
  harvestStagedImage,
  buildAgyPrompt,
  setHarvestTimeoutForTests: (timeoutMs = DEFAULT_HARVEST_TIMEOUT_MS) => {
    harvestTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : DEFAULT_HARVEST_TIMEOUT_MS;
  },
};
