/** Coordinates LM Studio API, process control and model storage. */

import { checkLMStudioAvailable } from './lmStudio/api.js';
import { unloadModel } from './lmStudio/control.js';
import { deleteModel as deleteModelFiles, evictDownloadedQuant as evictQuantFiles } from './lmStudio/diskModels.js';

async function unloadIfAvailable(modelId) {
  if (await checkLMStudioAvailable()) await unloadModel(modelId).catch(() => {});
}

export const deleteModel = (modelId) => deleteModelFiles(modelId, unloadIfAvailable);
export const evictDownloadedQuant = (modelId) => evictQuantFiles(modelId, unloadIfAvailable);

export {
  getModelsDir,
  listStoredModels,
  modelIdsReferToSameRepo,
  resolveLocalModel,
  importModelFromGguf,
} from './lmStudio/diskModels.js';
export {
  checkLMStudioAvailable,
  getLoadedModels,
  getLoadedModelsAt,
  getLastLoadedModelsError,
  getAvailableModels,
  getStatus,
  getBaseUrl,
  resetCache,
  getLastListError,
  DEFAULT_CONFIG,
} from './lmStudio/api.js';
export {
  controlServer as controlLmStudioServer,
  downloadModel,
  loadModelWithArgs,
  unloadModel,
  getEmbeddings,
  resolveLmsBinary,
  isAppInstalled,
} from './lmStudio/control.js';
