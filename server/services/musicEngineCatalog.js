/** Resolve which music engine and model make a track on this install, before any work starts. */
import { chooseMusicEngine } from '../lib/music/musicEngineChoice.js';
import { listMusicEngineCapabilities } from './musicEngineCapabilities.js';

/** Without `engineId` and `modelId`, an installed local engine that can make `seconds` is chosen. */
export async function resolveMusicEngineSelection({ engineId, modelId, seconds } = {}) {
  const { engine, model, reason } = chooseMusicEngine(await listMusicEngineCapabilities(), { engineId, modelId, seconds });
  if (reason) {
    return {
      status: 'unavailable',
      reason: reason === 'model-unavailable' ? 'music-model-unavailable' : 'music-engine-unavailable',
    };
  }
  return {
    status: 'ready',
    selection: {
      engine: engine.id,
      modelId: model.id,
      // Only a model the user added is named by its repository: an engine refuses a shipped one without its pinned revision.
      ...(model.userAdded ? { repo: model.repo } : {}),
      ...(seconds === undefined ? {} : { durationSec: Math.min(seconds, engine.maxDurationSec) }),
    },
  };
}
