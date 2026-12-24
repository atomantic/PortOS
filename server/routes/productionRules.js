/** House rules: reusable prompt lines for Music Video and Film renders (`/api/production-rules`). */
import { asyncHandler } from '../lib/errorHandler.js';
import { Router } from '../lib/http/index.js';
import { liveRules } from '../lib/productionRules/houseRules.js';
import {
  houseRuleProjectSchema, houseRuleProjectSwitchSchema, productionRuleCreateSchema, productionRuleIdSchema, productionRuleUpdateSchema,
  ruleSuggestionReasonSchema,
} from '../lib/productionRules/productionRulesValidation.js';
import { validateRequest } from '../lib/validateRequest.js';
import {
  createProductionRule, deleteProductionRule, dismissRuleSuggestion, loadProductionRules, setProjectHouseRules, updateProductionRule,
} from '../services/productionRules/store.js';
import { readKeepRates } from '../services/productionRules/keepRates.js';
import { countTakeReasons, ruleSuggestions } from '../services/productionRules/suggestions.js';

const router = Router();

// The rules, each with how many takes were turned down for its reason; the videos and films that render
// without them (`music-video:<id>`, `film:<work id>`); and the rules that reasons on takes suggest.
router.get('/', asyncHandler(async (_req, res) => {
  const [data, counts] = await Promise.all([loadProductionRules(), countTakeReasons()]);
  res.json({
    rules: liveRules(data).map((rule) => ({ ...rule, takes: counts[rule.source?.reason]?.takes ?? null })),
    projectsOff: Object.keys(data.projects).filter((key) => data.projects[key].off),
    suggestions: ruleSuggestions(counts, data),
  });
}));

router.get('/keep-rates', asyncHandler(async (_req, res) => {
  res.json(await readKeepRates());
}));

router.post('/suggestions/:reason/dismiss', asyncHandler(async (req, res) => {
  const { reason } = validateRequest(ruleSuggestionReasonSchema, req.params);
  await dismissRuleSuggestion(reason);
  res.json({ reason, dismissed: true });
}));

router.post('/', asyncHandler(async (req, res) => {
  res.status(201).json({ rule: await createProductionRule(validateRequest(productionRuleCreateSchema, req.body)) });
}));

// Switch the rules off (or on again) for one video or film.
router.put('/projects/:kind/:id', asyncHandler(async (req, res) => {
  const { kind, id } = validateRequest(houseRuleProjectSchema, req.params);
  const { off } = validateRequest(houseRuleProjectSwitchSchema, req.body);
  await setProjectHouseRules(`${kind}:${id}`, off);
  res.json({ project: `${kind}:${id}`, off });
}));

router.patch('/:id', asyncHandler(async (req, res) => {
  const { id } = validateRequest(productionRuleIdSchema, req.params);
  res.json({ rule: await updateProductionRule(id, validateRequest(productionRuleUpdateSchema, req.body)) });
}));

router.delete('/:id', asyncHandler(async (req, res) => {
  const { id } = validateRequest(productionRuleIdSchema, req.params);
  await deleteProductionRule(id);
  res.status(204).end();
}));

export default router;
