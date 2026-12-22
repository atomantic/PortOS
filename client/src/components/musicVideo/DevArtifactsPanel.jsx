import { GUIDE_MIME_TYPES } from '../../../../server/lib/musicVideo/musicVideoGuideMimeTypes.js';
import { useState } from 'react';
import { Image as ImageIcon, Upload, FolderOpen, Check } from '../icons';
import Pill from '../ui/Pill.jsx';
import VideoArtifactThumbnail from './VideoArtifactThumbnail.jsx';
import DevArtifactPdfButton from './DevArtifactPdfButton.jsx';
import FilePickerButton from '../ui/FilePickerButton.jsx';
import { formatCount, plural, timeAgo } from '../../lib/formatters.js';
import { musicVideoDevArtifactAdapter } from '../devArtifacts/devArtifactAdapter.js';

const DEV_ARTIFACT_STATUS = {
  pending: { label: 'Pending review', tone: 'warning' },
  approved: { label: 'Approved', tone: 'success' },
  'changes-requested': { label: 'Changes requested', tone: 'error' },
};
/**
 * The review badge for an artifact. The sheet an approved Cast & Sets stage
 * names reads Approved: the stage's approval is the decision, and a version
 * saved after it (a catalog guide rebuild, an import) must not reopen review.
 */
export function devArtifactStatus(artifact, stage) {
  if (stage?.status === 'approved' && stage.artifactId === artifact.id) return DEV_ARTIFACT_STATUS.approved;
  return DEV_ARTIFACT_STATUS[artifact.status] || DEV_ARTIFACT_STATUS.pending;
}
/**
 * The project's development files ("ingredients") — the Cast & Sets sheet,
 * animatics, treatments, storyboards — with their review status. Opening one
 * navigates to its deep link (`/music-video/:projectId/:stage/dev/:artifactId`),
 * which shows it in the viewer drawer.
 *
 * `kinds` narrows the list to those artifact kinds (the Look step shows
 * only its own sheets); without `onUpload` the import control is left out.
 * With `onUseAsGuide(artifactId)` each usable sheet or image gets a
 * "Use as visual guide" action; `guideId` marks the one already chosen. `id`
 * makes the panel a scroll target. An HTML sheet can be exported as a PDF.
 *
 * Another owner passes an `adapter` (devArtifactAdapter.js) with its own file
 * route and kinds; `artifacts` replaces the project's list (an owner-side
 * filter), `toolbar` adds controls under the header, `renderCardExtra(artifact)`
 * adds a line to each card, and `gridClassName` fits a narrow dock pane.
 */
// MP4 tiles show the server's poster JPEG; when none could be made the route serves the video itself,
// which an <img> rejects, so fall back to the paused-video thumbnail.
function VideoTile({ src, fallbackSrc }) {
  const [failed, setFailed] = useState(false);
  return failed
    ? <VideoArtifactThumbnail src={fallbackSrc} className="h-full w-full" />
    : <img loading="lazy" src={src} alt="" onError={() => setFailed(true)} className="h-full w-full object-cover" />;
}

export function DevArtifactImport({ owner, idPrefix, onUpload, busy }) {
  const [kind, setKind] = useState('other');
  const upload = (e) => {
    const file = e.target.files?.[0];
    if (!file) return undefined;
    return onUpload(file, { kind, title: file.name.replace(/\.[^.]+$/, '') });
  };

  return (
    <div className="ml-auto flex min-w-0 flex-wrap items-center gap-2">
      <label htmlFor={`${idPrefix}-kind`} className="sr-only">Kind of file to import</label>
      <select id={`${idPrefix}-kind`} value={kind} onChange={(e) => setKind(e.target.value)} disabled={busy}
        className="min-w-0 max-w-full bg-port-bg border border-port-border rounded px-2 py-1 text-xs min-h-[44px] pointer-fine:sm:min-h-0">
        {Object.entries(owner.kindLabels).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
      </select>
      <FilePickerButton accept={owner.accept} onChange={upload} disabled={busy} ariaLabel="Import development file"
        className="flex items-center gap-1 text-sm text-port-accent min-h-[44px] pointer-fine:sm:min-h-0 px-1 cursor-pointer">
        <Upload size={14} aria-hidden="true" /> Import
      </FilePickerButton>
    </div>
  );
}

export default function DevArtifactsPanel({
  id = undefined, project, busy, onOpen, onUpload = null, onUseAsGuide = null, guideId = null, kinds = null, title = 'Development',
  emptyText = 'Check-in sheets, animatics and other working files', adapter = null, artifacts: shownArtifacts = null,
  total = null, compact = false, toolbar = null, renderCardExtra = null, gridClassName = 'grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-4',
}) {
  const owner = adapter || musicVideoDevArtifactAdapter(project.id);
  const artifacts = (shownArtifacts || project.devArtifacts || [])
    .filter((a) => !a.deleted && (!kinds || kinds.includes(a.kind)));
  // Paged results already have a stable order across page boundaries.
  if (total == null) artifacts.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  const idPrefix = `${owner.idPrefix}-${project.id}`;


  return (
    <section id={id} tabIndex={id ? -1 : undefined} style={id ? { scrollMarginTop: 'calc(var(--mv-header-h, 9rem) + 1rem)' } : undefined}
      className="bg-port-card border border-port-border rounded-lg p-3 space-y-2 min-w-0" aria-labelledby={`${idPrefix}-title`}>
      <div className="flex flex-wrap items-center gap-2">
        <FolderOpen size={16} className="text-port-accent shrink-0" aria-hidden="true" />
        <h3 id={`${idPrefix}-title`} className="text-sm font-medium">{title}</h3>
        <span className="text-xs text-port-text-muted">{artifacts.length
          ? (total > artifacts.length ? formatCount(artifacts.length) + ' of ' + plural(total, 'file') : plural(artifacts.length, 'file')) : emptyText}</span>
        {onUpload && (
          <DevArtifactImport owner={owner} idPrefix={idPrefix} onUpload={onUpload} busy={busy} />
        )}
      </div>
      {toolbar}
      {artifacts.length > 0 && (
        <ul className={gridClassName}>
          {artifacts.map((artifact) => {
            const Icon = owner.kindIcons[artifact.kind] || ImageIcon;
            const thumbUrl = owner.fileUrl(artifact.id, artifact.version, { size: 'thumb' });
            const status = devArtifactStatus(artifact, project.castAndSets);
            const open = artifact.openNotes ?? (artifact.notes || []).filter((n) => !n.resolvedAt).length;
            return (
              <li key={artifact.id} className="min-w-0 rounded border border-port-border p-2">
                <button type="button" onClick={() => onOpen(artifact.id)}
                  className="w-full min-w-0 space-y-1 text-left min-h-[44px] hover:bg-port-bg/60 rounded">
                  <span className={'flex items-center justify-center overflow-hidden rounded bg-port-bg ' + (compact && !artifact.missing ? 'float-left mr-2 mt-1 h-10 w-12' : 'aspect-video')}>
                    {artifact.missing ? <span className="px-1 text-center text-[11px] text-port-warning">File missing on this machine</span>
                      : artifact.mimeType?.startsWith('image/') ? <img loading="lazy" src={thumbUrl} alt="" className="h-full w-full object-cover" />
                      : artifact.mimeType === 'video/mp4' ? <VideoTile src={thumbUrl} fallbackSrc={owner.fileUrl(artifact.id, artifact.version)} />
                        : <Icon size={compact ? 18 : 28} className="text-port-text-muted" aria-hidden="true" />}
                  </span>
                  <span className={'block text-sm min-w-0 ' + (compact ? 'break-words' : 'truncate')} title={artifact.title}><span className="sr-only">Open </span>{artifact.title}</span>
                  <span className="text-[11px] text-port-text-muted">{owner.kindLabels[artifact.kind] || artifact.kind} · v{artifact.version}</span>{' '}
                  {open > 0 && <Pill size="xs" tone="accent">{open} open note{open === 1 ? '' : 's'}</Pill>}
                  <Pill size="xs" tone={status.tone}>{status.label}</Pill>{' '}
                  <span className="text-[11px] text-port-text-muted hidden sm:inline">{timeAgo(artifact.updatedAt)}</span>
                </button>
                {renderCardExtra?.(artifact)}
                {owner.pdf && artifact.mimeType === 'text/html' && <DevArtifactPdfButton projectId={project.id} artifact={artifact} className="mb-1 mr-1" />}
                {onUseAsGuide && (!artifact.mimeType || GUIDE_MIME_TYPES.includes(artifact.mimeType)) && (artifact.id === guideId
                  ? <Pill size="xs" tone="success"><Check size={11} className="inline" aria-hidden="true" /> Visual guide</Pill>
                  : (
                    <button type="button" disabled={busy} onClick={() => onUseAsGuide(artifact.id)} aria-label={`Use ${artifact.title} as visual guide`}
                      className="text-xs text-port-accent border border-port-border rounded px-2 min-h-[44px] pointer-fine:sm:min-h-0 sm:py-1 disabled:opacity-50">
                      Use as visual guide
                    </button>
                  ))}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
