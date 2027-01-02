import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { festivalPacketSchema } from '../lib/musicVideo/musicVideoFestivalPacket.js';

const router = Router();
router.get('/:id/festival-packet', asyncHandler(async (req, res) => {
  const { getFestivalPacket } = await import('../services/musicVideo/festivalPacket.js');
  res.json(await getFestivalPacket(req.params.id));
}));
router.put('/:id/festival-packet', asyncHandler(async (req, res) => {
  const packet = validateRequest(festivalPacketSchema, req.body);
  const { saveFestivalPacket } = await import('../services/mediaPublish/owners.js');
  const { reserveFilmReleaseRequest } = await import('../services/mediaPublish/filmCanonical.js');
  const release = await reserveFilmReleaseRequest(req.params.id, req.get('x-portos-release-render'));
  try {
    const project = await saveFestivalPacket(req.params.id, packet);
    res.json({ packet: project.festivalPacket });
  } finally { release(); }
}));
router.post('/:id/festival-packet/preview', asyncHandler(async (req, res) => {
  const packet = validateRequest(festivalPacketSchema, req.body);
  const { previewFestivalPacket } = await import('../services/musicVideo/festivalPacket.js');
  const { reserveFilmReleaseRequest } = await import('../services/mediaPublish/filmCanonical.js');
  const release = await reserveFilmReleaseRequest(req.params.id, req.get('x-portos-release-render'));
  try { res.json(await previewFestivalPacket(req.params.id, packet)); }
  finally { release(); }
}));
export default router;
