import { cpus } from 'node:os'
import { Router } from '../../lib/http/index.js'
import { asyncHandler, ServerError } from '../../lib/errorHandler.js'
import { validateRequest } from '../../lib/validateRequest.js'
import { emptyQuerySchema } from '../../lib/queryValidation.js'
import {
  DECISION_CLASSIFIER_ENGINES,
  DECISION_CLASSIFIERS_FEATURE_ID,
  recommendDecisionClassifiers,
  reduceJevStatus,
  reduceLayaStatus,
} from '../../lib/decisionClassifiers.js'
import { DECISION_ENGINE_PINS, decisionEnginePinRequestSchema, resolveDecisionEnginePin } from '../../lib/decisionEngineSettings.js'
import { describeMachineSpecs } from '../../lib/recommendedLocalModel.js'
import { detectSystemCapabilities } from '../../lib/systemCapabilities.js'
import { readSettingsStrict, updateSettingsWith } from '../../services/settings.js'

const router = Router()

// One engine's status read failing must not hide the other engine or the recommendation.
const STATUS_UNREADABLE = Object.freeze({
  supported: null, ready: false, setupState: 'unknown',
  issue: Object.freeze({ code: 'status-unavailable', message: 'Status could not be read.', action: null }),
})

// Deferred: each service reaches its own runtime graph, and this router sits in the closure of every local-LLM route suite.
// `reuseProbe`: this overview refetches on every engine status event, including each Laya-MLX score, and must not import
// torch against a broken Jev runtime each time. The Jev page's own status read stays live.
const STATUS_READS = Object.freeze({
  jev: async () => reduceJevStatus(await (await import('../../services/jev.js')).getJevStatus({ reuseProbe: true })),
  'laya-mlx': async () => reduceLayaStatus(await (await import('../../services/layaMlx.js')).getLayaStatus()),
})

const readStatus = (engineId) => STATUS_READS[engineId]().catch((error) => {
  console.error(`❌ Decision classifier ${engineId} status read failed: ${error?.message || error}`)
  return STATUS_UNREADABLE
})

// Read-only overview for Models › Decision Classifiers: the feature state, the engine this machine should install and
// each engine's existing status read. It never installs, loads or scores.
router.get('/decision-classifiers', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query)
  const { isInstanceFeatureEnabled } = await import('../../services/instanceFeatures.js')
  const [capabilities, enabled, statuses] = await Promise.all([
    detectSystemCapabilities(),
    isInstanceFeatureEnabled(DECISION_CLASSIFIERS_FEATURE_ID),
    Promise.all(DECISION_CLASSIFIER_ENGINES.map((engine) => readStatus(engine.id))),
  ])
  res.json({
    feature: { id: DECISION_CLASSIFIERS_FEATURE_ID, enabled },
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
