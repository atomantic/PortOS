import InlineStatus from '../../ui/InlineStatus';
import ListLoadError from '../../ui/ListLoadError';
import DrillCard from './PostDrillCard';
import {
  CARD_GRID,
  COGNITIVE_DRILL_META,
  COGNITIVE_TYPES,
  DRILL_META,
  isValidProgressInfo,
  LLM_DRILL_META,
  LLM_TYPES,
  MATH_TYPES,
} from './PostDrillConfigMeta';
import { DRILL_DESCRIPTIONS, DRILL_LABELS } from './constants';
import { validateCognitivePair } from '../../../../../server/lib/post/postCognitiveConfig.js';

function matchesDrillQuery(type, needle) {
  const label = (DRILL_LABELS[type] || '').toLowerCase();
  const description = (DRILL_DESCRIPTIONS[type] || '').toLowerCase();
  return label.includes(needle) || description.includes(needle);
}

export default function PostDrillSearchResults({
  query,
  onClearSearch,
  drillTypes,
  adaptiveEnabled,
  adaptivePreview,
  mathProgressState,
  onRetryMathProgress,
  onToggleMathDrill,
  onToggleMathProgressive,
  onUpdateMathField,
  cognitiveEnabled,
  cognitiveDrillTypes,
  cognitiveProgress,
  onToggleCognitiveDrill,
  onToggleCognitiveProgressive,
  onUpdateCognitiveField,
  onPreviewHowItWorks,
  llmEnabled,
  llmDrillTypes,
  onToggleLlmDrill,
  onUpdateLlmField,
}) {
  const needle = query.trim().toLowerCase();
  const mathMatches = MATH_TYPES.filter(type => matchesDrillQuery(type, needle));
  const cognitiveMatches = COGNITIVE_TYPES.filter(type => matchesDrillQuery(type, needle));
  const llmMatches = LLM_TYPES.filter(type => matchesDrillQuery(type, needle));
  const totalMatches = mathMatches.length + cognitiveMatches.length + llmMatches.length;
  const mathProgress = mathProgressState?.status === 'ready' ? mathProgressState.data : null;
  const anyMatchedMathProgressive = mathMatches.some(
    type => DRILL_META[type].progressive && drillTypes[type]?.progressive !== false
  );
  const missingMatchedProgressiveMath = mathProgressState?.status === 'ready'
    && mathMatches.some(type => {
      const drillConfig = drillTypes[type] || {};
      return DRILL_META[type].progressive === true
        && drillConfig.enabled !== false
        && drillConfig.progressive !== false
        && !isValidProgressInfo(mathProgress?.[type]);
    });

  if (totalMatches === 0) {
    return (
      <div className="bg-port-card border border-port-border rounded-lg p-6 text-center space-y-3">
        <p className="text-sm text-port-text-muted">No drills match &ldquo;{query.trim()}&rdquo;.</p>
        <button type="button" onClick={onClearSearch} className="port-btn port-btn-secondary">
          Clear search
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {mathMatches.length > 0 && (
        <section className="space-y-3">
          <h3 className="text-sm font-medium text-port-text-muted uppercase tracking-wider">Mental Math</h3>
          {anyMatchedMathProgressive && mathProgressState?.status === 'loading' && !mathProgressState.error && (
            <InlineStatus className="text-xs text-port-text-muted">
              Loading math ladder progress…
            </InlineStatus>
          )}
          {anyMatchedMathProgressive && mathProgressState?.error && (
            <ListLoadError
              what="math ladder progress"
              error={mathProgressState.error}
              onRetry={onRetryMathProgress}
              retrying={mathProgressState.status === 'loading'}
            />
          )}
          {missingMatchedProgressiveMath && (
            <p className="rounded-lg border border-port-warning/30 bg-port-warning/5 px-3 py-2 text-xs text-port-warning">
              Some math ladder progress is unavailable from this server. Turn Progressive off on an affected drill to edit its manual difficulty setting.
            </p>
          )}
          <div className={CARD_GRID}>
            {mathMatches.map(type => {
              const meta = DRILL_META[type];
              const drillConfig = drillTypes[type] || {};
              const supportsProgressive = meta.progressive === true;
              const progressive = supportsProgressive ? drillConfig.progressive !== false : undefined;
              const validProgress = supportsProgressive && isValidProgressInfo(mathProgress?.[type])
                ? mathProgress[type]
                : null;
              return (
                <DrillCard
                  key={type}
                  type={type}
                  meta={meta}
                  drillConfig={drillConfig}
                  enabled={drillConfig.enabled !== false}
                  accent="accent"
                  onToggle={() => onToggleMathDrill(type)}
                  onUpdateField={(key, value) => onUpdateMathField(type, key, value)}
                  adaptiveInfo={adaptiveEnabled ? adaptivePreview?.[type] : null}
                  progressive={progressive}
                  onToggleProgressive={supportsProgressive ? () => onToggleMathProgressive(type) : undefined}
                  progressInfo={validProgress}
                  progressUnavailable={supportsProgressive && mathProgressState?.status === 'ready' && !validProgress}
                  managedFieldKeys={supportsProgressive ? (meta.managedFieldKeys || []) : []}
                  speedGated={meta.speedGated === true}
                  managedLabel={meta.managedLabel}
                />
              );
            })}
          </div>
        </section>
      )}

      {cognitiveMatches.length > 0 && (
        <section className="space-y-3">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-medium text-port-text-muted uppercase tracking-wider">Cognitive</h3>
            {!cognitiveEnabled && (
              <span className="text-xs text-port-warning">(Cognitive section is currently off)</span>
            )}
          </div>
          <div className={CARD_GRID}>
            {cognitiveMatches.map(type => {
              const meta = COGNITIVE_DRILL_META[type];
              const drillConfig = cognitiveDrillTypes[type] || {};
              const supportsProgressive = meta.progressive === true;
              const progressive = supportsProgressive ? drillConfig.progressive !== false : undefined;
              return (
                <DrillCard
                  key={type}
                  type={type}
                  meta={meta}
                  drillConfig={drillConfig}
                  enabled={drillConfig.enabled !== false}
                  accent="accent"
                  onToggle={() => onToggleCognitiveDrill(type)}
                  onUpdateField={(key, value) => onUpdateCognitiveField(type, key, value)}
                  progressive={progressive}
                  onToggleProgressive={supportsProgressive ? () => onToggleCognitiveProgressive(type) : undefined}
                  progressInfo={supportsProgressive ? cognitiveProgress?.[type] : null}
                  managedFieldKeys={supportsProgressive ? (meta.ladderFields || []) : []}
                  speedGated={false}
                  managedLabel="The difficulty knobs"
                  onPreviewHowItWorks={() => onPreviewHowItWorks(type)}
                  fieldErrors={validateCognitivePair(type, drillConfig)}
                />
              );
            })}
          </div>
        </section>
      )}

      {llmMatches.length > 0 && (
        <section className="space-y-3">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-medium text-port-text-muted uppercase tracking-wider">AI Drills</h3>
            {!llmEnabled && (
              <span className="text-xs text-port-warning">(AI Drills section is currently off)</span>
            )}
          </div>
          <div className={CARD_GRID}>
            {llmMatches.map(type => {
              const meta = LLM_DRILL_META[type];
              const drillConfig = llmDrillTypes[type] || {};
              return (
                <DrillCard
                  key={type}
                  type={type}
                  meta={meta}
                  drillConfig={drillConfig}
                  enabled={drillConfig.enabled !== false}
                  accent="accent-2"
                  onToggle={() => onToggleLlmDrill(type)}
                  onUpdateField={(key, value) => onUpdateLlmField(type, key, value)}
                />
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}
