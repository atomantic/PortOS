import { useId } from 'react';
import { Lock, Shuffle } from '../icons';
import { CAST_FEATURES, CAST_FEATURE_HINT_MAX, castFeatureLabels } from '../../../../server/lib/conceptExplorer/castFeatures.js';
import { exploreFieldClass } from './ExplorerParts';

const HINTS = {
  face: 'Round cheeks, strong brow',
  age: 'Ages 35 to 50',
  hair: 'Short curly cuts',
  clothing: 'Vintage workwear',
  build: 'Tall and lean',
  facialHair: 'Light stubble',
  accessories: 'Wire-frame glasses',
};

export function FeatureSummary({ features, showHints = false }) {
  const locked = castFeatureLabels(features, 'lock', showHints);
  const vary = castFeatureLabels(features, 'explore', showHints);
  if (!locked.length && !vary.length) return null;
  return (
    <span className="block space-y-1 text-xs [overflow-wrap:anywhere]">
      {locked.length > 0 && <span className="block"><Lock size={12} className="inline" aria-hidden="true" /> Locked · {locked.join(', ')}</span>}
      {vary.length > 0 && <span className="block text-port-accent-text"><Shuffle size={12} className="inline" aria-hidden="true" /> Explore · {vary.join(', ')}</span>}
    </span>
  );
}

const toggleClass = 'inline-flex min-h-11 items-center gap-1 rounded-lg border border-port-border px-2 text-xs hover:border-port-accent focus-visible:ring-2 focus-visible:ring-port-accent aria-pressed:border-port-accent aria-pressed:bg-port-accent/15 aria-pressed:text-port-accent-text aria-pressed:font-semibold';

export default function ExplorerCastFeatures({ features, onChange, busy, branch = false }) {
  const id = useId();
  const toggle = (key, mode) => {
    const next = { ...features };
    if (next[key]?.mode === mode) delete next[key];
    else next[key] = { ...next[key], mode };
    onChange(next);
  };

  return (
    <details className="rounded-xl border border-port-border bg-port-card/40 text-sm">
      <summary className="min-h-11 cursor-pointer px-3 py-3">
        Cast features
        <FeatureSummary features={features} />
      </summary>
      <fieldset disabled={busy} className="min-w-0 space-y-2 px-3 pb-3">
        <legend className="sr-only">Cast feature choices</legend>
        <p className="text-xs text-gray-400">
          Lock keeps a feature from {branch ? 'the picked image' : 'your idea or reference'}. Choose Explore to vary only selected features. Tap again to clear.
        </p>
        {Object.entries(CAST_FEATURES).map(([key, label]) => {
          const choice = features[key];
          const lock = choice?.mode === 'lock';
          return (
            <div key={key} className="space-y-1">
              <div className="flex flex-wrap items-center justify-between gap-1">
                <span className="text-xs font-medium">{label}</span>
                <div className="flex gap-1">
                  <button type="button" aria-label={`Lock ${label}`} aria-pressed={lock} onClick={() => toggle(key, 'lock')} className={toggleClass}>
                    <Lock size={13} aria-hidden="true" /> Lock
                  </button>
                  <button type="button" aria-label={`Explore ${label}`} aria-pressed={choice?.mode === 'explore'} onClick={() => toggle(key, 'explore')} className={toggleClass}>
                    <Shuffle size={13} aria-hidden="true" /> Explore
                  </button>
                </div>
              </div>
              {choice && (
                <label htmlFor={`${id}-${key}`} className="block">
                  <span className="sr-only">{label} direction</span>
                  <input id={`${id}-${key}`} value={choice.hint ?? ''} maxLength={CAST_FEATURE_HINT_MAX}
                    placeholder={lock ? 'Optional fixed detail' : `Optional · ${HINTS[key]}`}
                    onChange={event => onChange({ ...features, [key]: { ...choice, hint: event.target.value } })}
                    className={`${exploreFieldClass} min-h-11`} />
                </label>
              )}
            </div>
          );
        })}
        {Object.keys(features).length > 0 && (
          <button type="button" onClick={() => onChange({})} className="min-h-11 rounded-lg border border-port-border px-3 text-xs hover:border-port-accent">Clear all features</button>
        )}
      </fieldset>
    </details>
  );
}
