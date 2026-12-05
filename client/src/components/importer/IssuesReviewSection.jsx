import { memo, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight } from '../icons';
import { formatCount } from '../../utils/formatters';
import { makePatcher } from './importerHelpers';

const IssueCard = memo(function IssueCard({ idx, issue, onPatch, arcRoles, seasonOptions, excerptLabel }) {
  // Local state, not lifted — keeps the collapse toggle off the issues array
  // so a card-internal click doesn't broadcast to every memoized sibling.
  const [proseExpanded, setProseExpanded] = useState(false);
  const proseLen = (issue.proseExcerpt || '').length;
  return (
    <div className="border border-port-border rounded p-3">
      <div className="grid grid-cols-1 sm:grid-cols-[80px_1fr_140px_140px] gap-3">
        <div>
          <label htmlFor={`iss-${idx}-pos`} className="block text-xs font-medium mb-1">Pos</label>
          <input
            id={`iss-${idx}-pos`}
            type="number"
            min="1"
            max="9999"
            // Display empty when state is undefined so the "auto" placeholder
            // honestly signals the service will pick the next free position
            // on commit (a rendered idx+1 would lie about the payload).
            value={issue.arcPosition ?? ''}
            placeholder="auto"
            onChange={(e) => onPatch(idx, {
              // `Number('') === 0` would land 0 in state and fail the `>= 1`
              // gate at commit — undefined triggers server auto-assign instead.
              arcPosition: e.target.value === '' ? undefined : Number(e.target.value),
            })}
            className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-sm"
          />
        </div>
        <div>
          <label htmlFor={`iss-${idx}-title`} className="block text-xs font-medium mb-1">Title</label>
          <input
            id={`iss-${idx}-title`}
            type="text"
            value={issue.title || ''}
            onChange={(e) => onPatch(idx, { title: e.target.value })}
            className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-sm"
          />
        </div>
        <div>
          <label htmlFor={`iss-${idx}-role`} className="block text-xs font-medium mb-1">Arc Role</label>
          <select
            id={`iss-${idx}-role`}
            value={issue.arcRole || ''}
            onChange={(e) => onPatch(idx, { arcRole: e.target.value || undefined })}
            className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-sm"
          >
            <option value="">—</option>
            {arcRoles.map((r) => <option key={r} value={r}>{r}</option>)}
          </select>
        </div>
        {seasonOptions ? (
          <div>
            <label htmlFor={`iss-${idx}-season`} className="block text-xs font-medium mb-1">Season</label>
            <select
              id={`iss-${idx}-season`}
              value={issue.seasonNumber == null ? '' : String(issue.seasonNumber)}
              onChange={(e) => onPatch(idx, {
                seasonNumber: e.target.value === '' ? undefined : Number(e.target.value),
              })}
              className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-sm"
            >
              {seasonOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
          </div>
        ) : <div />}
      </div>
      <label htmlFor={`iss-${idx}-syn`} className="block text-xs font-medium mb-1 mt-2">Synopsis</label>
      <textarea
        id={`iss-${idx}-syn`}
        value={issue.synopsis || ''}
        onChange={(e) => onPatch(idx, { synopsis: e.target.value })}
        className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-sm min-h-[50px]"
      />
      <div className="mt-2">
        <button
          type="button"
          onClick={() => setProseExpanded((v) => !v)}
          className="text-xs text-port-text-muted hover:text-port-text flex items-center gap-1"
          aria-expanded={proseExpanded}
          aria-controls={`iss-${idx}-prose`}
        >
          {proseExpanded ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
          {excerptLabel}: {formatCount(proseLen)} chars
          <span className="text-port-text-muted/70">— {proseExpanded ? 'click to collapse' : 'click to edit (verbatim from source)'}</span>
        </button>
        {proseExpanded && (
          <textarea
            id={`iss-${idx}-prose`}
            aria-label="Prose excerpt"
            value={issue.proseExcerpt || ''}
            onChange={(e) => onPatch(idx, { proseExcerpt: e.target.value })}
            // Monospace + tall default so the user sees enough lines to
            // trim/correct a boundary without re-running Analyze (which
            // burns 3 heavy-tier LLM calls). The textarea grows to fit
            // browser-native scrolling when proseExcerpt is large.
            className="w-full bg-port-bg border border-port-border rounded px-2 py-1 text-xs font-mono mt-2 min-h-[200px]"
            // Allow tab character entry rather than focus-traversal — the
            // user is editing prose, not navigating a form.
            spellCheck={false}
          />
        )}
      </div>
    </div>
  );
});

export default function IssuesReviewSection({ issues, setIssues, seasons, arcRoles, excerptLabel }) {
  const patchIssueAt = useMemo(() => makePatcher(setIssues), [setIssues]);
  // Memo'd so `seasonOptions`'s identity is stable across issue-only edits
  // — otherwise every keystroke would break React.memo on every IssueCard.
  // Drops numberless seasons because the dropdown can only offer
  // addressable ones; user can pick the lowest-numbered fallback while
  // they fix the numberless season's number in the Arc section.
  const seasonOptions = useMemo(() => {
    const numberedSeasons = seasons.filter((s) => Number.isFinite(s.number));
    if (numberedSeasons.length <= 1) return null;
    // Server's fallback is the lowest-numbered season — not array[0]
    // (sparsely-numbered seasons like [S2, S5, S99] make "first" lie).
    const fallbackSeason = [...numberedSeasons].sort((a, b) => a.number - b.number)[0];
    const fallbackLabel = `(lowest-numbered: S${fallbackSeason.number}${fallbackSeason.title ? ` — ${fallbackSeason.title}` : ''})`;
    return [
      { value: '', label: fallbackLabel },
      ...numberedSeasons.map((s) => ({ value: String(s.number), label: `S${s.number} — ${s.title || ''}` })),
    ];
  }, [seasons]);
  if (issues.length === 0) {
    return (
      <section className="bg-port-card border border-port-border rounded-lg p-4">
        <h2 className="text-lg font-semibold mb-2">Proposed Issues</h2>
        <p className="text-xs text-port-error">No issues proposed — the LLM did not split the source. Re-run analyze.</p>
      </section>
    );
  }
  return (
    <section className="bg-port-card border border-port-border rounded-lg p-4">
      <h2 className="text-lg font-semibold mb-3">Proposed Issues ({issues.length})</h2>
      <div className="space-y-3">
        {issues.map((it, idx) => (
          <IssueCard
            key={`issue-${idx}`}
            idx={idx}
            issue={it}
            onPatch={patchIssueAt}
            arcRoles={arcRoles}
            seasonOptions={seasonOptions}
            excerptLabel={excerptLabel}
          />
        ))}
      </div>
    </section>
  );
}
