import { cpus } from 'node:os'
import { Router } from '../../lib/http/index.js'
import { asyncHandler, ServerError } from '../../lib/errorHandler.js'
import { validateRequest } from '../../lib/validateRequest.js'
import { emptyQuerySchema } from '../../lib/queryValidation.js'
import {
  adHocDecisionFailureMessage, adHocDecisionFailureStatus, adHocDecisionRequestSchema, isHandledAdHocDecisionRefusal,
} from '../../lib/adHocDecision.js'
import { DECISION_CLASSIFIER_ENGINES, DECISION_CLASSIFIERS_FEATURE_ID, recommendDecisionClassifiers } from '../../lib/decisionClassifiers.js'
import { DECISION_ENGINE_EMBEDDING_HEAD, DECISION_ENGINE_PINS, decisionEnginePinRequestSchema, resolveCollectExamples, resolveDecisionEnginePin } from '../../lib/decisionEngineSettings.js'
import { decisionExamplesCollectRequestSchema, decisionExamplesDeleteRequestSchema } from '../../lib/decisionExamples.js'
import { embeddingHeadActionRequestSchema, embeddingHeadTrainRequestSchema } from '../../lib/embeddingHead.js'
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
  const embeddingHead = statuses[DECISION_CLASSIFIER_ENGINES.findIndex((engine) => engine.id === DECISION_ENGINE_EMBEDDING_HEAD)]
  res.json({
    feature: { id: DECISION_CLASSIFIERS_FEATURE_ID, enabled: availability.enabled },
    availability,
    recommendation: {
      machine: describeMachineSpecs(capabilities, { chipModel: cpus()[0]?.model ?? null }),
      ...recommendDecisionClassifiers(capabilities, { embeddingHead }),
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

// ── Embedding heads ───────────────────────────────────────────────────────
// A head is a derived record of this install's own premises. These routes report counts, metrics and the held-out
// table; none returns a corpus row, a premise, a weight or a path. Deferred: the store and the trainer stay out of
// every local-LLM suite's static closure.
const embeddingHeadStore = () => import('../../services/embeddingHeads.js')
const embeddingHeadTrainer = () => import('../../services/embeddingHeadTraining.js')
// Whether comparisons are being kept as examples now. An unreadable settings file keeps none.
const presentCollectExamples = (state) => !state.corrupt && resolveCollectExamples(state.settings?.decisionClassifiers)

router.get('/decision-classifiers/embedding-heads', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query)
  const [{ describeEmbeddingHeads }, { getEmbeddingHeadTraining, listEmbeddingHeadCorpora }] = await Promise.all([embeddingHeadStore(), embeddingHeadTrainer()])
  const [described, corpora, state] = await Promise.all([describeEmbeddingHeads(), listEmbeddingHeadCorpora(), readSettingsStrict()])
  res.json({ ...described, corpora, training: getEmbeddingHeadTraining(), collectExamples: presentCollectExamples(state) })
}))

// ── Collected examples ────────────────────────────────────────────────────
// Labelled examples kept from comparisons (`services/decisionExamples.js`). Counts only: no route returns a row.

// Turning collection off stops new rows and keeps the ones already kept until they are deleted.
router.put('/decision-classifiers/embedding-heads/examples/collect', asyncHandler(async (req, res) => {
  const { collect } = validateRequest(decisionExamplesCollectRequestSchema, req.body)
  const updated = await updateSettingsWith(current => ({
    ...current, decisionClassifiers: { ...current.decisionClassifiers, collectExamples: collect },
  }), { actor: 'user' })
  res.json({ collectExamples: resolveCollectExamples(updated?.decisionClassifiers) })
}))

router.post('/decision-classifiers/embedding-heads/examples/delete', asyncHandler(async (req, res) => {
  const { decisionId } = validateRequest(decisionExamplesDeleteRequestSchema, req.body || {})
  const { deleteDecisionExamples } = await import('../../services/decisionExamples.js')
  res.json(await deleteDecisionExamples(decisionId))
}))

// An explicit operator action, and the only path that trains: one embedding call per corpus premise, to a provider on
// this machine. Writes a candidate and never adopts it.
router.post('/decision-classifiers/embedding-heads/train', asyncHandler(async (req, res) => {
  const { decisionId } = validateRequest(embeddingHeadTrainRequestSchema, req.body || {})
  const { trainEmbeddingHead } = await embeddingHeadTrainer()
  const result = await trainEmbeddingHead({ decisionId })
  if (!result?.ok && !result?.cancelled) {
    // The provider failing mid-run is a fault to look at; a missing corpus, a short one or a provider off this machine is an answered refusal.
    const fault = result?.code === 'embedding-head-embedding-failed'
    throw new ServerError('Training an embedding head failed.', {
      status: fault ? 502 : 422, code: result?.code || 'embedding-head-embedding-failed', ...(fault ? {} : { severity: 'warning' }),
    })
  }
  res.json(result)
}))

router.post('/decision-classifiers/embedding-heads/train/cancel', asyncHandler(async (_req, res) => {
  const { cancelEmbeddingHeadTraining } = await embeddingHeadTrainer()
  res.json(cancelEmbeddingHeadTraining())
}))

// THE ADOPTION GATE is in `adoptEmbeddingHead`: a head that loses to a baseline, decided a held-out item wrong toward a
// guarded option, or was trained on another embeddings model cannot be adopted through any surface.
router.post('/decision-classifiers/embedding-heads/adopt', asyncHandler(async (req, res) => {
  const { decisionId } = validateRequest(embeddingHeadActionRequestSchema, req.body || {})
  const { adoptEmbeddingHead } = await embeddingHeadStore()
  const result = await adoptEmbeddingHead(decisionId)
  if (!result?.ok) throw new ServerError('This embedding head cannot be adopted.', { status: 400, code: result?.code || 'embedding-head-invalid', severity: 'warning' })
  res.json({ adopted: true, decisionId, metrics: result.head.metrics })
}))

// Discarding the adopted head returns the decision to the engines it had before.
router.post('/decision-classifiers/embedding-heads/discard', asyncHandler(async (req, res) => {
  const { decisionId, adopted } = validateRequest(embeddingHeadActionRequestSchema, req.body || {})
  const { discardEmbeddingHead } = await embeddingHeadStore()
  res.json(await discardEmbeddingHead(decisionId, { candidate: adopted !== true }))
}))

// One closed-set question about one text, answered by the engine the profile and the engine pin select, or
// refused with the code of the condition that is missing. ADVISORY ONLY: the answer is a classifier's proposal
// over the caller's own options, never an authorization or a safety check, and `kind: 'abstained'` is "no
// answer". `untrusted: true` screens the premise with the abuse guard first; a flagged premise is 422 and is
// never scored. The premise, question and options are never logged, stored, counted or emitted.
router.post('/decide', asyncHandler(async (req, res) => {
  const input = validateRequest(adHocDecisionRequestSchema, req.body)
  const { decideAdHoc } = await import('../../services/adHocDecision.js')
  const result = await decideAdHoc(input)
  if (!result.ok) {
    // A missing engine, a flagged text or an input that does not fit is an answered request: `warning` keeps it off
    // stderr and out of the operator's error alerts, which an agent calling this on an install with no engine would fill.
    throw new ServerError(adHocDecisionFailureMessage(result.code), {
      status: adHocDecisionFailureStatus(result.code),
      code: result.code,
      ...(isHandledAdHocDecisionRefusal(result.code) ? { severity: 'warning' } : {}),
    })
  }
  res.json(result)
}))

export default router
