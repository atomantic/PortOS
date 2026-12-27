import ToggleSwitch from '../../ToggleSwitch';
import InlineStatus from '../../ui/InlineStatus';
import ListLoadError from '../../ui/ListLoadError';
import DrillCard, { GroupBulkToggle } from './PostDrillCard';
import { CARD_GRID, DRILL_META } from './PostDrillConfigMeta';

export default function PostDrillMathTab({
  drillTypes,
  adaptiveEnabled,
  onToggleAdaptive,
  adaptivePreview,
  mathProgressState,
  onRetryMathProgress,
  onToggleDrill,
  onToggleProgressive,
  onUpdateField,
  onSetAllEnabled,
}) {
  const mathProgress = mathProgressState?.status === 'ready' ? mathProgressState.data : null;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-3">
          <h3 className="text-sm font-medium text-port-text-muted uppercase tracking-wider">Mental Math</h3>
          <GroupBulkToggle
            groupLabel="Mental Math drills"
            onEnableAll={() => onSetAllEnabled(true)}
            onDisableAll={() => onSetAllEnabled(false)}
          />
        </div>
        <div className="flex items-center gap-2">
          <span className="text-xs text-port-text-muted">Adaptive difficulty</span>
          <ToggleSwitch size="sm" enabled={adaptiveEnabled} onChange={onToggleAdaptive} ariaLabel="Adaptive difficulty" activeColor="bg-port-accent" />
        </div>
      </div>
      {adaptiveEnabled && (
        <p className="text-xs text-port-text-muted">
          Math drills auto-adjust from your recent scores — high accuracy raises difficulty, repeated misses ease it, within safe bounds. Manual values below are the starting point.
        </p>
      )}
      {mathProgressState?.status === 'loading' && !mathProgressState.error && (
        <InlineStatus className="text-xs text-port-text-muted">
          Loading math ladder progress…
        </InlineStatus>
      )}
      {mathProgressState?.error && (
        <ListLoadError
          what="math ladder progress"
          error={mathProgressState.error}
          onRetry={onRetryMathProgress}
          retrying={mathProgressState.status === 'loading'}
        />
      )}
      <div className={CARD_GRID}>
        {Object.entries(DRILL_META).map(([type, meta]) => {
          const drillConfig = drillTypes[type] || {};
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
              onToggle={() => onToggleDrill(type)}
              onUpdateField={(key, value) => onUpdateField(type, key, value)}
              adaptiveInfo={adaptiveEnabled ? adaptivePreview?.[type] : null}
              progressive={progressive}
              onToggleProgressive={supportsProgressive ? () => onToggleProgressive(type) : undefined}
              progressInfo={supportsProgressive ? mathProgress?.[type] ?? null : null}
              managedFieldKeys={supportsProgressive ? (meta.managedFieldKeys || []) : []}
              speedGated={meta.speedGated === true}
              managedLabel={meta.managedLabel}
            />
          );
        })}
      </div>
    </div>
  );
}
