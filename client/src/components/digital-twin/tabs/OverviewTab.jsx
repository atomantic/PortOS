import ProgressBar from '../../ui/ProgressBar.jsx';
import { useState, useEffect, useMemo, useCallback } from 'react';
import { useSocketEvent } from '../../../hooks/useSocketEvent';
import { Link, useNavigate } from '../../../lib/router/index.js';
import {
  Heart,
  FileText,
  CheckCircle,
  Sparkles,
  Download,
  Play,
  Settings,
  AlertTriangle,
  Target,
  RefreshCw,
  ChevronRight
} from '../../icons';
import {
  getDigitalTwinTraits,
  getDigitalTwinConfidence,
  getDigitalTwinGaps,
  getDigitalTwinCompleteness,
  detectDigitalTwinContradictions,
  updateDigitalTwinSettings,
} from '../../../services/apiDigitalTwin.js';
import toast from '../../ui/Toast';
import ListLoadError from '../../ui/ListLoadError';
import useProviderList from '../../../hooks/useProviderList';
import useSwapFocus from '../../../hooks/useSwapFocus.js';
import { FormField } from '../../ui/FormField';
import TwinProviderPicker from '../TwinProviderPicker.jsx';
import { modelOrProviderDefault, startingSelection } from '../../../lib/providers/providerModels.js';

import {
  DOCUMENT_CATEGORIES,
  enrichGapPath,
  getHealthColor,
  getHealthLabel,
  RUN_PARAM
} from '../constants';
import { plural, timeAgo } from '../../../lib/formatters';
import SoulWizard from '../SoulWizard';
import PersonalityMap from '../PersonalityMap';
import TwinContextChip from '../TwinContextChip';
import RunAgainAlert from '../RunAgainAlert';
import ConfidenceGauge from '../ConfidenceGauge';
import GapRecommendations from '../GapRecommendations';
import NextActionBanner from '../NextActionBanner';

// Contradiction severity: card tint plus a visible text label.
const CONTRADICTION_SEVERITY = {
  high: { label: 'High', card: 'bg-port-error/10 border-port-error/30', pill: 'bg-port-error/20 text-port-error' },
  medium: { label: 'Medium', card: 'bg-port-warning/10 border-port-warning/30', pill: 'bg-port-warning/20 text-port-warning' },
  low: { label: 'Low', card: 'bg-port-accent/10 border-port-accent/30', pill: 'bg-port-accent/20 text-port-accent' }
};

export default function OverviewTab({ status, settings, onRefresh, onSettingsChange }) {
  const navigate = useNavigate();
  const [showSettings, setShowSettings] = useState(false);
  const settingsButtonRef = useSwapFocus(showSettings);
  const [settingsForm, setSettingsForm] = useState(settings || {});
  const [saving, setSaving] = useState(false);
  const [completeness, setCompleteness] = useState(null);
  const [completenessError, setCompletenessError] = useState(null);
  const [loadingCompleteness, setLoadingCompleteness] = useState(false);
  const [showValidation, setShowValidation] = useState(false);
  const [contradictions, setContradictions] = useState(null);
  // A failed check reports here and leaves the last findings on screen.
  const [contradictionsError, setContradictionsError] = useState(null);
  const checkRef = useSwapFocus(Boolean(contradictionsError));
  const [checkingContradictions, setCheckingContradictions] = useState(false);
  const providerList = useProviderList();
  const providers = useMemo(() => providerList.items.filter(p => p.enabled), [providerList.items]);
  // Until the user picks one, default to the first enabled provider.
  const [pickedProvider, setSelectedProvider] = useState(null);
  const selectedProvider = pickedProvider ?? startingSelection(providers);
  const [showWizard, setShowWizard] = useState(false);
  // Undefined until read, so nothing below takes "not loaded" for "never measured" or "no gaps".
  const [traits, setTraits] = useState();
  const [confidence, setConfidence] = useState();
  const [gaps, setGaps] = useState();
  // A failed insights read keeps whatever loaded before and surfaces a Retry
  // instead of rendering as an empty personality map / no gaps.
  const [insightsError, setInsightsError] = useState(null);

  useEffect(() => {
    if (!showSettings) setSettingsForm(settings || {});
  }, [settings, showSettings]);

  useEffect(() => {
    loadCompleteness();
    loadTraitsAndConfidence();
  }, []);

  // A sync or background analysis changes completeness, traits and gaps; re-read
  // without flashing the loading state, keeping what is on screen if the read fails.
  const refreshInsights = useCallback(() => {
    loadCompleteness({ background: true });
    loadTraitsAndConfidence();
  }, []);
  useSocketEvent('digital-twin:changed', refreshInsights, { reconcile: refreshInsights });

  const loadTraitsAndConfidence = async () => {
    setInsightsError(null);
    const [traitsRes, confidenceRes, gapsRes] = await Promise.allSettled([
      getDigitalTwinTraits({ silent: true }),
      getDigitalTwinConfidence({ silent: true }),
      getDigitalTwinGaps({ silent: true })
    ]);
    if (traitsRes.status === 'fulfilled') setTraits(traitsRes.value.traits);
    if (confidenceRes.status === 'fulfilled') setConfidence(confidenceRes.value.confidence);
    if (gapsRes.status === 'fulfilled') setGaps(gapsRes.value.gaps || []);
    const failed = [traitsRes, confidenceRes, gapsRes].find(r => r.status === 'rejected');
    if (failed) setInsightsError(failed.reason instanceof Error ? failed.reason : new Error('Request failed'));
  };

  const loadCompleteness = async ({ background = false } = {}) => {
    if (!background) setLoadingCompleteness(true);
    setCompletenessError(null);
    try {
      setCompleteness(await getDigitalTwinCompleteness({ silent: true }));
    } catch (err) {
      if (!background) setCompleteness(null);
      setCompletenessError(err);
    }
    if (!background) setLoadingCompleteness(false);
  };

  const checkContradictions = async () => {
    if (!selectedProvider) {
      toast.error('Select a provider first');
      return;
    }
    setCheckingContradictions(true);
    setContradictionsError(null);
    // silent: the failure is surfaced inline below (contradictionsError), so
    // letting request() toast as well would double-report the same error.
    const result = await detectDigitalTwinContradictions(
      selectedProvider.providerId,
      selectedProvider.model,
      { silent: true }
    ).catch(e => ({ error: e.message }));
    if (result?.error) setContradictionsError(result.error);
    else setContradictions(result);
    setCheckingContradictions(false);
  };

  let contradictionStatus = '';
  if (contradictions && !checkingContradictions && !contradictionsError) {
    const count = contradictions.issues?.length;
    contradictionStatus = count === undefined ? contradictions.message : count === 0 ? 'No contradictions detected' : `${plural(count, 'contradiction')} found`;
  }

  // Every install ships with the behavioral tests, so they do not count as a twin.
  const isEmpty = !status || status.documentCount === (status.documentsByCategory?.behavioral ?? 0);
  let view = 'ready';
  if (isEmpty) view = showWizard ? 'wizard' : 'empty';
  // The keys below keep React from reusing one view's focused group for the next view.
  const viewRef = useSwapFocus(view);
  const maxContextTokens = settingsForm.maxContextTokens ?? 4000;
  const tokens = Number(maxContextTokens);
  const validTokens = Number.isInteger(tokens) && tokens >= 1000 && tokens <= 100000;

  const handleSaveSettings = async () => {
    if (!validTokens) return;
    setSaving(true);
    // request() owns the failure toast, but the spinner must clear either way:
    // an uncaught rejection here left `saving` true, stranding the button
    // permanently disabled on "Saving..." with no way to retry.
    // Only the fields of this panel: the form also holds the persona that was active when it opened.
    const payload = { includePrivacyContext: settingsForm.includePrivacyContext, maxContextTokens: tokens };
    const ok = await updateDigitalTwinSettings(payload).then(saved => {
      onSettingsChange?.(saved);
      return true;
    }).catch(() => false);
    setSaving(false);
    if (!ok) return;
    toast.success('Settings updated');
    setShowSettings(false);
    onRefresh();
  };

  if (isEmpty) {
    if (showWizard) {
      return (
        <div key="wizard" ref={viewRef} role="group" aria-label="Soul wizard" className="max-w-2xl mx-auto p-8">
          <SoulWizard
            onComplete={() => {
              setShowWizard(false);
              onRefresh();
            }}
            onCancel={() => setShowWizard(false)}
          />
        </div>
      );
    }

    return (
      <div key="empty" className="flex flex-col items-center justify-center min-h-full max-w-2xl mx-auto text-center p-8">
        <Heart className="w-16 h-16 text-pink-500 mb-6" />
        <h2 className="text-2xl font-bold text-white mb-4">Create Your Digital Twin</h2>
        <p className="text-gray-400 mb-8">
          A soul document is a comprehensive identity scaffold that defines who you are -
          your values, preferences, communication style, and cognitive patterns.
          When loaded into an LLM, it creates a digital twin that thinks and responds like you.
        </p>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 w-full mb-8">
          <div className="p-4 bg-port-card rounded-lg border border-port-border">
            <FileText className="w-8 h-8 text-port-accent-2 mb-3" />
            <h3 className="font-semibold text-white mb-2">Core Identity</h3>
            <p className="text-sm text-gray-400">Define your values, philosophy, and worldview</p>
          </div>
          <div className="p-4 bg-port-card rounded-lg border border-port-border">
            <Sparkles className="w-8 h-8 text-port-warning mb-3" />
            <h3 className="font-semibold text-white mb-2">Enrichment</h3>
            <p className="text-sm text-gray-400">Answer questions to expand your profile</p>
          </div>
          <div className="p-4 bg-port-card rounded-lg border border-port-border">
            <CheckCircle className="w-8 h-8 text-port-success mb-3" />
            <h3 className="font-semibold text-white mb-2">Testing</h3>
            <p className="text-sm text-gray-400">Verify alignment across different models</p>
          </div>
        </div>

        <div className="flex flex-col sm:flex-row gap-3 sm:gap-4">
          <button
            ref={viewRef}
            onClick={() => setShowWizard(true)}
            className="port-btn port-btn-primary min-h-[44px] px-6 py-3"
          >
            Start Wizard
          </button>
          <button
            onClick={() => navigate('/digital-twin/enrich')}
            className="px-6 py-3 min-h-[44px] bg-port-card text-white rounded-lg font-medium border border-port-border hover:bg-port-border transition-colors"
          >
            Start Enrichment
          </button>
          <button
            onClick={() => navigate('/digital-twin/documents')}
            className="px-6 py-3 min-h-[44px] bg-port-card text-white rounded-lg font-medium border border-port-border hover:bg-port-border transition-colors"
          >
            Create Document
          </button>
        </div>
      </div>
    );
  }

  const handleBannerRefresh = () => {
    loadTraitsAndConfidence();
    onRefresh();
  };

  // The details panel only exists once completeness has loaded, so the
  // toggle's expanded state follows the panel rather than the raw click state.
  const validationPanelOpen = showValidation && !loadingCompleteness && !!completeness;

  return (
    <div key="ready" ref={viewRef} role="group" aria-label="Overview" className="space-y-6">
      {/* Next Action Banner */}
      {traits !== undefined && gaps && (
        <NextActionBanner
          gaps={gaps}
          status={status}
          traits={traits}
          onRefresh={handleBannerRefresh}
        />
      )}

      {/* Health Score Card */}
      <div className="bg-port-card rounded-lg border border-port-border p-6">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-semibold text-white">Soul Health</h2>
          <button
            ref={settingsButtonRef}
            type="button"
            onClick={() => setShowSettings(!showSettings)}
            aria-expanded={showSettings}
            aria-controls={showSettings ? 'soul-health-settings' : undefined}
            className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-2 min-h-[40px] min-w-[40px] flex items-center justify-center text-gray-400 hover:text-white transition-colors"
            title="Settings" aria-label="Settings"
          >
            <Settings size={20} />
          </button>
        </div>

        <div className="flex flex-col sm:flex-row items-center gap-6">
          <div className="relative w-28 h-28 sm:w-32 sm:h-32 shrink-0">
            <svg className="w-full h-full transform -rotate-90" viewBox="0 0 128 128">
              <circle
                cx="64"
                cy="64"
                r="56"
                stroke="currentColor"
                strokeOpacity="0.2"
                strokeWidth="8"
                fill="none"
                className="text-port-text-muted"
              />
              <circle
                cx="64"
                cy="64"
                r="56"
                stroke="currentColor"
                strokeWidth="8"
                fill="none"
                strokeDasharray={`${status.healthScore * 3.52} 352`}
                strokeLinecap="round"
                className={getHealthColor(status.healthScore)}
              />
            </svg>
            <div className="absolute inset-0 flex flex-col items-center justify-center">
              <span className={`text-2xl sm:text-3xl font-bold ${getHealthColor(status.healthScore)}`}>
                {status.healthScore}%
              </span>
              <span className="text-xs text-gray-500">
                {getHealthLabel(status.healthScore)}
              </span>
            </div>
          </div>

          <div className="flex-1 grid grid-cols-3 gap-2 sm:gap-4 w-full">
            <div className="text-center sm:text-left">
              <div className="text-xl sm:text-2xl font-bold text-white">{status.enabledDocuments}</div>
              <div className="text-xs sm:text-sm text-gray-500">Active Docs</div>
            </div>
            <div className="text-center sm:text-left">
              <div className="text-xl sm:text-2xl font-bold text-white">
                {status.enrichmentProgress?.completedCategories || 0}/{status.enrichmentProgress?.totalCategories || 10}
              </div>
              <div className="text-xs sm:text-sm text-gray-500">Enriched</div>
            </div>
            <div className="text-center sm:text-left">
              <div className="text-xl sm:text-2xl font-bold text-white">
                {status.lastTestRun ? `${Math.round(status.lastTestRun.score * 100)}%` : '—'}
              </div>
              <div className="text-xs sm:text-sm text-gray-500">Test Score</div>
            </div>
          </div>
        </div>

        {/* Settings Panel */}
        {showSettings && (
          <div id="soul-health-settings" className="mt-6 pt-6 border-t border-port-border">
            <h3 className="text-sm font-medium text-gray-400 mb-4">Settings</h3>
            <div className="space-y-4">
              <label className="flex items-start gap-3">
                <input
                  type="checkbox"
                  checked={settingsForm.includePrivacyContext || false}
                  onChange={(e) => setSettingsForm({ ...settingsForm, includePrivacyContext: e.target.checked })}
                  className="w-4 h-4 mt-1 rounded border-port-border bg-port-bg text-port-accent focus:ring-port-accent"
                />
                <span className="text-port-text">
                  Inject Privacy Vault identity facts
                  <span className="block text-xs text-port-text-muted mt-0.5">
                    Adds vault records you marked &ldquo;share with twin&rdquo; (legal name, contact
                    details, addresses) plus a one-line org summary to Chief of Staff tasks with <strong>Include Digital
                    Twin</strong> on. The provider that runs the task receives them. Nothing else gets them, so Ask
                    does not know them. Decrypted only at injection time, never cached. Off by default — sharing PII is
                    opt-in per-field <em>and</em> globally here.
                  </span>
                </span>
              </label>
              <FormField
                labelClassName="block text-sm text-gray-400 mb-2"
                label="Max context tokens"
                hint={!validTokens && <span className="text-red-400">Enter a whole number in the range 1,000–100,000.</span>}
              >
                <input
                  type="number"
                  min={1000}
                  max={100000}
                  value={maxContextTokens}
                  aria-invalid={!validTokens}
                  onChange={(e) => setSettingsForm({ ...settingsForm, maxContextTokens: e.target.value })}
                  className="w-32 px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white"
                />
              </FormField>
              <button
                onClick={handleSaveSettings}
                disabled={saving || !validTokens}
                className="port-btn port-btn-primary"
              >
                {saving ? 'Saving...' : 'Save Settings'}
              </button>
            </div>
          </div>
        )}
      </div>

      {insightsError && (
        <ListLoadError what="personality traits, confidence and gaps" error={insightsError} onRetry={loadTraitsAndConfidence} />
      )}

      {/* Personality Traits & Confidence - New Phase 1 & 2 Components */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 empty:hidden">
        {traits !== undefined && (
          <PersonalityMap
            traits={traits}
            confidence={confidence}
            providers={providers}
            onAnalyze={loadTraitsAndConfidence}
          />
        )}
        {confidence !== undefined && (
          <ConfidenceGauge
            confidence={confidence}
            providers={providers}
            providerList={providerList}
            onRecalculate={loadTraitsAndConfidence}
          />
        )}
      </div>

      {/* Gap Recommendations */}
      {gaps?.length > 0 && (
        <GapRecommendations gaps={gaps} maxDisplay={3} />
      )}

      {/* Completeness Score */}
      <div className="bg-port-card rounded-lg border border-port-border p-6">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-semibold text-white flex items-center gap-2">
            <Target size={20} />
            Completeness
          </h2>
          <button
            type="button"
            onClick={() => setShowValidation(!showValidation)}
            disabled={loadingCompleteness || !completeness}
            aria-expanded={validationPanelOpen}
            aria-controls={validationPanelOpen ? 'completeness-missing-sections' : undefined}
            className="text-sm text-port-accent hover:text-white transition-colors disabled:opacity-50 disabled:hover:text-port-accent"
          >
            {validationPanelOpen ? 'Hide Details' : 'Show Details'}
          </button>
        </div>

        {/* Stays mounted so the loading transition is announced; a live region
            inserted already holding its text may be skipped by screen readers. */}
        <p role="status" className="sr-only">
          {loadingCompleteness ? 'Analyzing completeness…' : ''}
        </p>
        {loadingCompleteness ? (
          <div aria-hidden="true" className="flex items-center gap-2 text-gray-400">
            <RefreshCw className="w-4 h-4 animate-spin" />
            Analyzing...
          </div>
        ) : completeness ? (
          <div>
            <div className="flex items-center gap-4 mb-4">
              <div className={`text-3xl font-bold ${
                completeness.score >= 80 ? 'text-port-success' :
                completeness.score >= 50 ? 'text-port-warning' : 'text-port-error'
              }`}>
                {completeness.score}%
              </div>
              <div>
                <div className="text-white">{completeness.found}/{completeness.total} sections covered</div>
                <div className="text-sm text-gray-500">
                  {completeness.missing.length === 0 ? 'All core sections present' : `${completeness.missing.length} sections missing`}
                </div>
              </div>
            </div>

            {/* Progress bar */}
            <ProgressBar
              percent={completeness.score}
              label="Digital twin completeness score"
              role="meter"
              valueText={`${completeness.score}%`}
              tone={completeness.score >= 80 ? 'success' : completeness.score >= 50 ? 'warning' : 'error'}
              track="border"
              size="md"
              className="mb-4"
            />

            {validationPanelOpen && (
              <div id="completeness-missing-sections" className="space-y-3 mt-4 pt-4 border-t border-port-border">
                <h3 className="text-sm font-medium text-gray-400">Missing Sections</h3>
                {completeness.missing.length === 0 && (
                  <p className="text-sm text-gray-500">None — every core section is present.</p>
                )}
                {completeness.missing.map(section => (
                  <div
                    key={section.id}
                    className="p-3 bg-port-bg rounded-lg border border-port-border"
                  >
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className="font-medium text-port-text">{section.label}</div>
                        <div className="text-sm text-port-text-muted">{section.description}</div>
                        {!section.enrichmentCategory && <div className="text-sm text-port-text-muted">{section.suggestion}.</div>}
                      </div>
                      {!section.enrichmentCategory ? (
                        <Link to="/digital-twin/documents" className="shrink-0 text-sm text-port-accent hover:underline">Open Documents</Link>
                      ) : (
                        <button
                          aria-label={`Add via Enrich: ${section.label}`}
                          onClick={() => navigate(`/digital-twin/enrich?category=${section.enrichmentCategory}`)}
                          className="flex items-center gap-1 text-sm text-port-accent hover:text-white"
                        >
                          Add via Enrich
                          <ChevronRight size={14} />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : completenessError ? (
          <ListLoadError what="completeness analysis" error={completenessError} onRetry={loadCompleteness} />
        ) : (
          <div className="text-gray-500">No completeness data yet</div>
        )}
      </div>

      {/* Contradiction Detection */}
      <div className="bg-port-card rounded-lg border border-port-border p-6">
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-semibold text-white flex items-center gap-2">
            <AlertTriangle size={20} />
            Consistency Check
          </h2>
        </div>

        <p className="text-sm text-gray-400 mb-4">
          Use AI to detect contradictions or inconsistencies between your soul documents.
        </p>

        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 sm:gap-4 mb-4">
          {providerList.state === 'error' ? (
            <ListLoadError className="flex-1 min-w-0" what="AI providers" error={providerList.error} onRetry={providerList.retry} />
          ) : (
            <TwinProviderPicker
              compact
              className="flex-1 min-w-0"
              providers={providers}
              selected={selectedProvider}
              onChange={setSelectedProvider}
            />
          )}

          <button
            ref={checkRef}
            onClick={checkContradictions}
            disabled={checkingContradictions}
            className="port-btn port-btn-primary min-h-[44px] flex gap-2 py-3"
          >
            {checkingContradictions ? (
              <>
                <RefreshCw className="w-4 h-4 animate-spin" />
                Analyzing...
              </>
            ) : (
              'Check for Contradictions'
            )}
          </button>
        </div>

        <p role="status" className="sr-only">{contradictionStatus}</p>
        {contradictionsError && (
          <RunAgainAlert onRun={checkContradictions}>
            {contradictionsError}{contradictions?.issues ? ' Below are the previous findings.' : ''}
          </RunAgainAlert>
        )}

        {contradictions && (
          <div className="mt-4 pt-4 border-t border-port-border">
            <div className="mb-3 space-y-1">
              <TwinContextChip context={contradictions.context} />
              {contradictions.message && <div className="text-sm text-port-warning">{contradictions.message}</div>}
            </div>
            {contradictions.issues && (
              <div className="space-y-3">
                {contradictions.issues.length === 0 && (
                  <div className="flex items-center gap-2 text-port-success">
                    <CheckCircle size={18} />
                    No contradictions detected
                  </div>
                )}
                {contradictions.summary && <div className="text-sm text-gray-400">{contradictions.summary}</div>}
                {contradictions.issues.map((issue, i) => {
                  // issue.severity is model output: own keys only, so 'constructor' etc. fall back.
                  const severity = Object.hasOwn(CONTRADICTION_SEVERITY, issue.severity)
                    ? CONTRADICTION_SEVERITY[issue.severity]
                    : CONTRADICTION_SEVERITY.low;
                  return (
                    <div
                      key={i}
                      className={`p-3 rounded-lg border ${severity.card}`}
                    >
                      <div className="flex flex-wrap items-center gap-2 font-medium text-white mb-1">
                        {/* Visible text, so severity isn't conveyed by color alone (WCAG 1.4.1). */}
                        <span className={`px-2 py-0.5 rounded text-xs font-medium ${severity.pill}`}>
                          {severity.label}<span className="sr-only"> severity</span>
                        </span>
                        <span className="min-w-0">{issue.docs?.join(' & ')}</span>
                      </div>
                      <div className="text-sm text-gray-300 mb-2">{issue.explanation}</div>
                      {issue.suggestion && (
                        <div className="text-sm text-gray-400">
                          Suggestion: {issue.suggestion}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Document Categories */}
      <div className="bg-port-card rounded-lg border border-port-border p-4 sm:p-6">
        <h2 className="text-lg font-semibold text-white mb-4">Documents by Category</h2>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 sm:gap-4">
          {/* The server names the categories, so one it did not count gets no tile instead of a 0. */}
          {Object.entries(status.documentsByCategory ?? {}).map(([key, count]) => {
            const config = DOCUMENT_CATEGORIES[key] ?? { label: key, color: 'border-port-border', icon: FileText };
            const Icon = config.icon;
            return (
              <Link
                key={key}
                to="/digital-twin/documents"
                aria-label={`${config.label}: ${count} ${count === 1 ? 'document' : 'documents'}`}
                className={`block p-4 rounded-lg border ${config.color} hover:opacity-80 transition-opacity`}
              >
                <div className="flex items-center gap-2 mb-2">
                  <Icon size={16} />
                  <span className="font-medium">{config.label}</span>
                </div>
                <div className="text-2xl font-bold">{count}</div>
              </Link>
            );
          })}
        </div>
      </div>

      {/* Quick Actions */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 sm:gap-4">
        <button
          onClick={() => navigate('/digital-twin/test')}
          className="flex items-center gap-3 sm:gap-4 p-4 min-h-[72px] bg-port-card rounded-lg border border-port-border hover:border-port-accent transition-colors"
        >
          <div className="p-2.5 sm:p-3 rounded-lg bg-port-success/20 shrink-0">
            <Play className="w-5 h-5 sm:w-6 sm:h-6 text-port-success" />
          </div>
          <div className="text-left min-w-0">
            <div className="font-medium text-white">Run Tests</div>
            <div className="text-sm text-gray-500 truncate">
              {status.lastTestRun
                ? `Last: ${timeAgo(status.lastTestRun.timestamp)}`
                : 'Test behavioral alignment'}
            </div>
          </div>
        </button>

        <button
          onClick={() => navigate(gaps?.[0] ? enrichGapPath(gaps[0]) : '/digital-twin/enrich')}
          className="flex items-center gap-3 sm:gap-4 p-4 min-h-[72px] bg-port-card rounded-lg border border-port-border hover:border-port-accent transition-colors"
        >
          <div className="p-2.5 sm:p-3 rounded-lg bg-port-warning/20 shrink-0">
            <Sparkles className="w-5 h-5 sm:w-6 sm:h-6 text-port-warning" />
          </div>
          <div className="text-left min-w-0">
            <div className="font-medium text-white">Enrich Soul</div>
            <div className="text-sm text-gray-500 truncate">
              {status.enrichmentProgress?.completedCategories || 0} categories complete
            </div>
          </div>
        </button>

        <button
          onClick={() => navigate('/digital-twin/export')}
          className="flex items-center gap-3 sm:gap-4 p-4 min-h-[72px] bg-port-card rounded-lg border border-port-border hover:border-port-accent transition-colors"
        >
          <div className="p-2.5 sm:p-3 rounded-lg bg-port-accent/20 shrink-0">
            <Download className="w-5 h-5 sm:w-6 sm:h-6 text-port-accent" />
          </div>
          <div className="text-left min-w-0">
            <div className="font-medium text-port-text">Export &amp; Archive</div>
            <div className="text-sm text-port-text-muted truncate">Prompts, legacy bundle &amp; snapshots</div>
          </div>
        </button>
      </div>

      {/* Last Test Result */}
      {status.lastTestRun && (
        <div className="bg-port-card rounded-lg border border-port-border p-4 sm:p-6">
          <h2 className="text-lg font-semibold text-white mb-4">Latest Test Run</h2>
          <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
            <div className="flex items-center gap-4">
              <div className={`text-2xl sm:text-3xl font-bold ${
                status.lastTestRun.score >= 0.8 ? 'text-port-success' :
                status.lastTestRun.score >= 0.5 ? 'text-port-warning' : 'text-port-error'
              }`}>
                {Math.round(status.lastTestRun.score * 100)}%
              </div>
              <div>
                <div className="text-white font-medium">
                  {status.lastTestRun.passed}/{status.lastTestRun.total} tests passed
                  {status.lastTestRun.notScored > 0 && `, ${status.lastTestRun.notScored} not scored`}
                </div>
                <div className="text-xs sm:text-sm text-gray-500">
                  Model: {modelOrProviderDefault(status.lastTestRun.model)} • {timeAgo(status.lastTestRun.timestamp)}
                </div>
              </div>
            </div>
            <button
              onClick={() => navigate(`/digital-twin/test?${RUN_PARAM}=${encodeURIComponent(status.lastTestRun.runId)}`)}
              className="px-3 py-1.5 text-sm text-port-accent hover:text-white transition-colors"
            >
              View Details
            </button>
          </div>
        </div>
      )}

      {/* CoS integration */}
      <div className="bg-port-card rounded-lg border border-port-border p-4">
        <p className="text-sm text-gray-400">
          Chief of Staff agents receive these documents only when a task opts in with <span className="text-white">Include Digital Twin</span> in the task form.
        </p>
      </div>
    </div>
  );
}
