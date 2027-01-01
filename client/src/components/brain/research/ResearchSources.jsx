/** A report's sources, and what PortOS found when it looked for each quote on its page. */
import { SOURCE_CHECK_RESULTS } from '../../../../../server/lib/brain/researchSpec.js';
import { formatCount, formatDateTime, plural } from '../../../lib/formatters';
import { isHttpUrl } from '../../../lib/urlNormalize.js';
import Pill from '../../ui/Pill.jsx';

const [FOUND, NOT_FOUND, UNCHECKED] = SOURCE_CHECK_RESULTS;
const CHECK_PILL = {
  [FOUND]: { label: 'Quote found', tone: 'success' },
  [NOT_FOUND]: { label: 'Quote not found', tone: 'warning' },
  [UNCHECKED]: { label: 'Could not check', tone: 'muted' },
};
const NOT_CHECKED = { label: 'Not checked', tone: 'muted' };

const sourceElementId = (number) => `research-source-${number}`;
export function showSource(number) {
  const element = document.getElementById(sourceElementId(number));
  element?.scrollIntoView({ block: 'center' });
  element?.focus({ preventScroll: true });
}

/** The count over a report, and the control that looks again. */
export function SourceCheckSummary({ sources, checking, onCheck }) {
  const checked = sources.filter((source) => source.check);
  const count = (result) => checked.filter((source) => source.check.result === result).length;
  const notFound = count(NOT_FOUND);
  const unchecked = count(UNCHECKED);
  let summary = 'Sources have not been checked.';
  if (checking) summary = 'Checking sources…';
  else if (checked.length) {
    summary = [
      `${formatCount(count(FOUND))} of ${plural(sources.length, 'quote')} found`,
      notFound && `${formatCount(notFound)} not found`,
      unchecked && `${formatCount(unchecked)} could not be checked`,
    ].filter(Boolean).join(', ');
  }
  return (
    <div className="space-y-1 rounded border border-port-border bg-port-card p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p role="status" className="text-sm text-port-text">{summary}</p>
        <button type="button" className="port-btn port-btn-secondary" disabled={checking} onClick={onCheck}>{checked.length ? 'Check again' : 'Check sources'}</button>
      </div>
      <p className="text-xs text-port-text-muted">
        {checked.length > 0 && !checking && `Checked ${formatDateTime(checked[0].check.checkedAt)}. `}
        “Quote found” means only that the words are on the page, not that the claim is right. “Could not check” is not a fault of the source: many sites refuse automated readers.
      </p>
    </div>
  );
}

export default function ResearchSources({ sources }) {
  return (
    <section aria-labelledby="research-sources">
      <h3 id="research-sources" className="mb-2 text-base font-semibold text-port-text">Sources</h3>
      <ol className="space-y-3">
        {sources.map(({ number, title, url, quote, check }) => {
          const { label, tone } = check ? CHECK_PILL[check.result] : NOT_CHECKED;
          return (
            <li key={number} id={sourceElementId(number)} tabIndex={-1} className="flex gap-2 rounded text-sm focus:outline-hidden focus:ring-2 focus:ring-port-accent">
              <span className="shrink-0 text-port-text-muted">[{number}]</span>
              <div className="min-w-0 break-words">
                {isHttpUrl(url)
                  ? <a href={url} target="_blank" rel="noopener noreferrer" className="text-port-accent hover:underline">{title}</a>
                  : <span className="text-port-text">{title}</span>}
                <p className="break-all text-xs text-port-text-muted">{url}</p>
                <blockquote className="mt-1 border-l-2 border-port-border pl-2 text-xs text-port-text">{quote}</blockquote>
                <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-port-text-muted">
                  <Pill tone={tone}>{label}</Pill>
                  {check?.reason && <span>{check.reason}</span>}
                  {check?.excerpt && <span className="min-w-0 break-words">On the page: {check.excerpt}</span>}
                </div>
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
