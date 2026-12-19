/** Dispatch metadata and adapters for self-managed local image runtimes. */
import { ServerError } from '../../lib/errorHandler.js';
import { IMAGE_RUNTIME, IMAGE_RUNTIME_READINESS, IMAGE_RUNTIME_REMEDY } from '../../lib/image/imageRuntimeRemedies.js';
import { diagnoseFlux3Runtime, flux3Env, flux3RenderArgs, resolveFlux3Snapshot } from './flux3Runtime.js';
import {
  diagnoseMinimaxH3ImageRuntime, loadMinimaxH3Runtime, minimaxH3ImageEnv, minimaxH3ImageRenderArgs, minimaxH3ImageWeightsCached,
} from './minimaxH3ImageRuntime.js';
import { diagnoseMossRuntime, MOSS_MANIFEST, mossChildEnv, mossRenderArgs } from './mossRuntime.js';

const { READY, UNAVAILABLE } = IMAGE_RUNTIME_READINESS;
const referenceInputs = Object.freeze(['referenceImages']);

const pinnedModelFields = ({ repo, revision }) => ({ modelRepo: repo, modelRevision: revision });

function checkMossModelPin(model) {
  if (model.repo === MOSS_MANIFEST.repo && model.revision === MOSS_MANIFEST.revision) return null;
  return {
    readiness: UNAVAILABLE,
    reason: 'MOSS Swift supports only the pinned SFT model profile. Restore its shipped repo and revision.',
    remedy: { kind: IMAGE_RUNTIME_REMEDY.CHOOSE_MODEL, label: 'Choose the pinned MOSS SFT profile' },
  };
}

async function checkMossWeights() {
  const { verifyMossWeights } = await import('./mossWeights.js');
  if ((await verifyMossWeights()).cached) return { readiness: READY };
  return {
    readiness: UNAVAILABLE,
    reason: 'The pinned MOSS SFT weights are missing or incomplete (27.2 GB download).',
    remedy: { kind: IMAGE_RUNTIME_REMEDY.DOWNLOAD_MOSS_WEIGHTS, label: 'Download / repair MOSS weights (27.2 GB)' },
  };
}

const isolatedRuntimes = new Map([
  [IMAGE_RUNTIME.FLUX3, Object.freeze({
    id: IMAGE_RUNTIME.FLUX3,
    diagnose: () => diagnoseFlux3Runtime(),
    preflight: async (model) => ({ flux3ModelPath: await resolveFlux3Snapshot(model) }),
    env: (tokenEnv) => flux3Env(tokenEnv),
    includeHfChildEnv: true,
    renderArgs: (inputs) => flux3RenderArgs(inputs),
    sidecarFields: (model) => ({
      ...pinnedModelFields(model), quantize: model.quantization?.replace('q', '') || null,
      quantization: model.quantization, guidance: 0,
    }),
    notReadyCode: 'FLUX3_NOT_READY',
    supportsNegativePrompt: false,
    inputRoles: referenceInputs,
  })],
  [IMAGE_RUNTIME.MINIMAX_H3_IMAGE, Object.freeze({
    id: IMAGE_RUNTIME.MINIMAX_H3_IMAGE,
    diagnose: () => diagnoseMinimaxH3ImageRuntime(),
    preflight: async (model) => {
      if (!await minimaxH3ImageWeightsCached(model)) {
        throw new ServerError('MiniMax H3-Image weights are not downloaded. Use Download beside the model in Image Gen, then retry.',
          { status: 400, code: 'MINIMAX_H3_IMAGE_WEIGHTS_NOT_CACHED' });
      }
      return { minimaxRuntime: await loadMinimaxH3Runtime() };
    },
    env: () => minimaxH3ImageEnv(),
    renderArgs: (inputs) => minimaxH3ImageRenderArgs(inputs),
    sidecarFields: (model) => ({ ...pinnedModelFields(model), quantize: null, quantization: 'bf16', guidance: 0 }),
    notReadyCode: 'MINIMAX_H3_IMAGE_NOT_READY',
    supportsNegativePrompt: false,
    inputRoles: referenceInputs,
    federatedModelReady: (model) => minimaxH3ImageWeightsCached(model).catch(() => false),
  })],
  [IMAGE_RUNTIME.MOSS_SWIFT, Object.freeze({
    id: IMAGE_RUNTIME.MOSS_SWIFT,
    diagnose: () => diagnoseMossRuntime(),
    checkModelPin: checkMossModelPin,
    checkWeights: checkMossWeights,
    env: () => mossChildEnv(),
    renderArgs: (inputs) => mossRenderArgs(inputs),
    sidecarFields: () => ({
      ...pinnedModelFields(MOSS_MANIFEST), quantize: null, quantization: 'bf16',
      nativeRuntime: { runtime: IMAGE_RUNTIME.MOSS_SWIFT, sourceRevision: MOSS_MANIFEST.sourceRevision, adapterVersion: MOSS_MANIFEST.adapterVersion },
    }),
    notReadyCode: 'MOSS_NOT_READY',
    supportsNegativePrompt: true,
    inputRoles: Object.freeze([]),
    fableLoomInitRefusal: true,
    federatedModelReady: (_model, status) => status.readiness === READY,
  })],
]);

export const imageRuntimeFor = (model) => isolatedRuntimes.get(model?.runner) ?? null;
