import ProgressBar from '../ui/ProgressBar.jsx';
import { useState } from 'react';
import { Gauge, RefreshCw, TrendingUp, TrendingDown } from '../icons';
import { calculateDigitalTwinConfidence } from '../../services/apiDigitalTwin.js';
import toast from '../ui/Toast';
import ListLoadError from '../ui/ListLoadError';
import { Link } from '../../lib/router/index.js';
import { startingSelection } from '../../lib/providers/providerModels.js';
import RunAgainAlert from './RunAgainAlert';
import TwinContextChip from './TwinContextChip';
import TwinProviderPicker from './TwinProviderPicker';
import { formatDateTime } from '../../lib/formatters';
import { DIMENSION_LABELS } from './constants';
import useSwapFocus from '../../hooks/useSwapFocus.js';

const DIMENSION_ICONS = {
  openness: '🎨',
  conscientiousness: '📋',
  extraversion: '👥',
  agreeableness: '🤝',
  neuroticism: '💭',
  values: '⭐',
  communication: '💬',
  decision_making: '🎯',
  boundaries: '🛡️',
  identity: '🪪'
};

// null = never measured, which is not the same as a measured 0.
const measured = (score) => (Number.isFinite(score) ? score : null);

function getConfidenceColor(score) {
  if (score === null) return { text: 'text-port-text-muted', tone: 'muted' };
  if (score >= 0.8) return { text: 'text-port-success', tone: 'success' };
  if (score >= 0.6) return { text: 'text-port-warning', tone: 'warning' };
  return { text: 'text-port-error', tone: 'error' };
}

function getConfidenceLabel(score) {
  if (score === null) return 'Not measured yet';
  if (score >= 0.8) return 'Strong';
  if (score >= 0.6) return 'Moderate';
  return 'Needs Work';
}

function getConfidenceHint(score) {
  if (score === null) return 'Use Recalculate to measure how well your documents describe you.';
  if (score >= 0.8) return 'Your digital twin is well-defined and ready for use.';
  if (score >= 0.6) return 'Good foundation, but some areas need more detail.';
  return 'More enrichment needed for accurate personality modeling.';
}

export default function ConfidenceGauge({ confidence, providers, providerList, onRecalculate }) {
  // Which calculation runs: 'local', 'model' or null.
  const [calculating, setCalculating] = useState(null);
  // Providers load in the parent, so the default is derived; only a user's pick is stored.
  const [pickedProvider, setPickedProvider] = useState(null);
  const selectedProvider = pickedProvider ?? startingSelection(providers);
  // A failed model call reports here and leaves the last scores on screen.
  const [modelError, setModelError] = useState(null);
  const askRef = useSwapFocus(Boolean(modelError));
  const [modelContext, setModelContext] = useState(null);
  const [showAll, setShowAll] = useState(false);

  const handleRecalculate = async () => {
    setCalculating('local');
    const result = await calculateDigitalTwinConfidence(undefined, undefined, { silent: true }).catch(e => ({ error: e.message }));
    if (result.error) {
      toast.error(result.error);
    } else {
      toast.success('Confidence recalculated');
      setModelError(null);
      setModelContext(null);
      onRecalculate?.();
    }
    setCalculating(null);
  };

  const handleAskModel = async () => {
    setCalculating('model');
    setModelError(null);
    const { providerId, model } = selectedProvider;
    const result = await calculateDigitalTwinConfidence(providerId, model, { silent: true }).catch(e => ({ error: e.message }));
    if (result.error) {
      setModelError(result.error);
    } else {
      setModelContext(result.context ?? null);
      toast.success('Confidence scored by the model');
      onRecalculate?.();
    }
    setCalculating(null);
  };

  const overall = measured(confidence?.overall);
  const overallColor = getConfidenceColor(overall);

  // Lowest score first for attention, then the dimensions the record has no score for
  const sortedDimensions = Object.keys({ ...DIMENSION_LABELS, ...confidence?.dimensions })
    .map((dimension) => [dimension, measured(confidence?.dimensions?.[dimension])])
    .sort(([, a], [, b]) => (a ?? 2) - (b ?? 2));

  const displayDimensions = showAll ? sortedDimensions : sortedDimensions.slice(0, 5);

  return (
    <div className="bg-port-card rounded-lg border border-port-border p-6">
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-lg font-semibold text-port-text flex items-center gap-2">
          <Gauge size={20} />
          Twin Confidence
        </h2>
        <button
          onClick={handleRecalculate}
          disabled={calculating !== null}
          className="text-sm text-port-accent hover:text-port-text transition-colors flex items-center gap-1"
        >
          {calculating === 'local' ? (
            <>
              <RefreshCw className="w-3 h-3 animate-spin" />
              Calculating...
            </>
          ) : (
            'Recalculate'
          )}
        </button>
      </div>

      {/* Overall Score */}
      <div className="flex items-center gap-6 mb-6">
        <div
          className="relative w-24 h-24 shrink-0"
          role="meter"
          aria-label="Digital Twin overall confidence"
          aria-valuenow={overall === null ? undefined : Math.round(overall * 100)}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuetext={overall === null ? 'Not measured' : `${Math.round(overall * 100)}% — ${getConfidenceLabel(overall)}`}
        >
          <svg className="w-full h-full transform -rotate-90" viewBox="0 0 100 100" aria-hidden="true">
            <circle
              cx="50"
              cy="50"
              r="40"
              stroke="currentColor"
              strokeOpacity="0.2"
              strokeWidth="8"
              fill="none"
              className="text-port-text-muted"
            />
            {overall !== null && (
              <circle
                cx="50"
                cy="50"
                r="40"
                stroke="currentColor"
                strokeWidth="8"
                fill="none"
                strokeDasharray={`${overall * 251.2} 251.2`}
                strokeLinecap="round"
                className={overallColor.text}
              />
            )}
          </svg>
          <div className="absolute inset-0 flex flex-col items-center justify-center">
            <span className={`text-xl font-bold ${overallColor.text}`}>
              {overall === null ? '—' : `${Math.round(overall * 100)}%`}
            </span>
          </div>
        </div>

        <div className="flex-1">
          <div className={`text-lg font-semibold ${overallColor.text}`}>
            {getConfidenceLabel(overall)}
          </div>
          <p className="text-sm text-port-text-muted mt-1">
            {getConfidenceHint(overall)}
          </p>
          {confidence?.lastCalculated && (
            <p className="text-xs text-port-text-muted mt-2">
              Last calculated: {formatDateTime(confidence.lastCalculated)}
            </p>
          )}
          {overall !== null && (
            <p className="text-xs text-port-text-muted mt-1">
              {confidence.source === 'model'
                ? 'Scored by a model. Analyze Traits keeps these scores; Recalculate replaces them with the local estimate.'
                : 'Local estimate, made without a model.'}
              {' '}<TwinContextChip context={confidence.source === 'model' ? modelContext : null} />
            </p>
          )}
        </div>
      </div>

      {/* Model scoring: the provider and model are on screen before the click */}
      <div className="mb-6">
        {providerList?.state === 'error' ? (
          <ListLoadError what="AI providers" error={providerList.error} onRetry={providerList.retry} />
        ) : selectedProvider ? (
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
            <TwinProviderPicker
              compact
              className="flex-1 min-w-0"
              label="Model for Twin Confidence"
              providers={providers}
              selected={selectedProvider}
              onChange={setPickedProvider}
              disabled={calculating !== null}
            />
            <button
              ref={askRef}
              type="button"
              onClick={handleAskModel}
              disabled={calculating !== null}
              className="port-btn port-btn-secondary flex gap-2 min-h-[44px]"
            >
              {calculating === 'model' && <RefreshCw className="w-4 h-4 animate-spin" />}
              {calculating === 'model' ? 'Asking...' : 'Ask a model'}
            </button>
          </div>
        ) : providerList?.state === 'ready' && (
          <p className="text-sm text-port-text-muted">
            To have a model score these, enable one in <Link to="/ai" className="text-port-accent underline">AI Providers</Link>.
          </p>
        )}
        {modelError && (
          <RunAgainAlert onRun={handleAskModel} disabled={calculating !== null}>{modelError}</RunAgainAlert>
        )}
      </div>

      {confidence && (
        <>
          {/* Dimension Breakdown */}
          <div className="space-y-2">
            <div className="flex items-center justify-between text-sm text-port-text-muted mb-2">
              <span>Dimensions</span>
              <button
                onClick={() => setShowAll(!showAll)}
                aria-expanded={showAll}
                className="text-port-accent hover:text-port-text transition-colors"
              >
                {showAll ? 'Show Less' : `Show All (${sortedDimensions.length})`}
              </button>
            </div>

            {displayDimensions.map(([dimension, score]) => {
              const color = getConfidenceColor(score);
              const label = DIMENSION_LABELS[dimension] || dimension;
              const icon = DIMENSION_ICONS[dimension] || '📊';
              const isLow = score !== null && score < 0.6;
              const valueText = score === null ? 'Not measured' : `${Math.round(score * 100)}%`;

              return (
                <div
                  key={dimension}
                  className={`flex items-center gap-3 p-2 rounded-lg ${
                    isLow ? 'bg-port-error/5 border border-port-error/20' : ''
                  }`}
                >
                  <span className="text-lg">{icon}</span>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between">
                      <span className="text-sm text-port-text truncate">{label}</span>
                      <span className={`text-sm font-medium ${color.text}`}>
                        {valueText}
                      </span>
                    </div>
                    <ProgressBar
                      percent={score === null ? null : score * 100}
                      indeterminateAnimation={false}
                      label={`${label} confidence`}
                      role="meter"
                      valueText={valueText}
                      tone={color.tone}
                      track="border"
                      className="mt-1"
                    />
                  </div>
                  {isLow && (
                    <TrendingDown className="w-4 h-4 text-port-error shrink-0" />
                  )}
                  {score >= 0.8 && (
                    <TrendingUp className="w-4 h-4 text-port-success shrink-0" />
                  )}
                </div>
              );
            })}
          </div>

          {/* Legend */}
          <div className="flex items-center gap-4 mt-4 pt-4 border-t border-port-border text-xs">
            <div className="flex items-center gap-1">
              <div className="w-2 h-2 rounded-full bg-port-success" />
              <span className="text-port-text-muted">Strong (80%+)</span>
            </div>
            <div className="flex items-center gap-1">
              <div className="w-2 h-2 rounded-full bg-port-warning" />
              <span className="text-port-text-muted">Moderate (60-79%)</span>
            </div>
            <div className="flex items-center gap-1">
              <div className="w-2 h-2 rounded-full bg-port-error" />
              <span className="text-port-text-muted">Needs Work (&lt;60%)</span>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
