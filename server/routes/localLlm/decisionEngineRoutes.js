import { Router } from '../../lib/http/index.js'
import { asyncHandler, ServerError } from '../../lib/errorHandler.js'
import { validateRequest } from '../../lib/validateRequest.js'
import { DECISION_ENGINE_PINS, decisionEnginePinRequestSchema, resolveDecisionEnginePin } from '../../lib/decisionEngineSettings.js'
import { readSettingsStrict, updateSettingsWith } from '../../services/settings.js'

const router = Router()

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
