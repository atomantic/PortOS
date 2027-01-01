import { TrendingUp, TrendingDown, Minus } from '../../icons';
import { FormField } from '../../ui/FormField';
import ToggleSwitch from '../../ToggleSwitch';
import { DRILL_LABELS, DRILL_DESCRIPTIONS } from './constants';
import { COGNITIVE_PAIR_CONSTRAINTS, dependentMin } from '../../../../../server/lib/post/postCognitiveConfig.js';
import { CognitiveDrillHowItWorksButton } from './CognitiveDrillTutorial';
import { describeAdaptive } from './PostDrillConfigMeta';
import { describeRecovery } from './postRecovery';

function AdaptiveBadge({ info }) {
  const status = describeAdaptive(info);
  if (!status) return null;
  const Icon = status.tone === 'up' ? TrendingUp : status.tone === 'down' ? TrendingDown : Minus;
  const color = status.tone === 'up' ? 'text-port-success' : status.tone === 'down' ? 'text-port-warning' : 'text-port-text-muted';
  return (
    <div className={`mt-3 flex items-center gap-1.5 text-xs ${color}`}>
      <Icon size={12} className="shrink-0" />
      <span>{status.text}</span>
    </div>
  );
}

function managedVerb(managedLabel) {
  return managedLabel.endsWith('s') || /\b(?:and|&)\b/i.test(managedLabel) ? 'are' : 'is';
}

// Compact ladder status for a progressive drill: current rung, mastery dots for
// every rung, and the accuracy (+ optional speed) gate that unlocks the next
// one. Shared by multiplication (speed-gated) and the cognitive ladders
// (accuracy-only); `managedLabel` names the manual knob(s) the ladder overrides.
export function ProgressiveBadge({ info, speedGated = false, managedLabel = 'Manual knobs' }) {
  if (!info || !Array.isArray(info.levels)) return null;
  const pct = Math.round((info.thresholds?.targetAccuracy ?? 0.9) * 100);
  const current = info.levels.find(level => level.level === info.level) || {};
  const minSamples = info.thresholds?.minSamples ?? 0;
  const sampleUnitLabel = info.sampleUnit === 'questions' ? 'answered questions' : 'qualifying runs';
  const gateParts = [
    `${current.samples || 0}/${minSamples} ${sampleUnitLabel}`,
    `${Math.round((current.accuracy || 0) * 100)}%/${pct}% accuracy`,
  ];
  if (info.thresholds?.minCompletion != null) {
    gateParts.push(`${Math.round((current.completion || 0) * 100)}% avg completion`);
    if (current.incompleteSamples > 0) gateParts.push(`${current.incompleteSamples} incomplete excluded`);
  }
  const timedSamples = Number.isFinite(current.timedSamples)
    ? current.timedSamples
    : (current.avgResponseMs > 0 ? (current.samples || 0) : 0);
  const needsTimedSamples = current.targetMs != null && minSamples > 0 && timedSamples < minSamples;
  if (current.targetMs != null) {
    if (current.avgResponseMs > 0) {
      gateParts.push(`${(current.avgResponseMs / 1000).toFixed(1)}s/${(current.targetMs / 1000).toFixed(1)}s speed`);
      if (needsTimedSamples) {
        gateParts.push(`${timedSamples}/${minSamples} timed Test`);
      }
    } else if (needsTimedSamples) {
      gateParts.push(`${timedSamples}/${minSamples} timed Test (≤${(current.targetMs / 1000).toFixed(1)}s target)`);
    } else {
      gateParts.push(`—/${(current.targetMs / 1000).toFixed(1)}s speed`);
    }
  }
  const hasSpeedGate = speedGated || current.targetMs != null;
  const recovery = describeRecovery(info);
  return (
    <div className="mt-3 space-y-1.5">
      <div className="flex items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-1.5 text-port-accent">
          <TrendingUp size={12} className="shrink-0" />
          <span>
            Level {info.level + 1} of {info.levels.length} · {info.label}
            {info.atHardest && info.currentMastered ? ' (mastered)' : ''}
          </span>
        </div>
        {recovery && (
          <span className={`shrink-0 text-[0.65rem] uppercase tracking-wide px-2 py-0.5 rounded-full ${
            recovery.tone === 'accent'
              ? 'bg-port-accent/15 text-port-accent'
              : 'bg-port-warning/15 text-port-warning'
          }`}>
            {recovery.badgeLabel}
          </span>
        )}
      </div>
      <div className="flex items-center gap-1" aria-hidden="true">
        {info.levels.map(l => (
          <span
            key={l.level}
            title={`${l.label}${l.mastered ? ' — mastered' : l.level === info.level ? ' — current' : ''}`}
            className={`h-1.5 flex-1 rounded-full ${
              l.mastered ? 'bg-port-success' : l.level === info.level ? 'bg-port-accent' : 'bg-port-border'
            }`}
          />
        ))}
      </div>
      {recovery && (
        <p className={`text-xs ${recovery.tone === 'accent' ? 'text-port-accent' : 'text-port-warning'}`}>
          {recovery.explanation}
        </p>
      )}
      <p className="text-xs text-port-text-muted">
        {gateParts.join(' · ')}. Advances after {hasSpeedGate ? `≥${pct}% accuracy and the speed target` : `sustained ≥${pct}% accuracy`} at this exact rung.{needsTimedSamples ? ' Untimed Train runs do not count toward the speed gate — run timed Test mode to unlock it.' : ''} {managedLabel} {managedVerb(managedLabel)} ignored while progressive is on.
      </p>
    </div>
  );
}

// Per-group "Enable all / Disable all" — a lighter-weight bulk action than the
// top-level presets, scoped to one domain's own card grid.
export function GroupBulkToggle({ groupLabel, onEnableAll, onDisableAll }) {
  return (
    <div className="flex items-center gap-2 text-xs">
      <button
        type="button"
        onClick={onEnableAll}
        className="text-port-accent hover:underline"
        aria-label={`Enable all ${groupLabel}`}
      >
        Enable all
      </button>
      <span className="text-port-text-muted">/</span>
      <button
        type="button"
        onClick={onDisableAll}
        className="text-port-text-muted hover:underline"
        aria-label={`Disable all ${groupLabel}`}
      >
        Disable all
      </button>
    </div>
  );
}

export default function DrillCard({
  type,
  meta,
  drillConfig,
  enabled,
  accent,
  onToggle,
  onUpdateField,
  adaptiveInfo,
  progressive,
  onToggleProgressive,
  progressInfo,
  progressUnavailable = false,
  managedFieldKeys = [],
  speedGated = false,
  managedLabel = 'Manual knobs',
  onPreviewHowItWorks,
  fieldErrors = [],
}) {
  // Label and description both come from the shared registries in constants.js —
  // the per-module META objects carry only the knobs, so a drill rename is one edit.
  const label = DRILL_LABELS[type];
  const supportsProgressive = typeof progressive === 'boolean';
  // Fields the ladder drives (hidden while progressive is on; shown in manual
  // mode). Multiplication hides only Max Digits; a cognitive drill hides every
  // difficulty knob (incl. the newly-exposed stimulusMs/showMs).
  const managed = new Set(managedFieldKeys);
  const hideManaged = supportsProgressive && progressive;
  const activeBorder = accent === 'accent-2' ? 'border-port-accent-2/30' : 'border-port-border';
  const toggleBg = accent === 'accent-2' ? 'bg-port-accent-2' : 'bg-port-accent';
  return (
    <div className={`bg-port-card border rounded-lg p-4 transition-colors ${
      enabled ? activeBorder : 'border-port-border/50'
    }`}>
      <div className="flex items-center justify-between gap-3 mb-3">
        <div>
          <h3 className="text-port-text font-medium">{label}</h3>
          <p className="text-port-text-muted text-xs">{DRILL_DESCRIPTIONS[type]}</p>
          {/* Outside the `enabled &&` blocks on purpose: previewing the rules is
              how you decide whether to switch a drill ON (issue #4732). */}
          {onPreviewHowItWorks && <CognitiveDrillHowItWorksButton type={type} onClick={onPreviewHowItWorks} />}
        </div>
        <ToggleSwitch size="sm" enabled={enabled} onChange={onToggle} ariaLabel={label} activeColor={toggleBg} />
      </div>

      {enabled && supportsProgressive && (
        <div className="flex items-center justify-between mb-3 py-2 px-3 bg-port-bg/50 rounded">
          <div>
            <span className="text-sm text-port-text">Progressive difficulty</span>
            <p className="text-xs text-port-text-muted">Difficulty rises only after exact-rung mastery.</p>
          </div>
          <ToggleSwitch size="sm" enabled={progressive} onChange={onToggleProgressive} ariaLabel={`Progressive difficulty — ${label}`} activeColor={toggleBg} />
        </div>
      )}

      {enabled && (
        <div className="grid grid-cols-2 gap-3">
          {meta.fields.filter(field => !(hideManaged && managed.has(field.key))).map(field => (
            <FormField key={field.key} label={field.label} labelClassName="text-xs text-port-text-muted mb-1 block">
              {field.type === 'select' ? (
                <select
                  value={drillConfig[field.key] ?? field.options?.[0]?.value ?? ''}
                  onChange={e => onUpdateField(field.key, e.target.value)}
                  className="w-full bg-port-bg border border-port-border rounded px-2 py-1.5 text-sm text-port-text focus:border-port-accent focus:outline-hidden"
                >
                  {(field.options || []).map(opt => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              ) : (
                <input
                  type="number"
                  min={COGNITIVE_PAIR_CONSTRAINTS[type]?.high.key === field.key ? dependentMin(type, drillConfig) : field.min}
                  max={field.max}
                  aria-invalid={fieldErrors.some(e => e.field === field.key) || undefined}
                  value={drillConfig[field.key] ?? ''}
                  onChange={e => onUpdateField(field.key, e.target.value)}
                  className="w-full bg-port-bg border border-port-border rounded px-2 py-1.5 text-sm text-port-text focus:border-port-accent focus:outline-hidden"
                />
              )}
            </FormField>
          ))}
        </div>
      )}

      {fieldErrors.map(e => (
        <p key={e.field} role="alert" className="text-xs text-port-error mt-2">{e.message}</p>
      ))}

      {enabled && supportsProgressive && progressive && (
        progressInfo
          ? <ProgressiveBadge info={progressInfo} speedGated={speedGated} managedLabel={managedLabel} />
          : progressUnavailable && (
            <p className="mt-3 text-xs text-port-warning">
              Ladder progress unavailable from this server. {managedLabel} {managedVerb(managedLabel)} managed automatically while progressive is on — turn Progressive off to edit manually.
            </p>
          )
      )}
      {enabled && !(supportsProgressive && progressive) && <AdaptiveBadge info={adaptiveInfo} />}
    </div>
  );
}
