import { useState, useEffect } from 'react';
import { ChevronRight, Calculator, BookOpen, GraduationCap, MessageCircle, Mic, Sparkles, Brain, Pause, Play, Check } from '../../icons';
import { DOMAINS, DRILL_TO_DOMAIN, DRILL_LABELS } from './constants';

// One entry per DOMAINS key — a domain missing here would make `Icon` resolve
// to undefined and crash the transition render (React error #130). The
// `|| ChevronRight` fallback below is the belt-and-suspenders guard, but keep
// this map in sync with DOMAINS so the real icon shows.
const DOMAIN_ICONS = {
  math: Calculator,
  memory: BookOpen,
  learn: GraduationCap,
  wordplay: MessageCircle,
  verbal: Mic,
  imagination: Sparkles,
  cognitive: Brain,
};

export default function DrillTransition({
  nextDrillType,
  drillIndex,
  drillCount,
  completedResults,
  onContinue,
  onFinishEarly = null,
  isBenchmark = false,
  error = null,
}) {
  const [countdown, setCountdown] = useState(3);
  // Explicit user pause (Pause/Resume button) vs. transient hover/focus pause —
  // tracked separately so releasing one doesn't silently un-pause another.
  // Hover and focus are ALSO tracked independently of each other (not
  // collapsed into one boolean): a mouseleave while a control inside the
  // card still holds keyboard focus must not resume the countdown, and vice
  // versa for blur while the mouse is still over the card. Any of the three
  // being true halts the countdown.
  const [manuallyPaused, setManuallyPaused] = useState(false);
  const [hoveringMouse, setHoveringMouse] = useState(false);
  const [hoveringFocus, setHoveringFocus] = useState(false);
  // A failed generation never auto-retries: the user reads the error and presses Continue.
  const paused = manuallyPaused || hoveringMouse || hoveringFocus || Boolean(error);
  // Fixed benchmarks require every protocol task to be submitted, so early-save
  // is only offered for non-benchmark runs with at least one completed drill.
  const canFinishEarly = Boolean(onFinishEarly) && !isBenchmark && completedResults.length > 0;

  const domainKey = DRILL_TO_DOMAIN[nextDrillType];
  const domain = domainKey ? DOMAINS[domainKey] : null;
  // Fall back to ChevronRight for any domain not in DOMAIN_ICONS — an
  // undefined element type here throws React error #130 and blanks the run page.
  const Icon = DOMAIN_ICONS[domainKey] || ChevronRight;

  // Auto-advance after 3 seconds, unless paused (manually or via hover/focus).
  useEffect(() => {
    if (paused) return;
    if (countdown <= 0) {
      onContinue();
      return;
    }
    const timer = setTimeout(() => setCountdown(c => c - 1), 1000);
    return () => clearTimeout(timer);
  }, [countdown, paused, onContinue]);

  return (
    <div
      className="max-w-lg mx-auto space-y-8"
      onMouseEnter={() => setHoveringMouse(true)}
      onMouseLeave={() => setHoveringMouse(false)}
      onFocus={() => setHoveringFocus(true)}
      onBlur={(e) => {
        // Only clear focus-pause once focus has left the whole transition card,
        // not just the individual button — a Tab between the Pause and Continue
        // buttons shouldn't flicker the countdown back on mid-transition. This
        // is independent of hoveringMouse, so leaving the card with the mouse
        // while a control still holds focus (or vice versa) can't resume it.
        if (!e.currentTarget.contains(e.relatedTarget)) setHoveringFocus(false);
      }}
    >
      {/* Completed domains summary */}
      {completedResults.length > 0 && (
        <div className="flex justify-center gap-3">
          {completedResults.map((r, i) => {
            const dk = DRILL_TO_DOMAIN[r.type];
            const d = dk ? DOMAINS[dk] : null;
            const sc = (r.score || 0) >= 80 ? 'text-port-success' : (r.score || 0) >= 50 ? 'text-port-warning' : 'text-port-error';
            return (
              <div key={i} className="flex flex-col items-center gap-1">
                <span className={`text-xs ${d?.color || 'text-gray-400'}`}>{d?.label || r.type}</span>
                <span className={`text-sm font-mono font-medium ${sc}`}>{r.score ?? '—'}</span>
              </div>
            );
          })}
        </div>
      )}

      {error && (
        <p role="alert" className="text-center text-sm text-port-error">
          Failed to generate drill: {error}. Your completed drills are kept.
        </p>
      )}

      {/* Next domain card */}
      <div className="text-center py-8">
        <div className={`inline-flex items-center justify-center w-16 h-16 rounded-2xl ${domain?.bgColor || 'bg-port-card'} mb-4`}>
          <Icon size={32} className={domain?.color || 'text-gray-400'} />
        </div>
        <div className="text-sm text-gray-500 mb-1">Up Next</div>
        <div className={`text-2xl font-bold ${domain?.color || 'text-white'}`}>
          {domain?.label || 'Next Drill'}
        </div>
        <div className="text-sm text-gray-500 mt-1">
          {DRILL_LABELS[nextDrillType] || nextDrillType}
        </div>
      </div>

      {/* Progress */}
      <div className="flex justify-center gap-2">
        {Array.from({ length: drillCount }, (_, i) => (
          <div
            key={i}
            className={`w-3 h-3 rounded-full ${
              i < drillIndex ? 'bg-port-success' :
              i === drillIndex ? 'bg-port-accent animate-pulse' :
              'bg-port-border'
            }`}
          />
        ))}
      </div>

      {/* Pause/Resume + Continue now controls */}
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={() => {
            setManuallyPaused(p => !p);
            // Explicitly clear the ambient focus-pause on every toggle rather
            // than blurring the button: many browsers (Chrome/Edge, Windows
            // Firefox) keep focus on a <button> after a click, so without
            // this, hoveringFocus would stay true forever once the button is
            // focused and clicking "Resume" would never actually resume.
            // Resetting the flag directly (instead of calling .blur()) keeps
            // real keyboard focus on the button — a keyboard user doesn't
            // lose their place — while still letting a later Tab-away-and-
            // back re-engage the ambient focus-pause normally.
            setHoveringFocus(false);
          }}
          aria-pressed={manuallyPaused}
          className="flex items-center gap-1.5 px-4 py-3 bg-port-card border border-port-border hover:border-port-accent text-gray-300 text-sm font-medium rounded-lg transition-colors shrink-0"
        >
          {manuallyPaused ? <Play size={16} /> : <Pause size={16} />}
          {manuallyPaused ? 'Resume' : 'Pause'}
        </button>
        <button
          type="button"
          onClick={onContinue}
          className="port-btn port-btn-primary flex-1 px-6 py-3"
        >
          {error ? 'Retry drill' : 'Continue now'} {!paused && countdown > 0 ? `(${countdown})` : ''}
        </button>
      </div>
      {canFinishEarly && (
        <button
          type="button"
          onPointerDown={() => setManuallyPaused(true)}
          onClick={onFinishEarly}
          className="port-btn port-btn-secondary w-full justify-center px-4 py-2.5 text-sm"
        >
          <Check size={16} />
          Finish &amp; save completed drills
        </button>
      )}
      {paused && !error && (
        <p className="text-center text-xs text-gray-500">
          {manuallyPaused ? 'Paused' : 'Paused — hover or focus'} · auto-advance stopped
        </p>
      )}
    </div>
  );
}
