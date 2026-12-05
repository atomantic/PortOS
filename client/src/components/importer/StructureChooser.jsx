// Lets the user pick how the import is structured: one graphic-novel volume
// holding every issue as a chapter/act, vs the LLM's multi-volume breakdown.
// Switching is a structural reset (re-derives seasons + issues), so the copy
// warns that per-issue edits are discarded.
export default function StructureChooser({ mode, onChange, issueCount, seasonCount }) {
  const opt = (value, title, desc) => {
    const active = mode === value;
    return (
      <label
        className={`flex-1 cursor-pointer rounded-lg border p-3 transition-colors ${
          active ? 'border-port-accent bg-port-accent/10' : 'border-port-border bg-port-bg hover:border-port-accent/40'
        }`}
      >
        <div className="flex items-center gap-2">
          <input
            type="radio"
            name="import-structure"
            checked={active}
            onChange={() => onChange(value)}
            className="accent-port-accent"
          />
          <span className="text-sm font-medium">{title}</span>
        </div>
        <p className="text-xs text-port-text-muted mt-1 ml-6">{desc}</p>
      </label>
    );
  };
  return (
    <div className="bg-port-card border border-port-border rounded-lg p-4 space-y-2">
      <div className="text-xs uppercase tracking-wider text-port-text-muted">Structure</div>
      <div className="flex flex-col md:flex-row gap-2">
        {opt('single', 'Single volume (graphic novel)',
          `One volume holding all ${issueCount} issue${issueCount === 1 ? '' : 's'} as chapters/acts. The extracted volume descriptions become the issue synopses.`)}
        {opt('multi', 'Multi-volume series',
          `Keep the ${seasonCount || 'extracted'} volume${seasonCount === 1 ? '' : 's'} the LLM proposed as separate books.`)}
      </div>
      <p className="text-[11px] text-port-text-muted italic">Switching re-derives the structure below and discards per-issue title/synopsis edits.</p>
    </div>
  );
}
