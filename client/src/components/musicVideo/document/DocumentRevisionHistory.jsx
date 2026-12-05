import { useId } from 'react';
import { formatDateTime } from '../../../utils/formatters.js';
import CompositionPreviewPlayer from '../CompositionPreviewPlayer.jsx';
import StageSection from '../StageSection.jsx';
import { compactButtonClass as buttonCls } from '../controlClasses.js';

export default function DocumentRevisionHistory({ notes, project, audioUrl, openVersion, onOpenVersion }) {
  const scrubId = useId();
  const bySection = new Map();
  for (const revision of [...notes].reverse()) {
    for (const section of revision.sections) {
      if (!bySection.has(section.id)) bySection.set(section.id, { label: section.label, versions: [] });
      bySection.get(section.id).versions.push({ revision, startSec: section.startSec });
    }
  }
  return (
    <StageSection id="mv-doc-revision-history" title="Director notes">
      {Array.from(bySection, ([id, { label, versions }]) => (
        <div key={id} className="rounded border border-port-border p-2">
          <h4 className="text-sm font-medium text-port-text">{label || id}</h4>
          <ul className="divide-y divide-port-border">
            {versions.map(({ revision, startSec }) => (
              <li key={revision.directory} className="space-y-1 py-2 text-xs">
                <p className="whitespace-pre-wrap break-words text-port-text">{revision.note}</p>
                <div className="flex flex-wrap items-center gap-2 text-port-text-muted">
                  <time dateTime={revision.createdAt}>{formatDateTime(revision.createdAt)}</time>
                  {[revision.providerId, revision.model].filter(Boolean).join(' / ')}
                  <button type="button" className={buttonCls} onClick={() => onOpenVersion({
                    directory: revision.directory, updatedAt: revision.createdAt, startSec,
                  })}>Open version</button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      ))}
      {openVersion && <div className="space-y-2 rounded border border-port-border p-2">
        <button type="button" className={buttonCls} onClick={() => onOpenVersion(null)}>Close version</button>
        <CompositionPreviewPlayer key={`${openVersion.directory}-${openVersion.startSec}`} project={project} audioUrl={audioUrl}
          documentVersion={openVersion} scrubId={scrubId} seekRequest={{ t: openVersion.startSec, n: 1 }} />
      </div>}
    </StageSection>
  );
}
