// Fact-checking opt-in + author fact reference (#1588). When the series is flagged
// fact-critical AND a non-empty reference is supplied, the gated research.fact-accuracy
// editorial check reconciles the prose against these documented real-world facts.
// Both fields persist on Save (factCritical / factReference are in ARC_FLUSH_FIELDS).
// The toggle is htmlFor/id paired; the textarea is only meaningful (and shown
// prominently) once the toggle is on, so it stays collapsed for pure-fantasy series.
import LimitedTextarea from '../../ui/LimitedTextarea.jsx';

export const FACT_REFERENCE_LIMIT = 8000;

export default function FactReferenceSection({ series, patchSeries }) {
  const factCritical = series.factCritical === true;
  return (
    <div className="block">
      <h3 className="text-xs uppercase tracking-wider text-gray-500 mb-2">Fact accuracy (grounded series)</h3>
      <label htmlFor="fact-critical" className="flex items-start gap-2 cursor-pointer mb-2">
        <input
          id="fact-critical"
          type="checkbox"
          checked={factCritical}
          onChange={(e) => patchSeries({ factCritical: e.target.checked })}
          className="mt-0.5 accent-port-accent"
        />
        <span className="text-xs text-gray-300">
          Fact-critical series
          <span className="block text-[11px] text-gray-500">
            Enable the real-world fact-accuracy editorial check. Leave off for pure fantasy, where the check would second-guess deliberate invention.
          </span>
        </span>
      </label>
      {factCritical && (
        <label htmlFor="fact-reference" className="block">
          <span className="block text-xs uppercase tracking-wider text-gray-500 mb-1">Fact reference (real-world ground truth)</span>
          <LimitedTextarea
            id="fact-reference"
            value={series.factReference || ''}
            onChange={(e) => patchSeries({ factReference: e.target.value })}
            rows={5}
            className="w-full px-3 py-2 bg-port-bg border border-port-border rounded text-white"
            limit={FACT_REFERENCE_LIMIT}
            placeholder="Documented real-world facts the prose must respect: geography, dates, technology timelines, physical/physiological limits. The fact-accuracy check flags prose claims that contradict what you write here."
          />
        </label>
      )}
    </div>
  );
}
