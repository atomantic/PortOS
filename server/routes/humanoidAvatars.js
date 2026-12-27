import { basename, dirname } from 'node:path';
import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { requestHasHostControl } from '../lib/requestOrigin.js';
import { MAX_BASE64_UPLOAD_BYTES } from '../lib/uploadLimits.js';
import { validateRequest } from '../lib/validateRequest.js';
import { MAX_VOICE_RIG_BYTES } from '../lib/voice/riggedAvatar.js';
import { listAvatarBackends } from '../lib/humanoidAvatars/avatarBackendRegistry.js';
import { installMpfb2Runtime, probeMpfb2Readiness } from '../services/humanoidAvatars/mpfb2Runtime.js';
import {
  AVATAR_BACKENDS,
  AVATAR_PRESENTATIONS,
  AVATAR_PRESETS,
  AVATAR_STYLES,
  BOTTOM_OUTFITS,
  DEFAULT_AVATAR_SPEC,
  FOOTWEAR_STYLES,
  HAIR_STYLES,
  METAHUMAN_LICENSE_NOTICE,
  TOP_OUTFITS,
} from '../lib/humanoidAvatars/humanoidAvatarSpec.js';
import {
  attachHumanoidAvatarCastBodySchema,
  createHumanoidAvatarBodySchema,
  humanoidAvatarModelQuerySchema,
  importMetaHumanBodySchema,
  installMpfb2BodySchema,
  instructHumanoidAvatarBodySchema,
  listHumanoidAvatarsQuerySchema,
  updateHumanoidAvatarBodySchema,
} from '../lib/humanoidAvatars/humanoidAvatarValidation.js';
import {
  attachHumanoidAvatarToCast,
  createHumanoidAvatar,
  deleteHumanoidAvatar,
  getHumanoidAvatar,
  getHumanoidAvatarGlbPath,
  importMetaHumanAvatar,
  listHumanoidAvatars,
  updateHumanoidAvatar,
} from '../services/humanoidAvatars/humanoidAvatarService.js';

const router = Router();

router.get('/presets', asyncHandler(async (_req, res) => {
  res.json({
    defaultSpec: DEFAULT_AVATAR_SPEC,
    presets: AVATAR_PRESETS,
    metahumanLicenseNotice: METAHUMAN_LICENSE_NOTICE,
    limits: {
      maxBase64UploadBytes: MAX_BASE64_UPLOAD_BYTES,
      maxLocalImportBytes: MAX_VOICE_RIG_BYTES,
    },
    options: {
      styles: AVATAR_STYLES,
      presentations: AVATAR_PRESENTATIONS,
      hairStyles: HAIR_STYLES,
      topOutfits: TOP_OUTFITS,
      bottomOutfits: BOTTOM_OUTFITS,
      footwear: FOOTWEAR_STYLES,
      backends: AVATAR_BACKENDS,
      backendRegistry: listAvatarBackends(),
    },
  });
}));

function genericMpfb2Detail(status) {
  if (status.ready) return 'MPFB2 runtime is ready.';
  switch (status.reason) {
    case 'rigging-runtime-unavailable':
      return 'Headless Blender rigging runtime (bpy) is unavailable.';
    case 'mpfb2-not-installed':
      return 'MPFB2 addon is not installed.';
    case 'mpfb2-assets-missing':
      return 'MakeHuman CC0 base assets are missing.';
    case 'mpfb2-import-failed':
      return 'MPFB2 addon failed to load in Blender.';
    default:
      return 'MPFB2 runtime is unavailable.';
  }
}

export function sanitizeMpfb2Status(status, includePaths) {
  if (includePaths || !status || typeof status !== 'object') return status;
  const { addon, assets, blender, detail: _detail, ...rest } = status;
  return {
    ...rest,
    detail: genericMpfb2Detail(status),
    ...(blender ? { blender: { ready: blender.ready, reason: blender.reason, version: blender.version } } : {}),
    ...(addon ? { addon: { installed: addon.installed, version: addon.version, commitSha: addon.commitSha } } : {}),
    ...(assets ? { assets: { installed: assets.installed, packs: assets.packs, availablePacks: assets.availablePacks } } : {}),
  };
}

function isRequestAbortError(err, signal) {
  return Boolean(signal?.aborted && (err?.name === 'AbortError' || err?.code === 'ABORT_ERR' || err?.code === 'REQUEST_ABORTED'));
}

async function withRequestSignal(res, fn) {
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.on('close', onClose);
  try {
    return await fn(controller.signal);
  } catch (err) {
    if (isRequestAbortError(err, controller.signal)) return undefined;
    throw err;
  } finally {
    res.off('close', onClose);
  }
}

router.get('/mpfb2/status', asyncHandler(async (req, res) => {
  const status = await probeMpfb2Readiness();
  res.json(sanitizeMpfb2Status(status, requestHasHostControl(req)));
}));

router.post('/mpfb2/install', asyncHandler(async (req, res) => {
  const { includeStarterPacks = true } = validateRequest(installMpfb2BodySchema, req.body || {});
  const includePaths = requestHasHostControl(req);
  const result = await withRequestSignal(res, (signal) => installMpfb2Runtime({ includeStarterPacks, signal }));
  if (!result || res.writableEnded || res.destroyed) return;
  if (includePaths) {
    res.json(result);
    return;
  }
  const { mpfb2Dir: _dir, ...safeResult } = result;
  res.json({ ...safeResult, status: sanitizeMpfb2Status(result.status, false) });
}));

router.get('/', asyncHandler(async (req, res) => {
  const { castIngredientId = null } = validateRequest(listHumanoidAvatarsQuerySchema, req.query || {});
  const avatars = await listHumanoidAvatars({ castIngredientId });
  res.json({ avatars });
}));

router.post('/', asyncHandler(async (req, res) => {
  const body = validateRequest(createHumanoidAvatarBodySchema, req.body || {});
  const result = await withRequestSignal(res, (signal) => createHumanoidAvatar(body, { signal }));
  if (!result || res.writableEnded || res.destroyed) return;
  res.status(201).json(result);
}));

router.post('/import-metahuman', asyncHandler(async (req, res) => {
  const body = validateRequest(importMetaHumanBodySchema, req.body || {});
  const result = await withRequestSignal(res, (signal) => importMetaHumanAvatar({
    ...body,
    allowLocalPath: requestHasHostControl(req),
  }, { signal }));
  if (!result || res.writableEnded || res.destroyed) return;
  res.status(201).json(result);
}));

router.get('/:id', asyncHandler(async (req, res) => {
  const avatar = await getHumanoidAvatar(req.params.id);
  res.json({ avatar });
}));

router.patch('/:id', asyncHandler(async (req, res) => {
  const body = validateRequest(updateHumanoidAvatarBodySchema, req.body || {});
  const result = await withRequestSignal(res, (signal) => updateHumanoidAvatar(req.params.id, body, { signal }));
  if (!result || res.writableEnded || res.destroyed) return;
  res.json(result);
}));

router.post('/:id/instruct', asyncHandler(async (req, res) => {
  const body = validateRequest(instructHumanoidAvatarBodySchema, req.body || {});
  const result = await withRequestSignal(res, (signal) => updateHumanoidAvatar(req.params.id, body, { signal }));
  if (!result || res.writableEnded || res.destroyed) return;
  res.json(result);
}));

router.post('/:id/attach-cast', asyncHandler(async (req, res) => {
  const body = validateRequest(attachHumanoidAvatarCastBodySchema, req.body || {});
  const result = await withRequestSignal(res, (signal) => attachHumanoidAvatarToCast(req.params.id, { ...body, signal }));
  if (!result || res.writableEnded || res.destroyed) return;
  res.json(result);
}));

router.get('/:id/model.glb', asyncHandler(async (req, res) => {
  validateRequest(humanoidAvatarModelQuerySchema, req.query);
  const glbPath = await getHumanoidAvatarGlbPath(req.params.id);
  // Conditional requests reuse the editor download on a call. The shared
  // stream handler also owns disconnects and errors during a concurrent delete.
  res.sendFile(basename(glbPath), { root: dirname(glbPath), headers: { 'Cache-Control': 'private, no-cache' } });
}));

router.delete('/:id', asyncHandler(async (req, res) => {
  const result = await withRequestSignal(res, (signal) => deleteHumanoidAvatar(req.params.id, { signal }));
  if (!result || res.writableEnded || res.destroyed) return;
  res.json(result);
}));

export default router;
