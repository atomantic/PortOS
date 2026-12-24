import { useLocation, useParams, Navigate } from '../lib/router/index.js';
import { Cpu } from '../components/icons';
import { getSectionNavTabForPath } from '../../../server/lib/navManifest.js';
import PageHeader from '../components/PageHeader';
import PageSkeleton from '../components/ui/PageSkeleton';
import TabbedSectionOutlet from '../components/TabbedSectionOutlet';
import ModelsTabsHeader, { ModelsSectionLayout, TABS } from '../components/models/ModelsTabsHeader';
import { NAV_PRESENTATION } from '../lib/navPresentation.js';
import { lazyWithReload } from '../lib/lazyWithReload';

// The media-model panels moved in from the Media Gen tabs were each their own route
// chunk before the move (#4728) — keep them split, or landing on Performance
// downloads the whole LoRA manager and HF-cache browser to render an
// assessments table. Every tab is lazy so a tab never ships its siblings (or the
// chart library behind Performance) with it.
const Loras = lazyWithReload(() => import('./Loras'));
const MediaModels = lazyWithReload(() => import('./MediaModels'));

/**
 * Models — the top-level home for everything about the models this machine runs.
 *
 * The section started as three tabs carved out of `/settings/local-llm`, and now
 * covers every KIND of model an install manages (#4728), not just text:
 *
 *   - **3D** — image-to-3D runtime install/repair (TRELLIS.2, Pixal3D).
 *   - **Code Reviewers** — the review-loop chain and its model/effort pins.
 *   - **Decision Classifiers** — the feature toggle, this machine's recommended engine, and the Jev and Laya-MLX engines.
 *   - **Embeddings** — the embedding model backing pgvector search.
 *   - **LLMs** — the model-library and abuse-guard sub-routes (the weights).
 *   - **Runtimes** — the local model servers, their lifecycle and downloads.
 *   - **LoRAs** — installed image/video adapters.
 *   - **Media** — image/video checkpoints and the Hugging Face cache.
 *   - **Performance** — measured assessments and launch-tuning comparison.
 *   - **Providers** — configured AI provider connections and model catalogs.
 *   - **Status** — residency plus the downloaded-model inventory.
 *   - **Subscriptions** — which paid plans are on, their tier, price and spend.
 *   - **Usage** — provider quota and PortOS AI usage accounting.
 *
 * What deliberately stayed OUT is output rather than weights: Three.js Models is
 * a gallery of generated meshes, and `/3d` is the render flow that consumes the
 * runtimes listed here. Audio models stayed in the Music studio too — their
 * picker is not separable from the generate form.
 *
 * `?tab` is a route param, not local state, so every one is deep-linkable and
 * reachable from ⌘K and voice (`client/src/AGENTS.md`).
 */
const TAB_CONTENT = {
  comparison: lazyWithReload(() => import('../components/models/ModelComparisonWorkspace')),
  '3d': lazyWithReload(() => import('../components/models/Image3dRuntimes')),
  'code-reviewers': lazyWithReload(() => import('../components/settings/CodeReviewersTab')),
  'decision-classifiers': lazyWithReload(() => import('../components/models/DecisionClassifiers')),
  embeddings: lazyWithReload(() => import('../components/settings/EmbeddingsTab')),
  fallbacks: lazyWithReload(() => import('../components/models/ProviderFallbacks')),
  llms: lazyWithReload(() => import('../components/settings/LocalLlmTab').then((m) => ({ default: m.LocalLlmTab }))),
  'llms-runtimes': lazyWithReload(() => import('../components/settings/LocalLlmRuntimesView.jsx')),
  loras: Loras,
  media: MediaModels,
  performance: lazyWithReload(() => import('../components/settings/LocalModelAssessments.jsx')),
  status: lazyWithReload(() => import('../components/models/ModelStatusTab')),
  subscriptions: lazyWithReload(() => import('../components/models/SubscriptionsTab')),
};

export default function Models({ fixedTab, fixedRecordId } = {}) {
  const params = useParams();
  const { pathname } = useLocation();
  const tab = fixedTab || params.tab;
  const recordId = fixedRecordId || params.recordId;
  const taskView = params.taskView || params.view || (fixedTab === 'performance' && params.assessmentKey ? 'results' : undefined);
  if (tab === 'training') return <Navigate to="/models/loras" replace />;
  if (tab === 'llms' && recordId === 'jev') return <Navigate to={`/models/decision-classifiers/jev${taskView ? '/' + taskView : ''}`} replace />;
  // An unknown slug lands on LLMs rather than rendering a blank page, matching
  // the section's default destination in App and the primary navigation.
  //
  // OWN-property lookup, not plain indexing: the slug comes straight off the URL,
  // so `/models/constructor` (or `toString`, `__proto__`) would otherwise resolve
  // to an Object.prototype member, read as a valid tab, and get rendered as a
  // component. Same reason `unavailableReasonLabel` guards its map.
  const activeTab = tab && Object.hasOwn(TAB_CONTENT, tab) ? tab : null;
  if (!activeTab) return <Navigate to="/models/llms" replace />;

  const TabContent = TAB_CONTENT[activeTab];
  // The shell names the destination you are on (Code Reviewers, Performance),
  // matching the section navigator. "Models" stays the area, not the page title.
  // A task view under that destination keeps the destination name; the page's
  // own task row names the view.
  const destination = getSectionNavTabForPath('Models', pathname)
    || TABS.find((item) => item.id === activeTab);
  const DestinationIcon = NAV_PRESENTATION[destination?.to]?.icon || Cpu;

  return (
    <ModelsSectionLayout activeTab={activeTab}>
      <PageHeader icon={DestinationIcon} title={destination?.label || 'Models'} />

      <ModelsTabsHeader activeTab={activeTab} />

      <div className="flex-1 min-w-0 overflow-auto p-4">
        {/* Local boundary rather than the App-level one: a lazy tab must not blank
            the section header and tab bar while its chunk loads or throws. */}
        <TabbedSectionOutlet
          label={destination?.label || activeTab}
          resetKey={`${activeTab}:${recordId ?? ''}:${taskView ?? ''}:${params.assessmentKey ?? ''}`}
          fallback={<PageSkeleton header="none" label="Loading models section" cards={3} sidebar={false} />}
        >
          <TabContent view={recordId} taskView={taskView} assessmentKey={params.assessmentKey} />
        </TabbedSectionOutlet>
      </div>
    </ModelsSectionLayout>
  );
}
