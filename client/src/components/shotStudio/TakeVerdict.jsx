const VERDICT_TONE = { pass: 'bg-port-success/20 text-port-success', fail: 'bg-port-error/20 text-port-error', unverified: 'bg-port-warning/20 text-port-warning' };
const VERDICT_LABEL = { pass: 'Checked', fail: 'Issues', unverified: 'Unclear' };

/** A check's short verdict; `issues` are the checks to show when the badge is opened. */
export const takeVerdict = (verdict, issues) => ({ label: VERDICT_LABEL[verdict], tone: verdict, issues });

export function TakeVerdictBadge({ name, title, verdict, open, onToggle }) {
  return (
    <div className="flex flex-wrap items-center gap-1 text-[10px] text-port-text-muted" title={title}>
      {verdict.issues.length ? (
        <button type="button" onClick={onToggle} aria-expanded={open}
          aria-label={`${verdict.label} (${verdict.issues.length}) for ${name.toLowerCase()}`}
          className={`rounded px-1 pointer-coarse:min-h-11 ${VERDICT_TONE[verdict.tone]}`} title="Show what the check found">
          {verdict.label} ({verdict.issues.length})
        </button>
      ) : <span className={`rounded px-1 ${VERDICT_TONE[verdict.tone]}`} title="A vision check found it matches the shot">{verdict.label}</span>}
    </div>
  );
}

export function TakeVerdictIssues({ verdict }) {
  return (
    <ul className="space-y-0.5 text-[10px] text-port-warning">
      {verdict.issues.map((check) => <li key={check.id} className="break-words">{check.note}</li>)}
    </ul>
  );
}
