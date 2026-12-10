import { Router } from '../../lib/http/index.js';
import { asyncHandler } from '../../lib/errorHandler.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { emitToOperatorsOn } from '../../lib/socketAudience.js';
import { emptyQuerySchema } from '../../lib/queryValidation.js';
import { voiceDesignDraftSchema, voiceDesignIdSchema, voiceDesignQuerySchema, voiceDesignUpdateSchema, voiceDesignWriteSchema } from '../../lib/catalog/voiceDesignValidation.js';

const router = Router();
const idOf = req => validateRequest(voiceDesignIdSchema, req.params).id;
const library = () => import('../../services/catalog/voiceDesignLibrary.js');
const voiceDesignChanged = (req, id) => emitToOperatorsOn(req.app.get('io'), 'voice-designs:changed', { id });

router.get('/', asyncHandler(async (req, res) => {
  const query = validateRequest(voiceDesignQuerySchema, req.query);
  res.json(await (await library()).listVoiceDesigns(query));
}));

router.post('/draft', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(voiceDesignDraftSchema, req.body);
  const { draftVoiceDesign } = await import('../../services/catalog/voiceDesignDraft.js');
  res.json(await draftVoiceDesign(input));
}));

router.post('/', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(voiceDesignWriteSchema, req.body);
  const saved = await (await library()).createVoiceDesign(input);
  voiceDesignChanged(req, saved.id);
  res.status(201).json(saved);
}));

router.get('/:id', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  res.json(await (await library()).getVoiceDesign(idOf(req)));
}));

router.put('/:id', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const input = validateRequest(voiceDesignUpdateSchema, req.body);
  const saved = await (await library()).updateVoiceDesign(idOf(req), input);
  voiceDesignChanged(req, saved.id);
  res.json(saved);
}));

router.delete('/:id', asyncHandler(async (req, res) => {
  validateRequest(emptyQuerySchema, req.query);
  const id = idOf(req);
  await (await library()).deleteVoiceDesign(id);
  voiceDesignChanged(req, id);
  res.json({ ok: true });
}));

export default router;
