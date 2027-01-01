/**
 * Matrix cell + verdict chip shared by the capability matrix and the (eagerly
 * loaded) Local Model Assessments table. Kept as a small leaf so the
 * ModelCapabilityTests panel can be lazy-loaded without dragging this along.
 */
import { Play, Check, X, AlertTriangle } from '../icons';
import Pill from '../ui/Pill';

// A verdict's colour and word. `null` is NOT a verdict — it means the test has
// not been run, which every caller renders as its own thing rather than folding
// into "failed".
const VERDICT_META = {
  passed: { label: 'passed', cls: 'text-emerald-400 border-emerald-400/40', Icon: Check },
  partial: { label: 'partial', cls: 'text-port-warning border-port-warning/40', Icon: AlertTriangle },
  failed: { label: 'failed', cls: 'text-port-error border-port-error/40', Icon: X },
};

function VerdictChip({ verdict, children, title }) {
  const meta = VERDICT_META[verdict];
  if (!meta) return null;
  // `bare` because the tone is per-verdict rather than one of Pill's semantic
  // trio — Pill still owns the shape, size and icon slot.
  return (
    <Pill tone="bare" size="xs" icon={meta.Icon} title={title} className={meta.cls}>
      {children || meta.label}
    </Pill>
  );
}

/**
 * One cell of the matrix — and the only control that opens the drawer.
 *
 * The four states are deliberately visually distinct: a result is coloured, an
 * unclaimed capability is a muted dash with the reason in its tooltip, a
 * blocked test says what PortOS cannot do, and an untested applicable pairing is
 * a button that offers the run. `label` names the test inside the chip itself,
 * for surfaces that list tests in a row rather than under a column header.
 */
function TestCell({ slot, onOpen, disabled, label, testName, modelName }) {
  if (!slot) return null;
  if (slot.state === 'not-applicable') {
    // A quiet dash keeps the matrix scannable; the model's own badges already
    // say what it lacks, and the reason stays in the tooltip and for readers.
    return (
      <span className="text-[11px] text-gray-500" title={slot.reason || 'not applicable'}>
        <span aria-hidden="true">–</span>
        <span className="sr-only">{slot.reason || 'not applicable'}</span>
      </span>
    );
  }
  if (slot.state === 'unavailable') {
    return <span className="text-[11px] text-gray-600 italic" title={slot.reason || undefined}>can&rsquo;t run here</span>;
  }
  const verdict = slot.result?.verdict || null;
  // The name starts with the chip's visible text, then says which test and model it runs.
  const visible = verdict ? label || slot.result.summary : label || 'not run';
  const name = modelName ? [visible, testName !== visible && testName, modelName].filter(Boolean).join(' ') : undefined;
  return (
    <button
      type="button"
      aria-label={name}
      onClick={onOpen}
      disabled={disabled}
      className="text-left pointer-coarse:min-h-11 disabled:opacity-50"
      title={slot.result ? slot.result.summary : `${label ? `${label} — not` : 'Not'} run yet. Open to see what this test does.`}
    >
      {verdict
        ? <VerdictChip verdict={verdict}>{label || slot.result.summary}</VerdictChip>
        : (
          <Pill tone="bare" size="xs" icon={Play} className="border-port-border text-gray-400 hover:border-port-accent hover:text-white transition-colors">
            {label || 'not run'}
          </Pill>
        )}
    </button>
  );
}

export { VerdictChip, TestCell };
