import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import {
  AVATAR_BACKENDS,
  AVATAR_PRESENTATIONS,
  AVATAR_PRESETS,
  AVATAR_STYLES,
  BOTTOM_OUTFITS,
  DEFAULT_AVATAR_SPEC,
  FOOTWEAR_STYLES,
  HAIR_STYLES,
  TOP_OUTFITS,
} from '../lib/avatars/humanoidAvatarSpec.js';
import {
  attachHumanoidAvatarToCast,
  createHumanoidAvatar,
  deleteHumanoidAvatar,
  getHumanoidAvatar,
  getHumanoidAvatarGlbPath,
  listHumanoidAvatars,
  updateHumanoidAvatar,
} from '../services/avatars/humanoidAvatarService.js';

const router = Router();

router.get('/presets', asyncHandler(async (_req, res) => {
  res.json({
    defaultSpec: DEFAULT_AVATAR_SPEC,
    presets: AVATAR_PRESETS,
    options: {
      styles: AVATAR_STYLES,
      presentations: AVATAR_PRESENTATIONS,
      hairStyles: HAIR_STYLES,
      topOutfits: TOP_OUTFITS,
      bottomOutfits: BOTTOM_OUTFITS,
      footwear: FOOTWEAR_STYLES,
      backends: AVATAR_BACKENDS,
    },
  });
}));

router.get('/', asyncHandler(async (req, res) => {
  const castIngredientId = typeof req.query.castIngredientId === 'string' && req.query.castIngredientId.trim()
    ? req.query.castIngredientId.trim()
    : null;
  const avatars = await listHumanoidAvatars({ castIngredientId });
  res.json({ avatars });
}));

router.post('/', asyncHandler(async (req, res) => {
  const { spec, instructions, castIngredientId, attachToCast, backend } = req.body || {};
  const result = await createHumanoidAvatar({ spec, instructions, castIngredientId, attachToCast, backend });
  res.status(201).json(result);
}));

router.get('/:id', asyncHandler(async (req, res) => {
  const avatar = await getHumanoidAvatar(req.params.id);
  res.json({ avatar });
}));

router.patch('/:id', asyncHandler(async (req, res) => {
  const { spec, instructions, castIngredientId, attachToCast, backend } = req.body || {};
  const result = await updateHumanoidAvatar(req.params.id, { spec, instructions, castIngredientId, attachToCast, backend });
  res.json(result);
}));

router.post('/:id/instruct', asyncHandler(async (req, res) => {
  const { instructions, attachToCast, backend } = req.body || {};
  const result = await updateHumanoidAvatar(req.params.id, { instructions, attachToCast, backend });
  res.json(result);
}));

router.post('/:id/attach-cast', asyncHandler(async (req, res) => {
  const { castIngredientId } = req.body || {};
  const result = await attachHumanoidAvatarToCast(req.params.id, { castIngredientId });
  res.json(result);
}));

router.get('/:id/model.glb', asyncHandler(async (req, res) => {
  const glbPath = await getHumanoidAvatarGlbPath(req.params.id);
  const info = await stat(glbPath);
  res.setHeader('Content-Type', 'model/gltf-binary');
  res.setHeader('Content-Length', String(info.size));
  res.setHeader('Cache-Control', 'no-cache');
  createReadStream(glbPath).pipe(res);
}));

router.delete('/:id', asyncHandler(async (req, res) => {
  const result = await deleteHumanoidAvatar(req.params.id);
  res.json(result);
}));

export default router;
