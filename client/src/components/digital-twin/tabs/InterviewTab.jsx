import ProgressBar from '../../ui/ProgressBar.jsx';
import TwinContextChip from '../TwinContextChip';
import { useState, useEffect, useCallback } from 'react';
import { useNavigate } from '../../../lib/router/index.js';
import {
  ClipboardPaste,
  RefreshCw,
  BarChart3,
  ArrowRight,
  CheckCircle,
  Target,
  Sparkles
} from '../../icons';
import {
  getDigitalTwinGaps,
  getDigitalTwinEnrichProgress,
  analyzeAssessment,
} from '../../../services/apiDigitalTwin.js';
import toast from '../../ui/Toast';
import ListLoadError from '../../ui/ListLoadError';
import useListResource from '../../../hooks/useListResource';
import useDraftExit from '../../../hooks/useDraftExit.js';
import useSwapFocus from '../../../hooks/useSwapFocus.js';
import useDefaultModel, { defaultModelSelection } from '../../../hooks/useDefaultModel';
import { pickedSelection } from '../../../lib/providers/providerModels';
import { DefaultModelRunsOn } from '../../models/DefaultModelWidget';
import InterviewAnalysisCard from '../InterviewAnalysisCard';
import SuggestedDocuments, { SuggestedDocumentsExit } from '../SuggestedDocuments';
import { ENRICHMENT_CATEGORIES, enrichGapPath } from '../constants';
import { formatCount } from '../../../lib/formatters';
import { MAX_ANALYSIS_INPUT_CHARS } from '../../../../../server/lib/digitalTwin/inputLimits.js';

// Module-level so the identity is stable for useListResource.
const fetchGaps = () => getDigitalTwinGaps({ silent: true }).then((data) => data?.gaps ?? []);

export default function InterviewTab({ onRefresh }) {
  const navigate = useNavigate();
  const defaultModel = useDefaultModel();
  const selection = defaultModelSelection(defaultModel);

  const [content, setContent] = useState('');
  const [analyzing, setAnalyzing] = useState(false);
  const [analysisResult, setAnalysisResult] = useState(null);
  const suggestionsDraft = useDraftExit(analysisResult?.suggestedDocuments?.length > 0);
  const {
    items: gaps, state: gapsState, error: gapsError, retry: retryGaps, setItems: setGaps
  } = useListResource(fetchGaps);
  const [enrichProgress, setEnrichProgress] = useState(null);
  // A failed progress read must not render every category at 0%.
  const [progressError, setProgressError] = useState(null);

  const loadProgress = useCallback(async () => {
    const result = await getDigitalTwinEnrichProgress({ silent: true })
      .then((data) => ({ data, error: null }), (error) => ({ data: null, error }));
    setEnrichProgress(result.data);
    setProgressError(result.error ? (result.error instanceof Error ? result.error : new Error('Request failed')) : null);
  }, []);

  useEffect(() => {
    loadProgress();
  }, [loadProgress]);

  const sentChars = content.trim().length;
  const overLimit = sentChars > MAX_ANALYSIS_INPUT_CHARS;

  const handleAnalyze = async () => {
    if (!content.trim() || content.trim().length < 50) {
      toast.error('Assessment must be at least 50 characters');
      return;
    }
    if (overLimit) {
      toast.error(`Assessment is ${formatCount(sentChars)} characters, over the ${formatCount(MAX_ANALYSIS_INPUT_CHARS)} limit`);
      return;
    }

    setAnalyzing(true);
    setAnalysisResult(null);

    const result = await analyzeAssessment(
      { content: content.trim(), ...pickedSelection(selection) },
      { silent: true },
    ).catch((err) => ({ error: err.message }));

    if (result.error) {
      toast.error(result.error);
    } else {
      setAnalysisResult(result.analysisResult);
      if (result.gaps) setGaps(result.gaps);
      else retryGaps();
      toast.success('Assessment analyzed successfully');
      onRefresh?.();
      loadProgress();
    }
    setAnalyzing(false);
  };

  const updateSuggestions = (update) => {
    setAnalysisResult((prev) => prev && ({ ...prev, suggestedDocuments: update(prev.suggestedDocuments) }));
    onRefresh?.();
  };

  // The list of suggestions goes away with its last document.
  const resultsRef = useSwapFocus(analysisResult?.suggestedDocuments?.length);

  // Sort gaps by lowest confidence first
  const sortedGaps = [...gaps].sort((a, b) => a.confidence - b.confidence);

  // Build category progress map
  const categoryProgress = enrichProgress?.categories || {};
  const categoryEntries = Object.entries(ENRICHMENT_CATEGORIES);

  return (
    <div className="space-y-6 max-w-4xl mx-auto">
      <SuggestedDocumentsExit draft={suggestionsDraft} />
      {/* Section 1: Paste & Analyze */}
      <div className="bg-port-card rounded-lg border border-port-border p-6">
        <div className="flex items-start gap-3 mb-4">
          <ClipboardPaste className="w-6 h-6 shrink-0 text-port-accent" />
          <div>
            <h2 className="text-lg font-semibold text-white">Analyze Personality Assessment</h2>
            <p className="text-sm text-gray-400">
              Paste an AI personality assessment to automatically enrich your digital twin. You are asked before
              an existing document is replaced.
            </p>
          </div>
        </div>

        <div className="space-y-4">
          <DefaultModelRunsOn />

          {/* Textarea */}
          <textarea
            aria-label="Personality assessment"
            value={content}
            onChange={(e) => setContent(e.target.value)}
            placeholder="Paste your personality assessment here (from ChatGPT, Claude, etc.)..."
            rows={8}
            className="w-full px-4 py-3 bg-port-bg border border-port-border rounded-lg text-white resize-y focus:outline-hidden focus:border-port-accent placeholder-gray-600"
            disabled={analyzing}
          />

          <div className="flex items-center justify-between">
            <span className={`text-xs ${overLimit ? 'text-port-error' : 'text-gray-500'}`}>
              {formatCount(sentChars)} / {formatCount(MAX_ANALYSIS_INPUT_CHARS)} characters {content.length > 0 && content.length < 50 && '(need 50+)'}{overLimit && ' (over the limit: shorten it)'}
            </span>
            <button
              onClick={() => suggestionsDraft.leave(handleAnalyze)}
              disabled={analyzing || content.trim().length < 50 || overLimit}
              className="port-btn port-btn-primary flex gap-2 min-h-[48px] px-6 py-3"
            >
              {analyzing ? (
                <>
                  <RefreshCw size={18} className="animate-spin" />
                  Analyzing...
                </>
              ) : (
                <>
                  <BarChart3 size={18} />
                  Analyze
                </>
              )}
            </button>
          </div>
        </div>
      </div>

      {/* Section 2: Analysis Results */}
      {analysisResult && (
        <div ref={resultsRef} role="group" aria-label="Analysis results" className="bg-port-card rounded-lg border border-port-success/30 p-6">
          <div className="flex items-center gap-3 mb-4">
            <BarChart3 className="w-6 h-6 text-port-success" />
            <h2 className="text-lg font-semibold text-white">Analysis Results</h2>
            <TwinContextChip context={analysisResult.context} />
          </div>

          {analysisResult.summary && (
            <p className="text-sm text-gray-300 mb-4">{analysisResult.summary}</p>
          )}

          <InterviewAnalysisCard analysisResult={analysisResult} />

          {analysisResult.suggestedDocuments?.length > 0 && (
            <div className="mt-4">
              <h3 className="text-sm font-medium text-port-text mb-1">Suggested replacements</h3>
              <p className="text-sm text-port-text-muted mb-3">
                These documents already exist and were not changed.
              </p>
              <SuggestedDocuments
                source="interview"
                documents={analysisResult.suggestedDocuments}
                onChange={updateSuggestions}
              />
            </div>
          )}
        </div>
      )}

      {/* Section 3: Enrichment Guide */}
      <div className="space-y-4">
        <div className="flex items-center gap-3">
          <Target className="w-6 h-6 text-yellow-400" />
          <h2 className="text-lg font-semibold text-white">Areas to Enrich</h2>
        </div>

        {/* Gap Cards */}
        {sortedGaps.length > 0 && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {sortedGaps.map((gap) => (
              <button
                key={gap.dimension}
                onClick={() => gap.suggestedCategory && navigate(enrichGapPath(gap))}
                className="bg-port-card rounded-lg border border-port-border p-4 text-left hover:border-port-accent transition-colors"
              >
                <div className="flex items-center justify-between mb-2">
                  <span className="text-sm font-medium text-white capitalize">
                    {gap.dimension.replace(/_/g, ' ')}
                  </span>
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-gray-400">
                      {Math.round(gap.confidence * 100)}%
                    </span>
                    {gap.suggestedCategory && (
                      <ArrowRight size={14} className="text-gray-500" />
                    )}
                  </div>
                </div>
                <ProgressBar
                  percent={Math.round(gap.confidence * 100)}
                  label={`${gap.dimension.replace(/_/g, ' ')} confidence`}
                  role="meter"
                  valueText={`${Math.round(gap.confidence * 100)}%`}
                  tone={gap.confidence < 0.3 ? 'error' : gap.confidence < 0.6 ? 'warning' : 'success'}
                  track="border"
                  className="mb-2"
                />
                {gap.suggestedCategory && (
                  <span className="text-xs text-gray-500">
                    Enrich via: {ENRICHMENT_CATEGORIES[gap.suggestedCategory]?.label || gap.suggestedCategory}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}

        {gapsState === 'error' && (
          <ListLoadError what="enrichment gaps" error={gapsError} onRetry={retryGaps} />
        )}

        {gapsState === 'ready' && sortedGaps.length === 0 && (
          <div className="bg-port-card rounded-lg border border-port-border p-4 flex items-center gap-3">
            <CheckCircle size={18} className="text-port-success" />
            <span className="text-sm text-gray-400">
              No weak areas. Your digital twin has strong confidence across all dimensions.
            </span>
          </div>
        )}

        {/* Category Completion Grid */}
        <div>
          <h3 className="text-sm font-medium text-gray-400 mb-3">Enrichment Categories</h3>
          {progressError && (
            <ListLoadError what="enrichment progress" error={progressError} onRetry={loadProgress} className="mb-3" />
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
            {categoryEntries.map(([key, config]) => {
              const progress = categoryProgress[key];
              const isComplete = progress?.completed;
              const percentage = progress?.percentage || 0;
              const Icon = config.icon || Sparkles;

              return (
                <button
                  key={key}
                  onClick={() => navigate(`/digital-twin/enrich?category=${key}`)}
                  className={`flex items-center gap-3 p-3 rounded-lg border transition-colors text-left hover:border-port-accent ${
                    isComplete ? 'border-port-success/30 bg-port-success/5' : 'border-port-border bg-port-card'
                  }`}
                >
                  <Icon size={16} className={isComplete ? 'text-port-success' : 'text-gray-500'} />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between">
                      <span className="text-sm text-white truncate">{config.label}</span>
                      {!progressError && (
                        <span className={`text-xs ml-2 ${isComplete ? 'text-port-success' : 'text-gray-500'}`}>
                          {percentage}%
                        </span>
                      )}
                    </div>
                    {!progressError && (
                      <ProgressBar
                        percent={percentage}
                        label={`${config.label} enrichment progress`}
                        valueText={`${percentage}%`}
                        tone={isComplete ? 'success' : 'accent'}
                        track="border"
                        className="mt-1"
                      />
                    )}
                  </div>
                  <ArrowRight size={14} className="text-gray-600 shrink-0" />
                </button>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
