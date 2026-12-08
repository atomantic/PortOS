import { Router } from '../../lib/http/index.js';
import { asyncHandler } from '../../lib/errorHandler.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { requireHostControl } from '../../services/authGate.js';
import { voiceDesignDraftSchema, voiceDesignIdSchema, voiceDesignQuerySchema, voiceDesignWriteSchema } from '../../lib/catalog/voiceDesignValidation.js';

const router = Router();
const idOf = req => validateRequest(voiceDesignIdSchema, req.params).id;
const library = () => import('../../services/catalog/voiceDesignLibrary.js');
router.use(requireHostControl);

router.get('/', asyncHandler(async (req, res) => {
  const query = validateRequest(voiceDesignQuerySchema, req.query);
  res.json(await (await library()).listVoiceDesigns(query));
}));

router.post('/draft', asyncHandler(async (req, res) => {
  const input = validateRequest(voiceDesignDraftSchema, req.body);
  const { draftVoiceDesign } = await import('../../services/catalog/voiceDesignDraft.js');
  res.json(await draftVoiceDesign(input));
}));

router.post('/', asyncHandler(async (req, res) => {
  const input = validateRequest(voiceDesignWriteSchema, req.body);
  res.status(201).json(await (await library()).createVoiceDesign(input));
}));

router.get('/:id', asyncHandler(async (req, res) => {
  res.json(await (await library()).getVoiceDesign(idOf(req)));
}));

router.put('/:id', asyncHandler(async (req, res) => {
  const input = validateRequest(voiceDesignWriteSchema, req.body);
  res.json(await (await library()).updateVoiceDesign(idOf(req), input));
}));

router.delete('/:id', asyncHandler(async (req, res) => {
  await (await library()).deleteVoiceDesign(idOf(req));
  res.json({ ok: true });
}));

export default router;
