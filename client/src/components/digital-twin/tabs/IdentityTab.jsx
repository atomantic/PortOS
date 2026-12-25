import ProgressBar from '../../ui/ProgressBar.jsx';
import { useState, useEffect, useCallback } from 'react';
import { useNavigate } from '../../../lib/router/index.js';
import {Fingerprint, Dna, Clock, Activity, Palette, Target,
  ChevronRight, Sun, Moon, Coffee, Zap,
  Heart, DollarSign, Lightbulb, Users, Flame, Link2,
  AlertTriangle, CheckCircle, Info} from '../../icons';
import BrailleSpinner from '../../BrailleSpinner';
import toast from '../../ui/Toast';
import ListLoadError from '../../ui/ListLoadError';
import { urgencyColor } from './urgencyColor';
import ChronotypeScheduleEditor from './ChronotypeScheduleEditor';
import {
  getIdentityStatus,
  getChronotype,
  getLongevity,
  getGoals,
  getCrossInsights,
  deriveChronotype,
  deriveLongevity,
} from '../../../services/apiGoals.js';
import { getTasteProfile } from '../../../services/apiDigitalTwin.js';

const SECTION_CONFIG = {
  genome: { label: 'Genome', icon: Dna, color: 'blue' },
  chronotype: { label: 'Chronotype', icon: Clock, color: 'purple' },
  longevity: { label: 'Longevity', icon: Activity, color: 'green' },
  aesthetics: { label: 'Aesthetics', icon: Palette, color: 'pink' },
  goals: { label: 'Goals', icon: Target, color: 'amber' }
};

const SECTION_STATUS = {
  active: { label: 'Active', done: true },
  pending: { label: 'Pending', dot: 'bg-port-warning' },
  unavailable: { label: 'Unavailable', dot: 'bg-port-text-muted' }
};

// Section status from getTasteProfile; any other status has not been started.
const TASTE_STATUS = {
  completed: { label: 'Completed', done: true },
  in_progress: { label: 'In progress', dot: 'bg-port-warning' }
};
const TASTE_NOT_STARTED = { label: 'Not started', dot: 'bg-port-text-muted' };

// A check, not only a color, tells a finished section from the others.
function StatusMark({ status }) {
  return (
    <>
      {status.done
        ? <CheckCircle className="w-3 h-3 shrink-0 text-port-success" aria-hidden="true" />
        : <span className={`w-2 h-2 shrink-0 rounded-full ${status.dot}`} aria-hidden="true" />}
      <span className="sr-only">{status.label}</span>
    </>
  );
}

const GOAL_CATEGORY_ICONS = {
  creative: Lightbulb,
  family: Users,
  health: Heart,
  financial: DollarSign,
  legacy: Flame,
  mastery: Target
};

function urgencyLabel(urgency) {
  if (urgency == null) return '';
  if (urgency >= 0.7) return 'Urgent';
  if (urgency >= 0.4) return 'Moderate';
  return 'Low';
}

const SEVERITY_CONFIG = {
  success: { icon: CheckCircle, color: 'text-port-success', border: 'border-port-success/30', bg: 'bg-port-success/10' },
  warning: { icon: AlertTriangle, color: 'text-port-warning', border: 'border-port-warning/30', bg: 'bg-port-warning/10' },
  info: { icon: Info, color: 'text-port-accent', border: 'border-port-accent/30', bg: 'bg-port-accent/10' }
};

const CATEGORY_LABELS = {
  health: 'Health',
  lifestyle: 'Lifestyle',
  productivity: 'Productivity',
  goals: 'Goals'
};

// One label per read in loadData's Promise.allSettled, in the same order.
const IDENTITY_READS = ['identity status', 'chronotype', 'longevity', 'taste profile', 'goals', 'cross-insights'];

// A card whose own read failed says so instead of its "not set up yet" copy.
function ReadFailedNote({ what }) {
  return <p className="text-sm text-port-error">Could not load {what}.</p>;
}

const hasMarkers = (...groups) => groups.some((markers) => Object.keys(markers || {}).length > 0);

// Records are created on first read, usually before any genome, and only this rebuilds them.
function GenomeUpdate({ used, busy, onUpdate }) {
  return (
    <div className="mt-3 space-y-2">
      {!used && <p className="text-sm text-port-text-muted">Your genome is not used here yet.</p>}
      <button
        onClick={onUpdate}
        disabled={busy}
        className="port-btn port-btn-tint text-xs px-3 py-1.5 rounded disabled:opacity-50"
      >
        {busy ? 'Updating...' : 'Update from genome'}
      </button>
    </div>
  );
}

export default function IdentityTab({ onRefresh }) {
  const navigate = useNavigate();
  const [loading, setLoading] = useState(true);
  const [identity, setIdentity] = useState(null);
  const [chronotype, setChronotype] = useState(null);
  const [longevity, setLongevity] = useState(null);
  const [taste, setTaste] = useState(null);
  const [goals, setGoals] = useState(null);
  const [crossInsights, setCrossInsights] = useState(null);
  const [derivingChronotype, setDerivingChronotype] = useState(false);
  const [derivingLongevity, setDerivingLongevity] = useState(false);
  // Labels from IDENTITY_READS whose last read rejected. A failed read must not
  // render as "not set up": the cards would claim 0/5 sections and offer setup.
  const [failedReads, setFailedReads] = useState([]);
  const [retrying, setRetrying] = useState(false);

  const loadData = useCallback(async () => {
    const reads = await Promise.allSettled([
      getIdentityStatus({ silent: true }),
      getChronotype({ silent: true }),
      getLongevity({ silent: true }),
      getTasteProfile({ silent: true }),
      getGoals({ silent: true }),
      getCrossInsights({ silent: true })
    ]);
    const [identityData, chronoData, longData, tasteData, goalsData, insightsData] = reads
      .map((read) => (read.status === 'fulfilled' ? read.value : null));
    setIdentity(identityData);
    setChronotype(chronoData);
    setLongevity(longData);
    setTaste(tasteData);
    setGoals(goalsData);
    setCrossInsights(insightsData);
    setFailedReads(IDENTITY_READS.filter((_, i) => reads[i].status === 'rejected'));
    setLoading(false);
  }, []);

  const retryLoad = async () => {
    setRetrying(true);
    await loadData();
    setRetrying(false);
  };

  useEffect(() => { loadData(); }, [loadData]);

  const handleDeriveChronotype = async () => {
    setDerivingChronotype(true);
    const updated = await deriveChronotype().catch(() => null);
    if (updated) toast.success('Chronotype updated');
    setDerivingChronotype(false);
    await loadData();
    onRefresh?.();
  };

  const handleDeriveLongevity = async () => {
    setDerivingLongevity(true);
    const updated = await deriveLongevity().catch(() => null);
    if (updated) toast.success('Longevity updated');
    setDerivingLongevity(false);
    await loadData();
    onRefresh?.();
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-20">
        <BrailleSpinner text="Loading" />
      </div>
    );
  }

  const sections = identity?.sections || {};
  const sectionKeys = ['genome', 'chronotype', 'longevity', 'aesthetics', 'goals'];
  const activeCount = sectionKeys.filter(k => sections[k]?.status === 'active').length;
  const percentage = Math.round((activeCount / sectionKeys.length) * 100);
  const readFailed = (what) => failedReads.includes(what);
  const genomeActive = sections.genome?.status === 'active';

  return (
    <div className="space-y-6">
      {failedReads.length > 0 && (
        <ListLoadError what={failedReads.join(', ')} onRetry={retryLoad} retrying={retrying} />
      )}

      {/* Completeness Header — derived from identity status, so a failed read has no count to show */}
      {!readFailed('identity status') && (
      <div className="bg-port-card border border-port-border rounded-lg p-4">
        <div className="flex items-center gap-3 mb-3">
          <Fingerprint className="w-5 h-5 text-port-accent" />
          <h2 className="font-medium text-white">Identity Completeness</h2>
          <span className="ml-auto text-sm text-gray-400">
            {activeCount}/{sectionKeys.length} sections active
          </span>
        </div>

        {/* Progress bar */}
        <ProgressBar
          percent={percentage}
          label="Active identity sections"
          role="meter"
          valueText={`${activeCount} of ${sectionKeys.length} sections active`}
          tone={percentage >= 80 ? 'success' : percentage >= 40 ? 'warning' : 'error'}
          track="border"
          size="md"
          className="mb-3"
        />

        {/* Status chips */}
        <div className="flex flex-wrap gap-2">
          {sectionKeys.map(key => {
            const section = sections[key];
            const config = SECTION_CONFIG[key];
            const status = section?.status || 'unavailable';
            const Icon = config.icon;
            return (
              <div
                key={key}
                className="flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-port-bg border border-port-border text-xs"
              >
                <Icon className="w-3 h-3 text-gray-400" />
                <span className="text-gray-300">{config.label}</span>
                <StatusMark status={SECTION_STATUS[status]} />
              </div>
            );
          })}
        </div>
      </div>
      )}

      {/* Summary Cards */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Genome Summary Card */}
        <div className="bg-port-card border border-port-border rounded-lg p-4">
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <Dna className="w-5 h-5 text-blue-400" />
              <h2 className="font-medium text-white">Genome</h2>
            </div>
            {sections.genome?.status && (
              <span className={`text-xs px-2 py-0.5 rounded-full ${
                sections.genome.status === 'active'
                  ? 'bg-port-success/20 text-port-success'
                  : 'bg-gray-500/20 text-gray-400'
              }`}>
                {sections.genome.status === 'active' ? 'Active' : 'Pending'}
              </span>
            )}
          </div>

          {sections.genome?.status === 'active' ? (
            <p className="text-sm text-gray-400">
              {sections.genome.markerCount} genetic markers loaded
            </p>
          ) : readFailed('identity status') ? (
            <ReadFailedNote what="genome status" />
          ) : (
            <p className="text-sm text-gray-500">
              Upload genome data to enable genetic analysis.
            </p>
          )}

          <button
            onClick={() => navigate('/meatspace/genome')}
            className="flex items-center gap-1 mt-3 text-sm text-port-accent hover:text-white transition-colors"
          >
            View Full Genome
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>

        {/* Chronotype Card */}
        <div className="bg-port-card border border-port-border rounded-lg p-4">
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <Clock className="w-5 h-5 text-purple-400" />
              <h2 className="font-medium text-white">Chronotype</h2>
            </div>
            {sections.chronotype?.status && (
              <span className={`text-xs px-2 py-0.5 rounded-full ${
                sections.chronotype.status === 'active'
                  ? 'bg-port-success/20 text-port-success'
                  : 'bg-port-warning/20 text-port-warning'
              }`}>
                {sections.chronotype.status === 'active' ? 'Active' : 'Pending'}
              </span>
            )}
          </div>

          {chronotype ? (
            <div className="space-y-3">
              <div className="flex items-center gap-2">
                {chronotype.type.toLowerCase().includes('evening') || chronotype.type.toLowerCase().includes('owl')
                  ? <Moon className="w-4 h-4 text-port-accent-2" />
                  : <Sun className="w-4 h-4 text-port-warning" />
                }
                <span className="text-white font-medium">{chronotype.type}</span>
                {chronotype.confidence != null && (
                  <span className="text-xs text-gray-500">
                    {Math.round(chronotype.confidence * 100)}% confidence
                  </span>
                )}
              </div>

              {chronotype.recommendations && (
                <div className="space-y-1">
                  {(chronotype.recommendations.peakFocusStart || chronotype.recommendations.peakFocusEnd) && (
                    <div className="flex items-center gap-2 text-xs text-gray-400">
                      <Zap className="w-3 h-3 text-yellow-400" />
                      Peak focus: {chronotype.recommendations.peakFocusStart}–{chronotype.recommendations.peakFocusEnd}
                    </div>
                  )}
                  {chronotype.recommendations.caffeineCutoff && (
                    <div className="flex items-center gap-2 text-xs text-gray-400">
                      <Coffee className="w-3 h-3 text-amber-400" />
                      Caffeine cutoff: {chronotype.recommendations.caffeineCutoff}
                    </div>
                  )}
                </div>
              )}

              {chronotype.geneticMarkers && Object.keys(chronotype.geneticMarkers).length > 0 && (
                <div className="flex flex-wrap gap-1">
                  {Object.entries(chronotype.geneticMarkers).slice(0, 5).map(([name, marker]) => (
                    <span
                      key={name}
                      className={`text-xs px-1.5 py-0.5 rounded ${
                        marker.signal < 0
                          ? 'bg-port-accent-2/20 text-port-accent-2'
                          : marker.signal > 0
                            ? 'bg-port-warning/20 text-port-warning'
                            : 'bg-gray-500/20 text-gray-400'
                      }`}
                    >
                      {name}: {marker.status}
                    </span>
                  ))}
                </div>
              )}
            </div>
          ) : (
            <ReadFailedNote what="chronotype" />
          )}
          {genomeActive && chronotype && (
            <GenomeUpdate
              used={hasMarkers(chronotype.geneticMarkers, chronotype.caffeineMarkers)}
              busy={derivingChronotype}
              onUpdate={handleDeriveChronotype}
            />
          )}
          {chronotype && (
            <div className="mt-3">
              <ChronotypeScheduleEditor
                chronotype={chronotype}
                onSaved={async (next) => { setChronotype(next); await loadData(); onRefresh?.(); }}
              />
            </div>
          )}
        </div>

        {/* Longevity Card */}
        <div className="bg-port-card border border-port-border rounded-lg p-4">
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <Activity className="w-5 h-5 text-green-400" />
              <h2 className="font-medium text-white">Longevity</h2>
            </div>
            {sections.longevity?.status && (
              <span className={`text-xs px-2 py-0.5 rounded-full ${
                sections.longevity.status === 'active'
                  ? 'bg-port-success/20 text-port-success'
                  : 'bg-port-warning/20 text-port-warning'
              }`}>
                {sections.longevity.status === 'active' ? 'Active' : 'Pending'}
              </span>
            )}
          </div>

          {longevity ? (
            <div className="space-y-3">
              <div className="grid grid-cols-3 gap-2">
                <div className="bg-port-bg rounded-lg p-2 text-center">
                  <div className="text-xl font-bold text-white">
                    {longevity.lifeExpectancy?.adjusted ?? '—'}
                  </div>
                  <div className="text-xs text-gray-500">Adjusted LE</div>
                </div>
                <div className="bg-port-bg rounded-lg p-2 text-center">
                  <div className="text-xl font-bold text-port-success">
                    {longevity.timeHorizons?.yearsRemaining ?? '—'}
                  </div>
                  <div className="text-xs text-gray-500">Years Left</div>
                </div>
                <div className="bg-port-bg rounded-lg p-2 text-center">
                  <div className="text-xl font-bold text-amber-400">
                    {longevity.timeHorizons?.percentLifeComplete != null
                      ? `${longevity.timeHorizons.percentLifeComplete}%`
                      : '—'}
                  </div>
                  <div className="text-xs text-gray-500">Complete</div>
                </div>
              </div>

              <div className="flex gap-3 text-xs text-gray-500">
                <span>
                  Longevity: {Object.keys(longevity.longevityMarkers || {}).length}/5
                </span>
                <span>
                  Cardio: {Object.keys(longevity.cardiovascularMarkers || {}).length}/6
                </span>
              </div>
            </div>
          ) : (
            <ReadFailedNote what="longevity" />
          )}
          {genomeActive && longevity && (
            <GenomeUpdate
              used={hasMarkers(longevity.longevityMarkers, longevity.cardiovascularMarkers)}
              busy={derivingLongevity}
              onUpdate={handleDeriveLongevity}
            />
          )}

          <button
            onClick={() => navigate('/goals/longevity')}
            className="flex items-center gap-1 mt-3 text-sm text-port-accent hover:text-port-text transition-colors"
          >
            View Longevity
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>

        {/* Aesthetic Taste Card */}
        <div className="bg-port-card border border-port-border rounded-lg p-4">
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <Palette className="w-5 h-5 text-pink-400" />
              <h2 className="font-medium text-white">Aesthetic Taste</h2>
            </div>
            {sections.aesthetics?.status && (
              <span className={`text-xs px-2 py-0.5 rounded-full ${
                sections.aesthetics.status === 'active'
                  ? 'bg-port-success/20 text-port-success'
                  : 'bg-port-warning/20 text-port-warning'
              }`}>
                {sections.aesthetics.status === 'active' ? 'Active' : 'Pending'}
              </span>
            )}
          </div>

          {taste ? (
            <div className="space-y-3">
              <p className="text-sm text-gray-400">
                {taste.completedCount ?? 0}/{taste.totalSections ?? 0} sections complete
                {taste.overallPercentage != null && ` (${Math.round(taste.overallPercentage)}%)`}
              </p>

              {taste.sections?.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {taste.sections.map(section => (
                    <div
                      key={section.id}
                      className="flex items-center gap-1 text-xs"
                      title={`${section.label}: ${section.progress.coreAnswered}/${section.progress.coreTotal}`}
                    >
                      <StatusMark status={TASTE_STATUS[section.status] ?? TASTE_NOT_STARTED} />
                      <span className="text-gray-400">{section.label}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ) : readFailed('taste profile') ? (
            <ReadFailedNote what="taste profile" />
          ) : (
            <p className="text-sm text-gray-500">
              Complete the taste questionnaire to map your aesthetic preferences.
            </p>
          )}

          <button
            onClick={() => navigate('/digital-twin/taste')}
            className="flex items-center gap-1 mt-3 text-sm text-port-accent hover:text-white transition-colors"
          >
            {readFailed('taste profile') ? 'Open Taste Questionnaire'
              : taste?.completedCount > 0 ? 'Continue Taste Questionnaire' : 'Start Taste Questionnaire'}
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>

        {/* Life Goals Card */}
        <div className="bg-port-card border border-port-border rounded-lg p-4 lg:col-span-2">
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <Target className="w-5 h-5 text-amber-400" />
              <h2 className="font-medium text-white">Life Goals</h2>
            </div>
            {sections.goals?.status && (
              <span className={`text-xs px-2 py-0.5 rounded-full ${
                sections.goals.status === 'active'
                  ? 'bg-port-success/20 text-port-success'
                  : 'bg-port-warning/20 text-port-warning'
              }`}>
                {sections.goals.status === 'active' ? 'Active' : 'Pending'}
              </span>
            )}
          </div>

          {(() => {
            const activeGoals = goals?.goals?.filter(g => g.status === 'active') || [];
            const topGoals = [...activeGoals]
              .sort((a, b) => (b.urgency ?? 0) - (a.urgency ?? 0))
              .slice(0, 3);

            return activeGoals.length > 0 ? (
              <div className="space-y-3">
                <p className="text-sm text-gray-400">
                  {activeGoals.length} active goal{activeGoals.length !== 1 ? 's' : ''}
                </p>
                <div className="space-y-2">
                  {topGoals.map(goal => {
                    const CatIcon = GOAL_CATEGORY_ICONS[goal.category] || Target;
                    return (
                      <div key={goal.id} className="flex items-center gap-3 bg-port-bg rounded-lg px-3 py-2">
                        <CatIcon className="w-4 h-4 text-gray-400 shrink-0" />
                        <span className="text-sm text-white truncate flex-1">{goal.title}</span>
                        {goal.urgency != null && (
                          <span className={`text-xs font-medium ${urgencyColor(goal.urgency)}`}>
                            {urgencyLabel(goal.urgency)}
                          </span>
                        )}
                      </div>
                    );
                  })}
                  {activeGoals.length > 3 && (
                    <p className="text-xs text-gray-500">
                      +{activeGoals.length - 3} more goal{activeGoals.length - 3 !== 1 ? 's' : ''}
                    </p>
                  )}
                </div>
              </div>
            ) : readFailed('goals') ? (
              <ReadFailedNote what="goals" />
            ) : (
              <p className="text-sm text-gray-500">
                No goals set yet. Add mortality-aware goals with urgency scoring.
              </p>
            );
          })()}

          <button
            onClick={() => navigate('/goals/list')}
            className="flex items-center gap-1 mt-3 text-sm text-port-accent hover:text-port-text transition-colors"
          >
            Manage Goals
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Cross-Insights Section */}
      {crossInsights?.insights?.length > 0 && (
        <div className="bg-port-card border border-port-border rounded-lg p-4">
          <div className="flex items-center gap-2 mb-4">
            <Link2 className="w-5 h-5 text-port-accent" />
            <h2 className="font-medium text-white">Cross-Domain Insights</h2>
            <span className="text-xs text-gray-500 ml-auto">
              {crossInsights.insights.length} insight{crossInsights.insights.length !== 1 ? 's' : ''}
            </span>
          </div>

          <div className="space-y-3">
            {crossInsights.insights.map(insight => {
              const config = SEVERITY_CONFIG[insight.severity] || SEVERITY_CONFIG.info;
              const SeverityIcon = config.icon;
              return (
                <div
                  key={insight.id}
                  className={`flex gap-3 p-3 rounded-lg border ${config.border} ${config.bg}`}
                >
                  <SeverityIcon className={`w-4 h-4 shrink-0 mt-0.5 ${config.color}`} />
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 mb-1">
                      <span className="text-sm font-medium text-white">{insight.title}</span>
                      <span className="text-[10px] text-gray-500 bg-port-bg px-1.5 py-0.5 rounded">
                        {CATEGORY_LABELS[insight.category] || insight.category}
                      </span>
                    </div>
                    <p className="text-xs text-gray-400 leading-relaxed">{insight.text}</p>
                    {insight.sources?.length > 0 && (
                      <div className="flex gap-1 mt-2">
                        {insight.sources.map(src => (
                          <span key={src} className="text-[10px] text-gray-600 bg-port-bg px-1.5 py-0.5 rounded">
                            {src}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          <button
            onClick={() => navigate('/insights/cross-domain')}
            className="flex items-center gap-1 mt-4 text-sm text-port-accent hover:text-white transition-colors"
          >
            View Full Insights
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>
      )}
    </div>
  );
}
