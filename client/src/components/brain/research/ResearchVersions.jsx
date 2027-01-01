/** Every saved version of a report, newest first. */
import { Link } from '../../../lib/router/index.js';
import { RESEARCH_MAX_VERSIONS } from '../../../../../server/lib/brain/researchSpec.js';
import { formatDateTime, plural } from '../../../lib/formatters';
import Pill from '../../ui/Pill.jsx';
import { RESEARCH_STATUS_PILL } from './researchStatus.js';

export default function ResearchVersions({ report }) {
  if (report.versions.length < 2) return null;
  return (
    <section aria-labelledby="research-versions" className="space-y-2">
      <h3 id="research-versions" className="text-base font-semibold text-port-text">Versions</h3>
      <ul className="divide-y divide-port-border rounded border border-port-border bg-port-card">
        {report.versions.map((version) => {
          const { label, tone } = RESEARCH_STATUS_PILL[version.status];
          const current = version.id === report.id;
          return (
            <li key={version.id} className="flex flex-wrap items-center gap-2 p-2 text-sm">
              <Link to={`/brain/research/${version.id}`} aria-current={current ? 'page' : undefined}
                className={current ? 'font-semibold text-port-text' : 'text-port-accent hover:underline'}>{formatDateTime(version.createdAt)}</Link>
              <Pill tone={tone}>{label}</Pill>
              {version.pinned && <Pill>Pinned</Pill>}
              <span className="text-xs text-port-text-muted">
                {[version.sourceCount !== null && plural(version.sourceCount, 'source'), version.scheduled && 'on schedule'].filter(Boolean).join(', ')}
              </span>
            </li>
          );
        })}
      </ul>
      <p className="text-xs text-port-text-muted">PortOS keeps the newest {RESEARCH_MAX_VERSIONS} complete versions, the newest {RESEARCH_MAX_VERSIONS} that did not complete, and every pinned one.</p>
    </section>
  );
}
