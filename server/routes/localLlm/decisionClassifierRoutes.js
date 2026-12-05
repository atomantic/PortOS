import { cpus } from 'node:os'
import { Router } from '../../lib/http/index.js'
import { asyncHandler, ServerError } from '../../lib/errorHandler.js'
import { validateRequest } from '../../lib/validateRequest.js'
import { emptyQuerySchema } from '../../lib/queryValidation.js'
import { DECISION_CLASSIFIER_ENGINES, DECISION_CLASSIFIERS_FEATURE_ID, recommendDecisionClassifiers } from '../../lib/decisionClassifiers.js'
import { DECISION_ENGINE_PINS, decisionEnginePinRequestSchema, resolveDecisionEnginePin } from '../../lib/decisionEngineSettings.js'
import { describeMachineSpecs } from '../../lib/recommendedLocalModel.js'
import { detectSystemCapabilities } from '../../lib/systemCapabilities.js'
import { readSettingsStrict, updateSettingsWith } from '../../services/settings.js'

const router = Router()

// Each engine's status read now, then the availability built from the states those reads just recorded, so the
// engine rows and the availability on one response cannot disagree. This overview refetches on every engine status
// event, including each Laya-MLX score: the shared read reuses a failed Jev package probe instead of importing torch
// against a broken runtime each time. The Jev page's own status read stays live.
async function readEngines() {
  // Deferred: the engine seam reaches each runtime's graph, and this router sits in the closure of every local-LLM route suite.
  const { getDecisionClassifierAvailability, readDecisionEngineStatus } = await import('../../services/decisionEngines.js')
  const statuses = await Promise.all(DECISION_CLASSIFIER_ENGINES.map((engine) => readDecisionEngineStatus(engine.id)))
  return { statuses, availability: await getDecisionClassifierAvailability() }
}

// Read-only overview for Models › Decision Classifiers: the feature state, the engine this machine should install,
// each engine's existing status read and whether a classifier can answer (`availability`: the feature, each engine's
// state, each profile, and the condition that is missing). It never installs, loads or scores.
router.get('/decision-classifiers', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query)
  const [capabilities, { statuses, availability }] = await Promise.all([detectSystemCapabilities(), readEngines()])
  res.json({
    feature: { id: DECISION_CLASSIFIERS_FEATURE_ID, enabled: availability.enabled },
    availability,
    recommendation: {
      machine: describeMachineSpecs(capabilities, { chipModel: cpus()[0]?.model ?? null }),
      ...recommendDecisionClassifiers(capabilities),
    },
    engines: DECISION_CLASSIFIER_ENGINES.map((engine, index) => ({ ...engine, status: statuses[index] })),
  })
}))

const presentEnginePin = (settings) => ({
  engine: resolveDecisionEnginePin(settings?.decisionClassifiers),
  choices: DECISION_ENGINE_PINS,
})

// Which engine answers closed-set decisions: `auto` follows each decision's
// profile, an engine id makes that engine the only one tried.
router.get('/decision-classifiers/engine', asyncHandler(async (_req, res) => {
  const state = await readSettingsStrict()
  if (state.corrupt) throw new ServerError('Decision classifier settings could not be read.', { status: 503 })
  res.json(presentEnginePin(state.settings))
}))

router.put('/decision-classifiers/engine', asyncHandler(async (req, res) => {
  const { engine } = validateRequest(decisionEnginePinRequestSchema, req.body)
  const updated = await updateSettingsWith(current => ({
    ...current, decisionClassifiers: { ...current.decisionClassifiers, engine },
  }), { actor: 'user' })
  res.json(presentEnginePin(updated))
}))

export default router
