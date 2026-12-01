import { Router } from '../../lib/http/index.js'
import { asyncHandler, ServerError } from '../../lib/errorHandler.js'
import { validateRequest } from '../../lib/validateRequest.js'
import { emptyQuerySchema } from '../../lib/queryValidation.js'
import { modelScanDetailQuerySchema, modelScanRunSchema } from '../../lib/mediaValidation.js'
import { scanTargetFromModelId } from '../../lib/modelScanTarget.js'
import { getModelScan, listModelScans, scanHfModel } from '../../services/modelScan.js'

const router = Router()

// GET /api/local-llm/model-scans — every recorded security scan of a Hugging
// Face model, newest first, without template text. Updates arrive as
// `modelScan:updated`.
router.get('/model-scans', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query)
  res.json({ scans: await listModelScans() })
}))

// GET /api/local-llm/model-scans/detail?key= — one scan with its template text.
router.get('/model-scans/detail', asyncHandler(async (req, res) => {
  const { key } = validateRequest(modelScanDetailQuerySchema, req.query)
  const scan = await getModelScan(key)
  if (!scan) throw new ServerError(`No scan recorded for ${key}`, { status: 404, code: 'MODEL_SCAN_NOT_FOUND' })
  res.json({ scan })
}))

// POST /api/local-llm/model-scans — scan a local-LLM install id or a Hugging
// Face repo now and answer with the record. A scan that cannot reach the repo
// still answers 200 with verdict `error`: the failure is the record.
router.post('/model-scans', asyncHandler(async (req, res) => {
  const body = validateRequest(modelScanRunSchema, req.body)
  const target = body.modelId ? scanTargetFromModelId(body.backend, body.modelId) : body
  if (!target) throw new ServerError(`${body.modelId} is not a Hugging Face model, so there is nothing to scan`, { status: 400, code: 'NOT_HF_MODEL' })
  res.json({ scan: await scanHfModel({ ...target, trigger: 'manual' }) })
}))

export default router
