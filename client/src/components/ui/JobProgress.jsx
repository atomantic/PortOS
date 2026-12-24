/**
 * JobProgress — a running job: its stage in words, the number, a bar and Cancel, where only the stage is announced to a screen reader.
 *
 * `role="status"` reads its whole text again on every change, so a percent, a step count or an elapsed time inside it
 * talks without a stop, and a button inside it is read each time. Put those beside the region.
 *
 *   label    — the stage. A server message that carries its own numbers ("Downloading 45%") is shown as written.
 *   percent  — 0..100, or `null`/`undefined` when unknown: then there is no number and no bar.
 *   detail   — a count or an elapsed time, shown after the number.
 *   barLabel — the bar's accessible name.
 *
 * Use `JobStage` alone where the layout is special: it is the live part, and the caller puts the rest beside it.
 */

import InlineStatus from './InlineStatus.jsx';
import ProgressBar from './ProgressBar.jsx';

const AMOUNT = '~?\\d[\\d.,]*\\s*(?:%|[KMGT]i?B(?:/s)?\\b|bytes\\b)';
const COUNT = '~?\\d[\\d.,]*\\s*(?:[KMGT]i?B|bytes)?\\s*(?:/|of)\\s*~?\\d[\\d.,]*(?:\\s*(?:[KMGT]i?B|bytes)\\b)?';
const CHANGING = new RegExp(`${COUNT}|${AMOUNT}`, 'g');

/** The words of a progress message without its percents, counts and sizes, so two messages of one stage are equal. */
export function stageWords(message) {
  return message
    .replace(CHANGING, '')
    .replace(/\(\s*[,·/]?\s*\)/g, '')
    .replace(/\s+/g, ' ')
    .replace(/\s+([.,:;…])/g, '$1')
    .replace(/[\s:,·—–-]+$/, '')
    .trim();
}

export function JobStage({ label, className = '', ...rest }) {
  const text = String(label ?? '');
  const stage = stageWords(text) || text;
  const split = stage !== text;
  return (
    <>
      <InlineStatus iconSize={12} className={className} {...rest}>{split ? <span className="sr-only">{stage}</span> : text}</InlineStatus>
      {split && <span className={`min-w-0 break-words ${className}`.trim()}>{text}</span>}
    </>
  );
}

export default function JobProgress({
  label, percent, detail, barLabel = 'Progress', icon, spin, className = '',
  onCancel, cancelLabel = 'Cancel', cancelAriaLabel, cancelDisabled = false, cancelClassName = 'port-btn port-btn-secondary', cancelRef,
}) {
  const known = percent !== null && percent !== undefined;
  return (
    <span className={`inline-flex min-w-0 flex-wrap items-center gap-2 ${className}`.trim()}>
      <JobStage label={label} icon={icon} spin={spin} />
      {known && <span className="tabular-nums">{Math.round(percent)}%</span>}
      {detail && <span className="tabular-nums">{detail}</span>}
      {known && <span className="w-24 shrink-0"><ProgressBar percent={percent} label={barLabel} track="border" /></span>}
      {onCancel && (
        <button ref={cancelRef} type="button" className={cancelClassName} disabled={cancelDisabled} aria-label={cancelAriaLabel} onClick={onCancel}>
          {cancelLabel}
        </button>
      )}
    </span>
  );
}
