import { Router } from '../lib/http/index.js';
import { asyncHandler } from '../lib/errorHandler.js';
import { validateRequest } from '../lib/validateRequest.js';
import { getModelComparisonComposites, getPublicModelComparison, importModelComparison } from '../services/modelComparison.js';
import { getSelectableProviders } from '../services/provider/providers.js';
import { antigravityBaseModels, effortLevelsForProvider, filterSelectableModels, isAntigravityProvider } from '../lib/provider/providerModels.js';
import { localRuntimeKind } from '../lib/modelPinMembership.js';
import { gatewayIdForProvider } from '../lib/provider/providerGateways.js';
import { COMPARISON_ANCHOR, CURRENT_COMPARISON_ANCHOR, LATEST_COMPARISON_ANCHOR, buildModelComparisonChart, buildModelComparisonEvidence, expandModelComparisonMethods } from '../lib/modelComparisonComposite.js';
import { modelComparisonImportSchema, modelComparisonQuerySchema } from '../lib/modelComparisonValidation.js';
import { captureLiveEnvironments, loadAssessments } from '../services/localModelAssessmentStore.js';
import { localPerformanceFromAssessments } from '../lib/localModelAssessment.js';

// Keep the full API pair and broad default stable as newer snapshots gain coverage.
const fullAnchors = [CURRENT_COMPARISON_ANCHOR, COMPARISON_ANCHOR];
const anchors = ['Artificial Analysis Intelligence Index v5.1', 'Artificial Analysis Intelligence Index v5.0.2', ...fullAnchors];

export function createModelComparisonRoutes(providerService = { getSelectableProviders }) {
  const router = Router();
  router.get('/', asyncHandler(async (req, res) => {
    const { view, anchor } = validateRequest(modelComparisonQuerySchema, req.query);
    // Disk-only read; an unreadable store reports no assessments, which leaves local measured axes unplotted.
    const [catalog, result, assessments] = await Promise.all([getPublicModelComparison(), providerService.getSelectableProviders(), loadAssessments()]);
    const inventory = result.providers.filter(provider => provider.enabled !== false).map(provider => ({
      id: provider.id, name: provider.name, gateway: gatewayIdForProvider(provider) || null,
      localInference: provider.servicePlan === 'local' || (!provider.servicePlan && !gatewayIdForProvider(provider) && Boolean(localRuntimeKind(provider))),
      runtime: localRuntimeKind(provider) || null,
      models: filterSelectableModels(isAntigravityProvider(provider) ? antigravityBaseModels(provider.models) : provider.models).filter(model => typeof model === 'string' && model).map(model => ({
        model, efforts: effortLevelsForProvider(provider, model) || [],
      })),
    }));
    // Staleness needs the live machine state; the backend-version probe is one cached loopback GET.
    const liveEnvironments = await captureLiveEnvironments({ backends: [...new Set(assessments.map(a => a?.backend).filter(Boolean))] });
    const localPerformance = localPerformanceFromAssessments(assessments, liveEnvironments);
    const { observations, ...metadata } = catalog;
    if (view === 'summary' || view === 'chart' || view === 'evidence') {
      const selectedAnchor = (anchor === LATEST_COMPARISON_ANCHOR || anchors.includes(anchor)) ? anchor : CURRENT_COMPARISON_ANCHOR;
      const [composite] = getModelComparisonComposites(catalog, inventory, localPerformance, [selectedAnchor]);
      // chart: scatter payload without evidence references; evidence: those references, fetched when the table opens.
      if (view === 'chart') return res.json({ ...metadata, anchors, providers: Object.fromEntries(inventory.map(({ id, name }) => [id, name])), composite: buildModelComparisonChart(composite) });
      if (view === 'evidence') return res.json(buildModelComparisonEvidence(composite));
      return res.json({ ...metadata, inventory, anchors, composite });
    }
    const [currentComposite, composite] = getModelComparisonComposites(catalog, inventory, localPerformance, fullAnchors)
      .map(expandModelComparisonMethods);
    res.json({ ...metadata, observations, inventory, composite, currentComposite });
  }));
  router.post('/import', asyncHandler(async (req, res) => {
    const result = await importModelComparison(validateRequest(modelComparisonImportSchema, req.body));
    res.json({ imported: req.body.observations.length, total: result.observations.length });
  }));
  return router;
}

export default createModelComparisonRoutes();
