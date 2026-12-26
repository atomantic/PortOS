import ToggleSwitch from '../../ToggleSwitch';
import DrillCard, { GroupBulkToggle } from './PostDrillCard';
import { CARD_GRID, DRILL_META } from './PostDrillConfigMeta';

export default function PostDrillMathTab({
  drillTypes,
  adaptiveEnabled,
  onToggleAdaptive,
  adaptivePreview,
  multiplicationProgressive,
  powersProgressive,
  multiplicationProgress,
  powersProgress,
  onToggleDrill,
  onToggleProgressive,
  onUpdateField,
  onSetAllEnabled,
}) {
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
      <div className={CARD_GRID}>
        {Object.entries(DRILL_META).map(([type, meta]) => {
          const drillConfig = drillTypes[type] || {};
          const isMultiplication = type === 'multiplication';
          const isPowers = type === 'powers';
          const isProgressive = isMultiplication || isPowers;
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
              progressive={isProgressive ? (isMultiplication ? multiplicationProgressive : powersProgressive) : undefined}
              onToggleProgressive={isProgressive ? () => onToggleProgressive(type) : undefined}
              progressInfo={isMultiplication ? multiplicationProgress : (isPowers ? powersProgress : null)}
              managedFieldKeys={isMultiplication ? ['maxDigits'] : (isPowers ? ['maxExponent'] : [])}
              speedGated={isProgressive}
              managedLabel={isMultiplication ? 'Max Digits' : 'Max Exponent'}
            />
          );
        })}
      </div>
    </div>
  );
}
