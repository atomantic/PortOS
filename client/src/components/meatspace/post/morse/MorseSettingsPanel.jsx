import { useId, useRef, useState } from 'react';
import { RefreshCw } from '../../../icons';
import { streakGlyph } from '../../../../lib/streakGlyph.js';
import {
  MIN_ADVANCE_EFFECTIVE_WPM,
  MORSE_MATERIAL_MODES,
  formatMorseMaterialLabel,
  getMorseMaterialAvailability,
  getMorseMaterialFallbackNotice,
} from '../../../../lib/morsePractice.js';
import InlineConfirmRow from '../../../ui/InlineConfirmRow';
import ListLoadError from '../../../ui/ListLoadError';
import { KOCH_ORDER } from './morseData';

function SliderRow({ label, value, min, max, step = 1, onChange, suffix = '', hint, hintClassName = 'text-port-text-muted' }) {
  // The row already shows the label; pair it to the slider rather than
  // duplicating it into an aria-label. Wrapping instead would pull the live
  // value readout beside it into the accessible name.
  const sliderId = useId();
  return (
    <div>
      <div className="flex items-center justify-between mb-1">
        <label htmlFor={sliderId} className="text-xs text-gray-400 uppercase tracking-wide">{label}</label>
        <span className="text-sm text-white font-mono">{value}{suffix && ` ${suffix}`}</span>
      </div>
      <input
        id={sliderId}
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="w-full accent-port-accent"
      />
      {hint && <p className={`text-[10px] ${hintClassName} mt-1`}>{hint}</p>}
    </div>
  );
}

export default function MorseSettingsPanel({ prefs, updatePrefs, onResetProgress, trainingStats, progress, levelState, onRetryLevel }) {
  const adaptiveId = useId();
  const materialId = useId();
  const [confirmingReset, setConfirmingReset] = useState(false);
  const resetButtonRef = useRef(null);
  const materialAvailability = getMorseMaterialAvailability({ kochOrder: KOCH_ORDER, kochLevel: prefs.kochLevel });
  const materialFallbackNotice = getMorseMaterialFallbackNotice({ materialMode: prefs.materialMode, availability: materialAvailability });
  const belowAdvanceSpeed = prefs.effectiveWpm < MIN_ADVANCE_EFFECTIVE_WPM;
  return (
    <div className="bg-port-card border border-port-border rounded-lg p-4 grid grid-cols-1 sm:grid-cols-3 gap-4">
      <SliderRow
        label="WPM"
        value={prefs.wpm}
        min={5}
        max={35}
        onChange={(v) => updatePrefs({ wpm: v })}
        suffix="wpm"
      />
      <SliderRow
        label="Farnsworth"
        value={prefs.effectiveWpm}
        min={5}
        max={prefs.wpm}
        onChange={(v) => updatePrefs({ effectiveWpm: v })}
        suffix="wpm"
        hint={`Effective speed (≤ WPM). Koch advancement needs ${MIN_ADVANCE_EFFECTIVE_WPM}+ WPM effective speed.`}
        hintClassName={belowAdvanceSpeed ? 'text-port-warning font-medium' : 'text-port-text-muted'}
      />
      <SliderRow
        label="Tone"
        value={prefs.hz}
        min={400}
        max={1000}
        step={10}
        onChange={(v) => updatePrefs({ hz: v })}
        suffix="Hz"
      />
      <div className="sm:col-span-2">
        <label htmlFor={materialId} className="block text-xs text-gray-400 uppercase tracking-wide mb-1">Material</label>
        <select
          id={materialId}
          value={prefs.materialMode}
          onChange={(e) => updatePrefs({ materialMode: e.target.value })}
          className="w-full bg-port-bg border border-port-border rounded px-2 py-1.5 text-sm text-white"
        >
          {MORSE_MATERIAL_MODES.map((materialMode) => {
            const info = materialAvailability[materialMode];
            const label = formatMorseMaterialLabel(materialMode);
            const optionLabel = info && !info.unlocked && info.unlockLevel != null
              ? `${label} (unlocks at Koch ${info.unlockLevel})`
              : label;
            return (
              <option key={materialMode} value={materialMode} disabled={info ? !info.unlocked : false}>
                {optionLabel}
              </option>
            );
          })}
        </select>
        {materialFallbackNotice && (
          <p className="text-[11px] text-port-warning mt-1" role="status">
            {materialFallbackNotice}
          </p>
        )}
      </div>
      <label htmlFor={adaptiveId} className="flex items-center gap-2 text-xs text-gray-300 pt-5 cursor-pointer">
        <input id={adaptiveId} type="checkbox" checked={prefs.adaptivePractice} onChange={(e) => updatePrefs({ adaptivePractice: e.target.checked })} className="accent-port-accent" />
        Adaptive practice
      </label>
      <div className="sm:col-span-3 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 text-xs text-gray-500 border-t border-port-border pt-3">
        <div>
          {levelState === 'error' ? (
            <ListLoadError what="Koch level" onRetry={onRetryLevel} className="mb-2" />
          ) : (
            <>
              Koch level: <span className="text-white font-mono">{prefs.kochLevel}</span> /{' '}
              <span className="text-gray-400">{KOCH_ORDER.length}</span> ·{' '}
              Best round: <span className="text-white font-mono">{prefs.bestAccuracy}%</span>
            </>
          )}
          {trainingStats && (
            <>
              {' '}· <span aria-hidden="true">{streakGlyph(trainingStats.currentStreak)}</span> Training streak:{' '}
              <span className="text-white font-mono">{trainingStats.currentStreak}</span>d
              {trainingStats.morseSessions > 0 && (
                <>
                  {' '}· Morse logged: <span className="text-white font-mono">{trainingStats.morseSessions}</span>
                  {trainingStats.morseAccuracy != null && (
                    <> (<span className="text-white font-mono">{trainingStats.morseAccuracy}%</span> avg)</>
                  )}
                </>
              )}
            </>
          )}
          {progress?.practiceAccuracy?.targeted?.attempts > 0 && (
            <> · Targeted: <span className="text-white font-mono">{progress.practiceAccuracy.targeted.accuracy}%</span> vs coverage <span className="text-white font-mono">{progress.practiceAccuracy.coverage.accuracy == null ? '—' : `${progress.practiceAccuracy.coverage.accuracy}%`}</span></>
          )}
        </div>
        {!confirmingReset && (
          <button
            ref={resetButtonRef}
            type="button"
            onClick={() => setConfirmingReset(true)}
            className="flex items-center gap-1 pointer-coarse:min-h-11 text-gray-400 hover:text-port-error transition-colors"
          >
            <RefreshCw size={12} /> Reset progress
          </button>
        )}
      </div>
      {confirmingReset && (
        <InlineConfirmRow
          className="sm:col-span-3"
          tone="error"
          autoFocus
          dismissOnEscape
          returnFocusRef={resetButtonRef}
          question="Reset synced Koch level and best accuracy?"
          confirmText="Reset progress"
          onConfirm={() => {
            onResetProgress();
            setConfirmingReset(false);
          }}
          onCancel={() => setConfirmingReset(false)}
        />
      )}
    </div>
  );
}
