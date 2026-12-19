import { Router } from '../../lib/http/index.js'
import { asyncHandler, ServerError } from '../../lib/errorHandler.js'
import { ABUSE_GUARD_PAGE_BREADCRUMB } from '../../lib/navManifest.js'
import { validateRequest } from '../../lib/validateRequest.js'
import { manualGuardScanSchema } from '../../lib/mediaValidation.js'
import { localLlmProgress as emitter } from '../localLlmProgress.js'
import {
  getModelAbuseGuardStatus,
  installModelAbuseGuard,
  cancelModelAbuseGuardInstall,
  runModelAbuseScan,
} from '../../services/modelAbuseGuard.js'
import { requestHasHostControl } from '../../lib/requestOrigin.js'

const router = Router()

// The model-abuse guard has its own lifecycle: it is a pinned, offline
// classifier and must never be installed through the general chat-model path.
// `ready` covers only the Prompt Guard classifier. GitHub contribution
// assessment also needs a provider and model, reported separately so a green
// guard cannot hide a coordinator that can never assess a pull request.
router.get('/security-guard/status', asyncHandler(async (req, res) => {
  const { getContributionAssessmentReadiness } = await import('../../services/untrustedContent.js')
  const [status, contributionAssessment] = await Promise.all([
    getModelAbuseGuardStatus({ reuseProbe: !requestHasHostControl(req) }),
    getContributionAssessmentReadiness(),
  ])
  res.json({ ...status, contributionAssessment })
}))

// Explicit operator action: the default host-control write gate applies. This
// runs only the local abuse scan, not a GitHub contribution assessment.
router.post('/security-guard/scan', asyncHandler(async (req, res) => {
  const { content } = validateRequest(manualGuardScanSchema, req.body ?? {})
  const result = await runModelAbuseScan({ content })
  if (result?.ok !== true || typeof result.safe !== 'boolean') throw new ServerError('The abuse guard could not complete the scan. Check its setup and try again.', { status: 503, code: result?.code || 'security-guard-scan-failed' })
  res.json({ safe: result.safe, code: result.code, layers: result.layers, findings: result.findings || [] })
}))

router.post('/security-guard/install', asyncHandler(async (req, res) => {
  const emit = emitter(req)
  const result = await installModelAbuseGuard({
    onEvent: ({ event, message, stage }) => emit(event, message, { scope: 'security-guard', stage }),
  })
  if (!result?.ok) {
    const code = result?.code || 'security-guard-install-failed'
    const message = code === 'security-guard-huggingface-token-required'
      ? 'Add a Hugging Face read token before installing Prompt Guard.'
      : code === 'security-guard-huggingface-access-required'
        ? 'Hugging Face has not granted Prompt Guard access yet. Submit the usage request on its model card, then retry.'
        : code === 'security-guard-python-unavailable'
          ? 'Install Python 3.11 or newer on this machine, restart PortOS if needed to detect it, then refresh Abuse Guard status.'
          : code === 'security-guard-self-test-failed'
            ? `Prompt Guard could not complete its local verification. Repair the dedicated runtime from ${ABUSE_GUARD_PAGE_BREADCRUMB} before retrying.`
            : code === 'security-guard-runtime-install-failed'
              ? `Classifier package installation failed. Check internet access and Python compatibility, then retry from ${ABUSE_GUARD_PAGE_BREADCRUMB}.`
        : code
    const detail = result?.diagnostic
    const actionableMessage = detail ? `${message} ${detail.message} ${detail.action}` : message
    emit('error', actionableMessage, { scope: 'security-guard', stage: detail?.stage })
    throw new ServerError(actionableMessage, { status: 502, code })
  }
  res.json(result)
}))

router.post('/security-guard/install/cancel', asyncHandler(async (_req, res) => {
  cancelModelAbuseGuardInstall()
  res.json({ cancelled: true })
}))

// The shadow candidate (#21704). It is measured beside Prompt Guard and never
// acts, so no route here selects it for anything: an operator installs it,
// removes it and reads its agreement counts. Loaded on demand so an install
// without the candidate never imports its runtime. Both reads are observational:
// neither starts the model.
const candidateService = () => import('../../services/modelAbuseGuardCandidate.js')

const CANDIDATE_INSTALL_FAILURES = new Map([
  ['guard-candidate-python-unavailable', [502, 'Install Python 3.11 or newer on this machine, restart PortOS if needed to detect it, then retry.']],
  ['guard-candidate-runtime-install-failed', [502, 'Classifier package installation failed. Check internet access and Python compatibility, then retry.']],
  ['guard-candidate-model-download-failed', [502, 'The candidate model download failed. Check internet access and free disk space, then retry.']],
  ['guard-candidate-model-hash-mismatch', [502, 'A downloaded model file did not match its pinned SHA-256 and was deleted. Retry the install.']],
  ['guard-candidate-self-test-failed', [502, 'The candidate could not complete its local verification. Retry the install.']],
  ['guard-candidate-install-cancelled', [409, 'The candidate install was cancelled.']],
  ['guard-candidate-unavailable', [503, 'This server does not own the install\'s local runtimes.']],
])

router.get('/security-guard/candidate/status', asyncHandler(async (req, res) => {
  res.json(await (await candidateService()).getModelAbuseGuardCandidateStatus({ reuseProbe: !requestHasHostControl(req) }))
}))

router.get('/security-guard/candidate/agreement', asyncHandler(async (_req, res) => {
  const { readModelAbuseGuardShadowStats } = await import('../../services/modelAbuseGuardShadow.js')
  res.json(await readModelAbuseGuardShadowStats())
}))

// Explicit operator action under the default host-control write gate, and the
// only path that downloads the candidate.
router.post('/security-guard/candidate/install', asyncHandler(async (req, res) => {
  const emit = emitter(req)
  const scope = 'security-guard-candidate'
  const result = await (await candidateService()).installModelAbuseGuardCandidate({
    onEvent: ({ event, message, stage }) => emit(event, message, { scope, stage }),
  })
  if (!result?.ok) {
    const code = result?.code || 'guard-candidate-install-failed'
    const [status, message] = CANDIDATE_INSTALL_FAILURES.get(code) ?? [502, 'The candidate install failed.']
    const detail = result?.diagnostic
    const actionableMessage = detail ? `${message} ${detail.message} ${detail.action}` : message
    emit('error', actionableMessage, { scope, stage: detail?.stage })
    throw new ServerError(actionableMessage, { status, code })
  }
  res.json(result)
}))

router.post('/security-guard/candidate/install/cancel', asyncHandler(async (_req, res) => {
  res.json({ cancelled: (await candidateService()).cancelModelAbuseGuardCandidateInstall() })
}))

router.delete('/security-guard/candidate', asyncHandler(async (_req, res) => {
  const result = await (await candidateService()).removeModelAbuseGuardCandidate()
  if (!result.ok) throw new ServerError('The candidate is being installed. Cancel the install before removing it.', { status: 409, code: result.code })
  res.json(result)
}))

export default router
