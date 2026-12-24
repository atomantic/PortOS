/**
 * Which music engine and model make a track: the ones the user picked, or else an installed local engine that can make its length.
 *
 * The commission form and the run both ask here, so the form names the limit the run will have.
 * Works on what `listMusicEngineCapabilities` returns. Browser-safe.
 */
import { musicEngineReadinessReason } from '../generationModes.js';

const readinessReason = (engine, model) => musicEngineReadinessReason(
  engine,
  !!model && (!engine.fixedModelInstall || engine.modelReadyById?.[model.id] === true),
);

function runnableModel(engine) {
  const runnable = engine.models.filter((model) => !readinessReason(engine, model));
  return runnable.find(({ id }) => id === engine.defaultModelId) ?? runnable[0];
}

// A hosted engine sends the prompt off this machine and spends the user's plan there, so it runs only when the user picked it.
function automaticChoice(engines, seconds) {
  const ready = engines.filter(({ hosted }) => !hosted)
    .map((engine) => ({ engine, model: runnableModel(engine), reason: null }))
    .filter(({ model }) => model);
  const fits = ({ engine }) => seconds === undefined || engine.maxDurationSec >= seconds;
  return ready.find(fits)
    ?? ready.toSorted((a, b) => b.engine.maxDurationSec - a.engine.maxDurationSec)[0]
    ?? { engine: null, model: null, reason: 'no-ready-engine' };
}

/**
 * `{ engine, model, reason }`: `reason` says why it cannot run, and is null when it can.
 * Without a picked engine it is the first ready one that can make `seconds`, or the one that makes the longest track.
 */
export function chooseMusicEngine({ engines, defaultEngine }, { engineId, modelId, seconds } = {}) {
  // A model that was saved without an engine is one of the default engine's, which is what the form listed.
  const pickedId = engineId || (modelId && defaultEngine);
  if (!pickedId) return automaticChoice(engines, seconds);
  const engine = engines.find(({ id }) => id === pickedId) ?? null;
  if (!engine) return { engine, model: null, reason: 'unknown-engine' };
  const model = engine.models.find(({ id }) => id === (modelId || engine.defaultModelId)) ?? null;
  return { engine, model, reason: readinessReason(engine, model) };
}
