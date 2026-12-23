import { useState, useEffect, useCallback, useRef } from 'react';
import { useNavigate } from '../lib/router/index.js';
import { useValidTab } from '../hooks/useValidTab';
import { useInstanceFeatures } from '../hooks/useInstanceFeatures.js';
import { filterNavByFeatures } from '../lib/navFeatures.js';
import { Dna, Palette, Link2, Lightbulb, ArrowRight, Target, Gauge } from '../components/icons';
import { getGenomeHealthCorrelations } from '../services/apiHealth.js';
import {
  getInsightThemes,
  getInsightNarrative,
  refreshInsightThemes,
  refreshInsightNarrative,
} from '../services/apiSystem.js';
import { useInsightGeneration } from '../components/insights/useInsightGeneration.js';
import InsightModelPicker, { useInsightModelChoice } from '../components/insights/InsightModelPicker.jsx';
import GenomeHealthTab from '../components/insights/GenomeHealthTab';
import TasteIdentityTab from '../components/insights/TasteIdentityTab';
import CrossDomainTab from '../components/insights/CrossDomainTab';
import GoalScorecardTab from '../components/insights/GoalScorecardTab';
import PortosMetricsTab from '../components/insights/PortosMetricsTab';
import ConfidenceBadge from '../components/insights/ConfidenceBadge';
import PageHeader from '../components/PageHeader';
import TabPills, { TabPanel } from '../components/ui/TabPills';
import ListLoadError from '../components/ui/ListLoadError';
import PageSkeleton from '../components/ui/PageSkeleton';
import { timeAgo } from '../lib/formatters';
import { getPageNavTabs } from '../../../server/lib/navManifest.js';
import { buildPageNavTabs } from '../lib/pageNavTabs.js';

// Icon per tab id. The manifest (`tabGroup: 'insights'`) owns id/label/order —
// this page owns only how each tab looks. Throws at import time on drift.
const TAB_PRESENTATION = {
  overview: { icon: Lightbulb },
  'genome-health': { icon: Dna },
  'taste-identity': { icon: Palette },
  'cross-domain': { icon: Link2 },
  'goal-scorecard': { icon: Target },
  'portos-metrics': { icon: Gauge },
};

export const TABS = buildPageNavTabs(getPageNavTabs('insights'), TAB_PRESENTATION, 'Insights');

export function OverviewTab({ genomeHealthEnabled = true }) {
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [genomeData, setGenomeData] = useState(null);
  const [themesData, setThemesData] = useState(null);
  const [narrativeData, setNarrativeData] = useState(null);
  // Per-read failure, kept apart from `available: false` so a failed read never
  // offers the generate/upload action that overwrites or duplicates stored content.
  const [errors, setErrors] = useState({});
  const readController = useRef(null);

  // Empty cards carry the action that produces their content, so the user never
  // has to go hunting for a control the copy names (#3787).
  const themesChoice = useInsightModelChoice();
  const narrativeChoice = useInsightModelChoice();
  const [generateThemes, generatingThemes] = useInsightGeneration(
    refreshInsightThemes,
    setThemesData,
    'Failed to generate identity themes',
    themesChoice
  );
  const [analyzePatterns, analyzing] = useInsightGeneration(
    refreshInsightNarrative,
    setNarrativeData,
    'Failed to analyze cross-domain patterns',
    narrativeChoice
  );

  const load = useCallback(() => {
    readController.current?.abort();
    const controller = new AbortController();
    readController.current = controller;
    setLoading(true);
    const options = { silent: true, signal: controller.signal };
    Promise.allSettled([
      genomeHealthEnabled ? getGenomeHealthCorrelations(options) : null,
      getInsightThemes(options),
      getInsightNarrative(options)
    ]).then(([genome, themes, narrative]) => {
      if (controller.signal.aborted) return;
      setGenomeData(genome.status === 'fulfilled' ? genome.value : null);
      setThemesData(themes.status === 'fulfilled' ? themes.value : null);
      setNarrativeData(narrative.status === 'fulfilled' ? narrative.value : null);
      const failure = (r) => (r.status === 'rejected' ? (r.reason ?? new Error('Request failed')) : null);
      setErrors({ genome: failure(genome), themes: failure(themes), narrative: failure(narrative) });
      setLoading(false);
    });
  }, [genomeHealthEnabled]);

  useEffect(() => {
    load();
    return () => readController.current?.abort();
  }, [load]);

  if (loading) {
    return (
      <PageSkeleton
        header="none"
        label="Loading insights overview"
        layout="grid"
        gridColsClass="lg:grid-cols-3"
        cards={3}
      />
    );
  }

  // Genome-Health card data
  const genomeAvailable = genomeData?.available;
  const markers = genomeAvailable ? genomeData.categories?.flatMap(category => category.markers) : undefined;
  const topMarker = markers?.find(marker => marker.status === 'major_concern')
    ?? markers?.find(marker => marker.status === 'concern');

  // Taste-Identity card data
  const themesAvailable = themesData?.available;
  const firstTheme = themesAvailable ? themesData.themes?.[0] : null;
  // A missing taste profile is a prerequisite the user fills elsewhere; only an
  // explicit `not_generated` means the profile is there and just needs themes.
  // Anything else — including a failed fetch, where `themesData` is null — routes
  // to the profile, which is harmless either way, rather than offering a generate
  // that would fail for a user with no profile.
  const needsTasteProfile = !themesAvailable && themesData?.reason !== 'not_generated';

  // Cross-Domain card data
  const narrativeAvailable = narrativeData?.available;
  const firstSentence = narrativeAvailable
    ? (narrativeData.text ?? '').split(/[.!?]/)[0]?.trim()
    : null;

  const cardErrors = { 'genome-health': errors.genome, 'taste-identity': errors.themes, 'cross-domain': errors.narrative };

  const cards = [
    {
      tabId: 'genome-health',
      label: 'Genome-Health',
      icon: Dna,
      iconColor: 'text-port-success',
      stat: genomeAvailable
        ? `${genomeData.totalMarkers} markers analyzed`
        : 'Upload genome to get started',
      topInsight: topMarker
        ? topMarker.name ?? topMarker.rsid
        : genomeAvailable
          ? 'All markers reviewed'
          : 'Upload a raw genome file to see which of your markers line up with your blood work.',
      badge: topMarker
        ? <ConfidenceBadge level={topMarker.confidence?.level ?? 'unknown'} label={topMarker.confidence?.label} />
        : null,
      sources: genomeData?.sources ?? [],
      action: genomeAvailable || errors.genome
        ? null
        : { label: 'Upload genome', onClick: () => navigate('/meatspace/genome') }
    },
    {
      tabId: 'taste-identity',
      label: 'Taste & Identity',
      icon: Palette,
      iconColor: 'text-port-warning',
      stat: themesAvailable
        ? `${themesData.themes?.length ?? 0} themes identified`
        : 'Not yet generated',
      topInsight: firstTheme
        ? firstTheme.title
        : themesAvailable
          ? 'Themes loaded'
          : needsTasteProfile
            ? 'Answer the taste questionnaire to surface the patterns connecting your aesthetics, media, food, and values.'
            : 'Turn your taste profile into named identity themes you can read across domains.',
      badge: firstTheme
        ? <ConfidenceBadge level={firstTheme.strength === 'tentative' ? 'weak' : firstTheme.strength ?? 'unknown'} label={firstTheme.strength} />
        : null,
      sources: [],
      action: themesAvailable || errors.themes
        ? null
        : needsTasteProfile
          ? { label: 'Complete taste profile', onClick: () => navigate('/digital-twin/taste') }
          : {
            label: generatingThemes ? 'Generating…' : 'Generate themes',
            onClick: generateThemes,
            disabled: generatingThemes,
            choice: themesChoice
          }
    },
    {
      tabId: 'cross-domain',
      label: 'Cross-Domain Patterns',
      icon: Link2,
      iconColor: 'text-port-accent',
      stat: narrativeAvailable
        ? `Last analyzed ${timeAgo(narrativeData.generatedAt)}`
        : 'Not yet generated',
      topInsight: firstSentence
        ? `${firstSentence}.`
        : 'Synthesize your genome, health, and taste data into one connected narrative.',
      badge: null,
      sources: [],
      action: narrativeAvailable || errors.narrative
        ? null
        : {
          label: analyzing ? 'Analyzing…' : 'Analyze now',
          onClick: analyzePatterns,
          disabled: analyzing,
          choice: narrativeChoice
        }
    }
  ];

  const visibleCards = genomeHealthEnabled ? cards : cards.filter(({ tabId }) => tabId !== 'genome-health');

  return (
    <div className="space-y-6">
      <p className="text-sm text-gray-500 max-w-2xl">
        Cross-domain insights surface patterns connecting your genome, health data, and personal identity. Each domain is analyzed independently and then synthesized into a unified narrative.
      </p>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        {visibleCards.map(({ tabId, label, icon: Icon, iconColor, stat, topInsight, badge, sources, action }) => (
          <div
            key={tabId}
            className="flex flex-col bg-port-card border border-port-border rounded-lg p-6 hover:border-port-accent/50 transition-all group"
          >
            {/* The summary is the drill-in target; the action below it is a
                separate control, so neither is nested inside the other. */}
            <button
              type="button"
              onClick={() => navigate(`/insights/${tabId}`)}
              className="text-left flex-1"
            >
              <div className="flex items-center justify-between mb-4">
                <div className="flex items-center gap-2">
                  <Icon size={20} className={iconColor} />
                  <span className="text-sm font-semibold text-white">{label}</span>
                </div>
                <ArrowRight size={16} className="text-gray-600 group-hover:text-port-accent transition-colors" />
              </div>

              <div className="text-xl font-bold text-white mb-1">{stat}</div>

              {/* A <span> rather than a <p>: only phrasing content is valid
                  inside the <button> this summary sits in. */}
              <span className="block text-xs text-gray-400 leading-relaxed line-clamp-2">{topInsight}</span>
            </button>

            {cardErrors[tabId] && (
              <ListLoadError what={label} error={cardErrors[tabId]} onRetry={load} className="mt-3" />
            )}

            <div className="flex items-center justify-between mt-3">
              {badge ?? <span />}
              {sources.length > 0 && (
                <div className="flex gap-1">
                  {sources.map((src, i) => (
                    <span key={i} className="text-[10px] text-gray-600 bg-gray-800 px-1.5 py-0.5 rounded">{src}</span>
                  ))}
                </div>
              )}
            </div>

            {action?.choice && (
              <div className="mt-3">
                <InsightModelPicker choice={action.choice} disabled={action.disabled} label={`${label} provider`} modelLabel={`${label} model`} />
              </div>
            )}

            {action && (
              <button
                type="button"
                onClick={action.onClick}
                disabled={action.disabled}
                className="mt-3 w-full port-btn port-btn-primary"
              >
                {action.label}
              </button>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

export default function Insights() {
  const navigate = useNavigate();
  const activeTab = useValidTab(TABS, 'overview');
  const { isFeatureEnabled } = useInstanceFeatures();
  const visibleTabs = filterNavByFeatures(TABS, isFeatureEnabled);
  const genomeHealthEnabled = visibleTabs.some(({ id }) => id === 'genome-health');

  const renderTabContent = () => {
    switch (activeTab) {
      case 'genome-health':
        return <GenomeHealthTab />;
      case 'taste-identity':
        return <TasteIdentityTab />;
      case 'cross-domain':
        return <CrossDomainTab />;
      case 'goal-scorecard':
        return <GoalScorecardTab />;
      case 'portos-metrics':
        return <PortosMetricsTab />;
      default:
        return <OverviewTab genomeHealthEnabled={genomeHealthEnabled} />;
    }
  };

  return (
    <div className="flex flex-col h-full">
      <PageHeader
        icon={Lightbulb}
        title="Insights"
        subtitle="Cross-Domain Intelligence"
      />

      <TabPills
        tabs={visibleTabs}
        activeTab={activeTab}
        onChange={(id) => navigate(`/insights/${id}`)}
        ariaLabel="Insights sections"
        controlsIdPrefix="insights-panel"
        mobileCompact
      />

      {/* Tab content */}
      <TabPanel prefix="insights-panel" tabId={activeTab} className="flex-1 overflow-auto p-6">
        {renderTabContent()}
      </TabPanel>
    </div>
  );
}
