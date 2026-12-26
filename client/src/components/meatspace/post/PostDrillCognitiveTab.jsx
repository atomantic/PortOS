import { Brain } from '../../icons';
import ToggleSwitch from '../../ToggleSwitch';
import DrillCard, { GroupBulkToggle } from './PostDrillCard';
import { CARD_GRID, COGNITIVE_DRILL_META } from './PostDrillConfigMeta';
import { validateCognitivePair } from '../../../../../server/lib/post/postCognitiveConfig.js';

export default function PostDrillCognitiveTab({
  cognitiveEnabled,
  onToggleCognitiveEnabled,
  executiveControlEnabled,
  onToggleExecutiveControlPack,
  cognitiveDrillTypes,
  cognitiveProgress,
  onToggleDrill,
  onToggleProgressive,
  onUpdateField,
  onSetAllEnabled,
  onPreviewHowItWorks,
}) {
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <Brain size={16} className="text-rose-400" />
            <h3 className="text-sm font-medium text-port-text-muted uppercase tracking-wider">Cognitive (deterministic)</h3>
          </div>
          <GroupBulkToggle
            groupLabel="Cognitive drills"
            onEnableAll={() => onSetAllEnabled(true)}
            onDisableAll={() => onSetAllEnabled(false)}
          />
        </div>
        <ToggleSwitch size="sm" enabled={cognitiveEnabled} onChange={onToggleCognitiveEnabled} ariaLabel="Cognitive drills" activeColor="bg-port-error" />
      </div>

      {cognitiveEnabled && (
        <div className="space-y-3">
          <div className="flex items-center justify-between gap-3 p-3 bg-port-card border border-port-border rounded-lg">
            <div>
              <span className="text-sm font-medium text-port-text">Executive-control pack (optional)</span>
              <p className="text-xs text-port-text-muted">
                Opt-in drills for Task Switching, Go/No-Go, and Flanker. Off by default so existing sessions stay the same length.
              </p>
            </div>
            <ToggleSwitch
              size="sm"
              enabled={executiveControlEnabled}
              onChange={onToggleExecutiveControlPack}
              ariaLabel="Executive-control pack"
              activeColor="bg-port-error"
            />
          </div>
          <div className={CARD_GRID}>
            {Object.entries(COGNITIVE_DRILL_META).map(([type, meta]) => {
              const drillConfig = cognitiveDrillTypes[type] || {};
              // Laddered cognitive drills expose a Progressive toggle + rung badge
              // (reaction-time has no ladder). When on, every difficulty knob is
              // ladder-managed and hidden (issue #2095).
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
                  progressive={progressive}
                  onToggleProgressive={supportsProgressive ? () => onToggleProgressive(type) : undefined}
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
        </div>
      )}
    </div>
  );
}
