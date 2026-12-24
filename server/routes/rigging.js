import { Router } from '../lib/http/index.js';
import { asyncHandler, ServerError } from '../lib/errorHandler.js';
import { isInstanceFeatureEnabled } from '../services/instanceFeatures.js';
import { validateRequest } from '../lib/validateRequest.js';
import { rigImageTo3dModel } from '../services/rigging/autoSkin.js';
import { AUTO_SKIN_DEFAULTS } from '../services/rigging/autoSkinReport.js';
import { buildClipCoverage } from '../services/rigging/clipCapabilities.js';
import { listClipSources } from '../services/rigging/clipLibrary.js';
import { getRiggingReadiness } from '../services/rigging/readiness.js';
import { retargetImageTo3dModel } from '../services/rigging/retarget.js';
import {
  riggingInstallPlan, riggingRuntimeJobs, startRiggingInstall,
} from '../services/rigging/runtimeInstall.js';
import { RETARGET_DEFAULTS } from '../services/rigging/retargetReport.js';
import { SKELETON_BONE_MAPPINGS } from '../lib/rigging/skeletonMapping.js';
import {
  modelIdSchema, readinessQuerySchema, retargetRequestSchema, rigRequestSchema,
} from '../lib/rigging/riggingValidation.js';

const router = Router();

/**
 * Whether this host can run character rigging, and — when it cannot — WHY, by a stable
 * reason code the client renders as a label (`lib/riggingReasons.js`, shared with the client).
 *
 * Read-only and on-demand: the Blender import probe runs from here (and from the
 * instance-feature detector), never from `server/index.js` boot, so a fresh install
 * pays nothing at startup for a feature nobody has asked for.
 *
 * `defaults` rides along so the client can label the advanced overrides with the real
 * thresholds instead of hardcoding a second copy of them.
 */
router.get('/readiness', asyncHandler(async (req, res) => {
  const { refresh } = validateRequest(readinessQuerySchema, req.query);
  const readiness = await getRiggingReadiness({ refresh: Boolean(refresh) });
  const { canInstall, blockedReason } = riggingInstallPlan();
  res.json({
    ...readiness,
    canInstall: readiness.installable === true && canInstall,
    blockedReason: readiness.installable === true ? blockedReason : null,
    // Operator-only mount (hostControlRoutes.js), so the job's output lines may ride along.
    ...riggingRuntimeJobs.status(),
    defaults: AUTO_SKIN_DEFAULTS,
    retargetDefaults: RETARGET_DEFAULTS,
    skeletons: Object.keys(SKELETON_BONE_MAPPINGS),
  });
}));

/**
 * Install the rigging runtime as a background job (progress on `software:rigging`). Turning
 * the feature on starts the same job (routes/settings.js); this is its Retry path.
 */
router.post('/runtime/install', asyncHandler(async (req, res) => {
  // The toggle is the desired state: an install for a feature that is off would be undone.
  if (!await isInstanceFeatureEnabled('rigging')) {
    throw new ServerError('Turn Character rigging on to install its runtime.', { status: 409, code: 'RIGGING_FEATURE_OFF' });
  }
  res.status(202).json(startRiggingInstall({ io: req.app.get('io') }));
}));

/**
 * The animation clips this install has locally, plus which CoS states they cover.
 *
 * Read-only and cheap: clips are user-dropped GLB files (`clipLibrary.js`), so this is a
 * directory listing, never a download. The coverage answer rides along so a caller sees
 * what the roster can and cannot drive without re-deriving the vocabulary.
 */
router.get('/clips', asyncHandler(async (_req, res) => {
  const clips = await listClipSources();
  res.json({
    clips: clips.map(({ filename, label }) => ({ filename, label })),
    coverage: buildClipCoverage(clips.map((clip) => clip.label)),
  });
}));

/**
 * Auto-skin one rendered image-to-3D model against a humanoid armature, publishing the
 * rigged GLB + its report only if the measured weight coverage clears the gate.
 *
 * Explicit user action only — a rig is minutes of local CPU, so nothing here runs from
 * boot or on a schedule. Runs inline (the gate answer is the response) rather than as a
 * background job: refusing to publish is the product, and a fire-and-forget 202 would
 * bury the number that explains the refusal.
 */
router.post('/models/:id', asyncHandler(async (req, res) => {
  const { id } = validateRequest(modelIdSchema, req.params);
  const options = validateRequest(rigRequestSchema, req.body ?? {});
  res.json(await rigImageTo3dModel(id, options));
}));

/**
 * Retarget one locally-held animation clip onto a model's published rig, publishing the
 * animated GLB + its report only if the export demonstrably MOVES.
 *
 * Explicit user action only, and inline for the same reason the rig route is: the
 * measured refusal — an incompatible skeleton, a cleanup over its cap, a zero-motion
 * export — IS the product, and a fire-and-forget 202 would bury it.
 */
router.post('/models/:id/retarget', asyncHandler(async (req, res) => {
  const { id } = validateRequest(modelIdSchema, req.params);
  const options = validateRequest(retargetRequestSchema, req.body ?? {});
  res.json(await retargetImageTo3dModel(id, options));
}));

export default router;
