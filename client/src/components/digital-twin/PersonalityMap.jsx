import ProgressBar from '../ui/ProgressBar.jsx';
import { Fragment, useId, useState } from 'react';
import { Brain, RefreshCw, AlertCircle } from '../icons';
import { analyzeDigitalTwinTraits } from '../../services/apiDigitalTwin.js';
import toast from '../ui/Toast';
import TwinProviderPicker from './TwinProviderPicker';
import { startingSelection } from '../../lib/providers/providerModels.js';
import TwinContextChip from './TwinContextChip';
import { formatDateNumeric } from '../../lib/formatters';
import { communicationProfileRows, rankedValues } from '../../../../server/lib/digitalTwin/identityPortraitMarkdown.js';

const BIG_FIVE_LABELS = {
  O: { name: 'Openness', low: 'Practical', high: 'Curious' },
  C: { name: 'Conscientiousness', low: 'Flexible', high: 'Organized' },
  E: { name: 'Extraversion', low: 'Reserved', high: 'Outgoing' },
  A: { name: 'Agreeableness', low: 'Analytical', high: 'Empathetic' },
  N: { name: 'Neuroticism', low: 'Stable', high: 'Sensitive' }
};

const TRAIT_ORDER = ['O', 'C', 'E', 'A', 'N'];

function getConfidenceColor(confidence) {
  if (confidence >= 0.8) return 'text-port-success';
  if (confidence >= 0.6) return 'text-port-warning';
  return 'text-gray-400';
}

export default function PersonalityMap({ traits, confidence, providers, onAnalyze }) {
  const [analyzing, setAnalyzing] = useState(false);
  // Providers load asynchronously in the parent, so the default is derived each
  // render; only an explicit user pick is stored.
  const [pickedProvider, setSelectedProvider] = useState(null);
  const selectedProvider = pickedProvider ?? startingSelection(providers);
  const [showDetails, setShowDetails] = useState(false);
  const [analysisContext, setAnalysisContext] = useState(null);
  const [analysisNotes, setAnalysisNotes] = useState('');

  const handleAnalyze = async () => {
    if (!selectedProvider) {
      toast.error('Select a provider first');
      return;
    }
    setAnalyzing(true);
    const result = await analyzeDigitalTwinTraits(
      selectedProvider.providerId,
      selectedProvider.model,
      true,
      { silent: true }
    ).catch(e => ({ error: e.message }));

    if (result.error) {
      toast.error(result.error);
    } else {
      setAnalysisContext(result.context ?? null);
      // Raw model output: React throws on an object child.
      setAnalysisNotes(typeof result.analysisNotes === 'string' ? result.analysisNotes : '');
      toast.success('Traits analyzed successfully');
      onAnalyze?.();
    }
    setAnalyzing(false);
  };

  // null = never measured, which is not the same as a measured 0.
  const scoreOf = (trait) => {
    const score = traits?.bigFive?.[trait];
    return Number.isFinite(score) ? score : null;
  };
  const percentOf = (trait) => `${Math.round(scoreOf(trait) * 100)}%`;
  const hasTraits = TRAIT_ORDER.some((trait) => scoreOf(trait) !== null);
  // An assessment can find values without any Big Five score.
  const values = rankedValues(traits);
  const communication = communicationProfileRows(traits?.communicationProfile);
  const communicationId = useId();

  const getDimensionConfidence = (trait) => {
    const dimensionMap = {
      O: 'openness',
      C: 'conscientiousness',
      E: 'extraversion',
      A: 'agreeableness',
      N: 'neuroticism'
    };
    return confidence?.dimensions?.[dimensionMap[trait]];
  };

  // Radar chart calculations
  const centerX = 100;
  const centerY = 100;
  const maxRadius = 80;
  const levels = 5;

  const getPoint = (index, value) => {
    const angle = (Math.PI * 2 * index) / 5 - Math.PI / 2;
    const radius = maxRadius * value;
    return {
      x: centerX + radius * Math.cos(angle),
      y: centerY + radius * Math.sin(angle)
    };
  };

  const radarPoints = TRAIT_ORDER
    .map((trait, i) => ({ trait, ...getPoint(i, scoreOf(trait)) }))
    .filter(({ trait }) => scoreOf(trait) !== null);

  // A shape over fewer than five traits would draw a profile nobody measured.
  const radarPath = radarPoints.length === TRAIT_ORDER.length
    && radarPoints.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x} ${p.y}`).join(' ') + ' Z';

  return (
    <div className="bg-port-card rounded-lg border border-port-border p-6">
      <div className="flex items-center justify-between mb-4">
        <h2 className="text-lg font-semibold text-white flex items-center gap-2">
          <Brain size={20} />
          Personality Traits
          <TwinContextChip context={analysisContext} />
        </h2>
        {(hasTraits || values.length > 0) && (
          <button
            onClick={() => setShowDetails(!showDetails)}
            aria-expanded={showDetails}
            className="text-sm text-port-accent hover:text-white transition-colors"
          >
            {showDetails ? 'Hide Details' : 'Show Details'}
          </button>
        )}
      </div>

      {/* Always mounted: a screen reader announces a change in a status region, not a new region. */}
      <p role="status" className="mb-4 empty:mb-0 text-sm text-port-text-muted wrap-anywhere">{analysisNotes}</p>

      {!hasTraits ? (
        <div className="text-center py-8">
          <AlertCircle className="w-12 h-12 text-gray-500 mx-auto mb-4" />
          <p className="text-gray-400 mb-4">
            No Big Five scores yet. Run an analysis to extract them from your documents.
          </p>
          <div className="flex flex-col sm:flex-row items-center justify-center gap-3">
            <TwinProviderPicker
              providers={providers}
              selected={selectedProvider}
              onChange={setSelectedProvider}
              label="AI Provider & Model"
              disabled={analyzing}
            />
            <button
              onClick={handleAnalyze}
              disabled={analyzing}
              className="port-btn port-btn-primary flex gap-2"
            >
              {analyzing ? (
                <>
                  <RefreshCw className="w-4 h-4 animate-spin" />
                  Analyzing...
                </>
              ) : (
                'Analyze Traits'
              )}
            </button>
          </div>
        </div>
      ) : (
        <div className="flex flex-col lg:flex-row gap-6">
          {/* Radar Chart */}
          <div className="shrink-0 mx-auto lg:mx-0">
            <svg width="200" height="200" viewBox="0 0 200 200" className="overflow-visible">
              {/* Background levels */}
              {Array.from({ length: levels }).map((_, i) => {
                const levelRadius = (maxRadius / levels) * (i + 1);
                const levelPoints = TRAIT_ORDER.map((_, j) => {
                  const angle = (Math.PI * 2 * j) / 5 - Math.PI / 2;
                  return {
                    x: centerX + levelRadius * Math.cos(angle),
                    y: centerY + levelRadius * Math.sin(angle)
                  };
                });
                const path = levelPoints.map((p, j) =>
                  `${j === 0 ? 'M' : 'L'} ${p.x} ${p.y}`
                ).join(' ') + ' Z';
                return (
                  <path
                    key={i}
                    d={path}
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1"
                    className="text-port-border"
                    opacity={0.3}
                  />
                );
              })}

              {/* Axis lines */}
              {TRAIT_ORDER.map((_, i) => {
                const angle = (Math.PI * 2 * i) / 5 - Math.PI / 2;
                const endX = centerX + maxRadius * Math.cos(angle);
                const endY = centerY + maxRadius * Math.sin(angle);
                return (
                  <line
                    key={i}
                    x1={centerX}
                    y1={centerY}
                    x2={endX}
                    y2={endY}
                    stroke="currentColor"
                    strokeWidth="1"
                    className="text-port-border"
                    opacity={0.3}
                  />
                );
              })}

              {/* Data polygon */}
              {radarPath && (
                <path
                  d={radarPath}
                  fill="currentColor"
                  fillOpacity="0.3"
                  stroke="currentColor"
                  strokeWidth="2"
                  className="text-port-accent"
                />
              )}

              {/* Data points */}
              {radarPoints.map(({ trait, x, y }) => (
                <circle
                  key={trait}
                  cx={x}
                  cy={y}
                  r="5"
                  className={`fill-current ${getConfidenceColor(getDimensionConfidence(trait))}`}
                />
              ))}

              {/* Labels */}
              {TRAIT_ORDER.map((trait, i) => {
                const angle = (Math.PI * 2 * i) / 5 - Math.PI / 2;
                const labelRadius = maxRadius + 20;
                const x = centerX + labelRadius * Math.cos(angle);
                const y = centerY + labelRadius * Math.sin(angle);
                const traitConfidence = getDimensionConfidence(trait);
                return (
                  <g key={trait}>
                    <text
                      x={x}
                      y={y}
                      textAnchor="middle"
                      dominantBaseline="middle"
                      className={`text-xs font-medium fill-current ${getConfidenceColor(traitConfidence)}`}
                    >
                      {trait}
                    </text>
                    <text
                      x={x}
                      y={y + 12}
                      textAnchor="middle"
                      dominantBaseline="middle"
                      className="text-xs fill-current text-gray-500"
                    >
                      {scoreOf(trait) === null ? '—' : percentOf(trait)}
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>

          {/* Trait Details */}
          <div className="flex-1 space-y-3">
            {TRAIT_ORDER.map(trait => {
              const score = scoreOf(trait);
              const valueText = score === null ? 'Not measured' : percentOf(trait);
              const traitConfidence = getDimensionConfidence(trait);
              const label = BIG_FIVE_LABELS[trait];
              return (
                <div key={trait} className="space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-sm font-medium text-white">{label.name}</span>
                    <span className={`text-sm ${score === null ? 'text-port-text-muted' : getConfidenceColor(traitConfidence)}`}>
                      {valueText}
                    </span>
                  </div>
                  <ProgressBar
                    percent={score === null ? null : score * 100}
                    indeterminateAnimation={false}
                    label={label.name}
                    role="meter"
                    valueText={valueText}
                    tone={traitConfidence >= 0.8 ? 'success' : traitConfidence >= 0.6 ? 'warning' : 'muted'}
                    track="border"
                    size="md"
                  />
                  <div className="flex justify-between text-xs text-gray-500">
                    <span>{label.low}</span>
                    <span>{label.high}</span>
                  </div>
                </div>
              );
            })}

            {showDetails && (
              <div className="mt-4 pt-4 border-t border-port-border">
                <div className="flex items-center justify-between mb-2">
                  <span className="text-sm text-gray-400">Last analyzed</span>
                  <span className="text-sm text-white">
                    {traits.lastAnalyzed
                      ? formatDateNumeric(traits.lastAnalyzed)
                      : 'Never'}
                  </span>
                </div>
                <TwinProviderPicker
                  providers={providers}
                  selected={selectedProvider}
                  onChange={setSelectedProvider}
                  label="AI Provider & Model"
                  disabled={analyzing}
                  className="mt-2"
                />
                <button
                  onClick={handleAnalyze}
                  disabled={analyzing}
                  className="w-full mt-2 px-4 py-2 bg-port-bg border border-port-border text-white rounded-lg text-sm hover:bg-port-border disabled:opacity-50 flex items-center justify-center gap-2"
                >
                  {analyzing ? (
                    <>
                      <RefreshCw className="w-4 h-4 animate-spin" />
                      Reanalyzing...
                    </>
                  ) : (
                    'Reanalyze Traits'
                  )}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {communication.length > 0 && (
        <section aria-labelledby={communicationId} className="mt-4 pt-4 border-t border-port-border text-sm">
          <h3 id={communicationId} className="text-port-text-muted mb-2">Communication profile</h3>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
            {communication.map(([name, value]) => (
              <Fragment key={name}>
                <dt className="text-port-text-muted">{name}</dt>
                <dd className="text-port-text wrap-anywhere">{value}</dd>
              </Fragment>
            ))}
          </dl>
        </section>
      )}

      {showDetails && values.length > 0 && (
        <div className="mt-4 pt-4 border-t border-port-border text-sm">
          <h3 className="text-port-text-muted mb-2">Your values, most important first</h3>
          <ol className="list-decimal pl-7 space-y-1 text-port-text">
            {values.map(({ value, description }, i) => (
              <li key={i}>
                {value}
                {description && <span className="text-port-text-muted">: {description}</span>}
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  );
}
