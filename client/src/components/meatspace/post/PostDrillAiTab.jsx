import { Brain } from '../../icons';
import ProviderModelSelector from '../../ProviderModelSelector';
import ToggleSwitch from '../../ToggleSwitch';
import DrillCard, { GroupBulkToggle } from './PostDrillCard';
import { CARD_GRID, LLM_DRILL_GROUPS, LLM_DRILL_META } from './PostDrillConfigMeta';

export default function PostDrillAiTab({
  llmEnabled,
  onToggleLlmEnabled,
  providers,
  llmProviderId,
  llmModel,
  availableModels,
  onProviderChange,
  onModelChange,
  llmDrillTypes,
  onToggleDrill,
  onUpdateField,
  onSetAllEnabled,
}) {
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <Brain size={16} className="text-port-accent-2" />
            <h3 className="text-sm font-medium text-port-text-muted uppercase tracking-wider">Wit &amp; Memory (LLM)</h3>
          </div>
          <GroupBulkToggle
            groupLabel="LLM drills"
            onEnableAll={() => onSetAllEnabled(true)}
            onDisableAll={() => onSetAllEnabled(false)}
          />
        </div>
        <ToggleSwitch size="sm" enabled={llmEnabled} onChange={onToggleLlmEnabled} ariaLabel="Wit & Memory (LLM) drills" activeColor="bg-port-accent-2" />
      </div>

      {llmEnabled && (
        <div className="space-y-6">
          {/* Provider & Model Selection */}
          <div className="bg-port-card border border-port-accent-2/30 rounded-lg p-4">
            <h4 className="text-sm font-medium text-port-text-muted mb-3">AI Provider</h4>
            <ProviderModelSelector
              label="Provider"
              providers={providers}
              composeMethods={['api']}
              selectedProviderId={llmProviderId}
              selectedModel={llmModel}
              availableModels={availableModels}
              onProviderChange={onProviderChange}
              onModelChange={onModelChange}
              emptyProviderOption="System Default"
              emptyModelOption="Provider Default"
              alwaysShowModel
            />
          </div>

          {/* LLM Drill Cards grouped by domain */}
          {LLM_DRILL_GROUPS.map(group => (
            <div key={group.key} className="space-y-3">
              <h4 className="text-sm font-medium text-port-text-muted uppercase tracking-wider">{group.label}</h4>
              <div className={CARD_GRID}>
                {group.types.map(type => {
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
                      onToggle={() => onToggleDrill(type)}
                      onUpdateField={(key, value) => onUpdateField(type, key, value)}
                    />
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
