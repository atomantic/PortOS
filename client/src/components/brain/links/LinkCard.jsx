import { Link } from '../../../lib/router/index.js';
import { useDraggable } from '../../../lib/dnd/index.js';
import { brainScanReportPath } from '../../../services/apiBrain.js';
import {
  AlertCircle,
  AlertTriangle,
  Check,
  Download,
  Edit2,
  ExternalLink,
  FolderOpen,
  GitBranch,
  GripVertical,
  Lightbulb,
  Link2,
  RefreshCw,
  Save,
  ShieldCheck,
  Skull,
  Tag,
  Trash2,
  X,
} from '../../icons';
import BrailleSpinner from '../../BrailleSpinner';
import InlineConfirmRow from '../../ui/InlineConfirmRow';
import SourceWatchButton from '../watches/SourceWatchButton.jsx';
import RepoRestudyPanel from '../RepoRestudyPanel';
import { isSafeHref } from '../../../lib/isSafeHref.js';
import { timeAgo } from '../../../lib/formatters';
import { LINK_KIND } from './bucketDnd';
import { hasScanReport } from './useBrainLinksState';
import useSwapFocus from '../../../hooks/useSwapFocus.js';

const REPO_TYPE_COLOR = 'bg-purple-500/20 text-purple-400 border-purple-500/30';

const LINK_TYPE_COLORS = {
  repo: REPO_TYPE_COLOR,
  // Pre-multi-host records still carry `github`; migration 330 renames the
  // stored value but a peer on older code can still federate one in.
  github: REPO_TYPE_COLOR,
  article: 'bg-blue-500/20 text-blue-400 border-blue-500/30',
  documentation: 'bg-green-500/20 text-green-400 border-green-500/30',
  tool: 'bg-yellow-500/20 text-yellow-400 border-yellow-500/30',
  reference: 'bg-cyan-500/20 text-cyan-400 border-cyan-500/30',
  other: 'bg-gray-500/20 text-gray-400 border-gray-500/30',
};

const CLONE_STATUS_STYLES = {
  none: '',
  pending: 'text-port-warning',
  cloning: 'text-port-accent animate-pulse',
  cloned: 'text-port-success',
  failed: 'text-port-error',
};

/**
 * Drag source for a link-list row: the drag handle's `attributes`/`listeners` must be
 * spread on a real focusable element (not the whole row, which also hosts
 * click targets like Edit/Delete/Open), so the grip icon becomes a dedicated
 * handle — the same shape as `LibraryPane.jsx`'s `WorkRow` and
 * `KanbanBoard.jsx`'s `DraggableTicket`. Its `data.bucketId`/`index` are
 * always null: a list row isn't rendered inside any one bucket's order, so a
 * keyboard pickup here always enters bucket order fresh (see
 * `bucketDnd.js`'s fallback for "no current position").
 */
function LinkDragHandle({ link, disabled }) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, isDragging } = useDraggable({
    id: `link-list:${link.id}`,
    data: { kind: LINK_KIND, link, bucketId: null, index: null },
    disabled,
  });
  return (
    <button
      type="button"
      ref={(node) => { setNodeRef(node); setActivatorNodeRef(node); }}
      {...attributes}
      {...listeners}
      disabled={disabled}
      className={`port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 shrink-0 mt-0.5 flex items-center justify-center touch-none text-gray-600 hover:text-gray-400 ${
        disabled ? 'cursor-not-allowed opacity-50' : 'cursor-grab active:cursor-grabbing'
      } ${isDragging ? 'opacity-30' : ''}`}
      aria-label={`Drag ${link.title} to a bucket`}
      title="Drag to a bucket"
    >
      <GripVertical size={16} />
    </button>
  );
}

export default function LinkCard({
  link,
  buckets,
  watch,
  isEditing,
  editForm,
  onEditFormChange,
  isConfirmingDelete,
  isScanning,
  isStudying,
  onOpenWatch,
  onEdit,
  onSaveEdit,
  onCancelEdit,
  onRequestDelete,
  onConfirmDelete,
  onCancelDelete,
  onAssignLink,
  onClone,
  onOpenFolder,
  onPull,
  onToggleStudy,
  onCloseStudy,
  onRepoStudyQueued,
  onScan,
}) {
  const hasSafeUrl = isSafeHref(link.url);
  const editRef = useSwapFocus(isEditing);

  return (
    <div className="p-4 bg-port-card border border-port-border rounded-lg">
      {/* Header row */}
      <div className="flex flex-wrap items-start gap-x-2 gap-y-1 sm:flex-nowrap sm:justify-between sm:gap-3 mb-2">
        {!isEditing && <LinkDragHandle link={link} />}
        {isEditing ? (
          <div className="flex-1 space-y-2">
            <div>
              <label htmlFor={`link-url-${link.id}`} className="block text-xs text-gray-400 mb-1">URL</label>
              <input
                id={`link-url-${link.id}`}
                type="url"
                value={editForm.url}
                onChange={(e) => onEditFormChange({ ...editForm, url: e.target.value })}
                className="w-full px-2 py-1 bg-port-bg border border-port-border rounded text-white text-sm"
                placeholder="https://example.com"
              />
            </div>
            <div>
              <label htmlFor={`link-title-${link.id}`} className="block text-xs text-gray-400 mb-1">Title</label>
              <input
                id={`link-title-${link.id}`}
                type="text"
                value={editForm.title}
                onChange={(e) => onEditFormChange({ ...editForm, title: e.target.value })}
                className="w-full px-2 py-1 bg-port-bg border border-port-border rounded text-white text-sm"
                placeholder="Title"
                autoFocus
              />
            </div>
            <textarea
              aria-label="Description"
              value={editForm.description}
              onChange={(e) => onEditFormChange({ ...editForm, description: e.target.value })}
              className="w-full px-2 py-1 bg-port-bg border border-port-border rounded text-white text-sm resize-none"
              placeholder="Description (optional)"
              rows={2}
            />
            <div>
              <label htmlFor={`link-note-${link.id}`} className="block text-xs text-gray-400 mb-1">
                Why are you saving this? <span className="text-gray-600">(optional)</span>
              </label>
              <textarea
                id={`link-note-${link.id}`}
                value={editForm.note}
                onChange={(e) => onEditFormChange({ ...editForm, note: e.target.value })}
                className="w-full px-2 py-1 bg-port-bg border border-port-border rounded text-white text-sm resize-y"
                placeholder="Why are you saving this link?"
                rows={2}
              />
            </div>
            <div className="flex gap-2">
              <select
                aria-label="Link type"
                value={editForm.linkType}
                onChange={(e) => onEditFormChange({ ...editForm, linkType: e.target.value })}
                className="px-2 py-1 bg-port-bg border border-port-border rounded text-white text-sm"
              >
                <option value="repo">Repository</option>
                {/* Pre-multi-host records (and any federated in from a peer on
                    older code) still carry `github`. Without an option to match,
                    the select renders BLANK on those rows — the value is intact
                    but it reads as data loss. */}
                {editForm.linkType === 'github' && <option value="github">GitHub (legacy)</option>}
                <option value="article">Article</option>
                <option value="documentation">Documentation</option>
                <option value="tool">Tool</option>
                <option value="reference">Reference</option>
                <option value="other">Other</option>
              </select>
              <input
                type="text"
                value={editForm.tags}
                onChange={(e) => onEditFormChange({ ...editForm, tags: e.target.value })}
                className="flex-1 px-2 py-1 bg-port-bg border border-port-border rounded text-white text-sm"
                placeholder="Tags (comma-separated)"
                aria-label="Link tags, comma-separated"
              />
            </div>
            <div className="flex gap-2">
              <button
                onClick={() => onSaveEdit(link.id)}
                className="flex items-center gap-1 px-2 py-1 text-xs bg-port-success/20 text-port-success rounded hover:bg-port-success/30 transition-colors"
              >
                <Save size={12} />
                Save
              </button>
              <button
                onClick={onCancelEdit}
                className="flex items-center gap-1 px-2 py-1 text-xs text-gray-400 hover:text-white transition-colors"
              >
                <X size={12} />
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="min-w-0 flex-1 basis-[calc(100%_-_3.5rem)] sm:basis-0">
              <div className="flex items-center gap-2 mb-1">
                {link.isRepo ? (
                  link.malwareScan?.verdict === 'DANGEROUS'
                    ? <Skull size={16} className="text-port-error shrink-0" aria-label="Dangerous repository" />
                    : <GitBranch size={16} className="text-purple-400 shrink-0" />
                ) : (
                  <Link2 size={16} className="text-gray-400 shrink-0" />
                )}
                <h3 className="font-medium text-white truncate">{link.title}</h3>
              </div>
              {hasSafeUrl ? (
                <a
                  href={link.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  draggable={false}
                  className="text-sm text-gray-400 hover:text-port-accent truncate block"
                >
                  {link.url}
                </a>
              ) : (
                <span className="text-sm text-gray-400 truncate block">{link.url}</span>
              )}
              {link.description && (
                <p className="text-sm text-gray-500 mt-1">{link.description}</p>
              )}
              {link.note && (
                <p className="text-sm text-gray-400 mt-1">
                  <span className="text-gray-500">Note:</span> {link.note}
                </p>
              )}
            </div>

            <div className="ml-auto flex items-center gap-2 shrink-0">
              <SourceWatchButton source={link} watch={watch} onOpen={onOpenWatch} />
              <button
                ref={editRef}
                onClick={() => onEdit(link)}
                className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 text-gray-400 hover:text-white transition-colors"
                title="Edit"
                aria-label="Edit"
              >
                <Edit2 size={14} />
              </button>
              <button
                onClick={() => onRequestDelete(link.id)}
                className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1.5 text-gray-400 hover:text-port-error transition-colors"
                title="Delete"
                aria-label="Delete"
              >
                <Trash2 size={14} />
              </button>
              {hasSafeUrl && (
                <a
                  href={link.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  draggable={false}
                  className="p-1.5 pointer-coarse:min-h-11 pointer-coarse:min-w-11 inline-flex items-center justify-center text-gray-400 hover:text-port-accent transition-colors"
                  title="Open in new tab"
                  aria-label={`Open ${link.title || link.url} in a new tab`}
                >
                  <ExternalLink size={14} />
                </a>
              )}
            </div>
          </>
        )}

        <span className="text-xs text-gray-500 whitespace-nowrap">
          {timeAgo(link.createdAt)}
        </span>
      </div>

      {/* Delete confirmation */}
      {isConfirmingDelete && (
        <InlineConfirmRow
          question="Delete this link? This cannot be undone."
          className="mb-2"
          onConfirm={() => onConfirmDelete(link.id)}
          onCancel={onCancelDelete}
        />
      )}

      {/* Footer row */}
      {!isEditing && (
        <div className="flex items-center gap-2 flex-wrap mt-2">
          {/* Link type badge */}
          <span className={`px-2 py-1 text-xs rounded border ${LINK_TYPE_COLORS[link.linkType] || LINK_TYPE_COLORS.other}`}>
            {link.linkType}
          </span>

          {/* Bucket assignment */}
          <label htmlFor={`link-bucket-${link.id}`} className="sr-only">Assign to bucket</label>
          <select
            id={`link-bucket-${link.id}`}
            value={link.bucketId || ''}
            onChange={(e) => onAssignLink(link, e.target.value || null)}
            className="min-w-0 max-w-full px-1.5 py-1 pointer-coarse:min-h-11 text-xs rounded border border-port-border bg-port-bg text-gray-300 focus:outline-hidden focus:border-port-accent"
            title="Assign to a bucket"
          >
            <option value="">＋ Bucket…</option>
            {buckets.map((b) => (
              <option key={b.id} value={b.id}>{b.icon ? `${b.icon} ` : ''}{b.name}</option>
            ))}
          </select>

          {/* Tags */}
          {link.tags?.length > 0 && (
            <div className="flex min-w-0 flex-wrap items-center gap-1 pointer-coarse:gap-2">
              <Tag size={12} className="text-gray-500" />
              {link.tags.map((tag, i) => (
                <span key={i} className="max-w-full break-all px-1.5 py-0.5 text-xs bg-port-border/50 text-gray-400 rounded">
                  {tag}
                </span>
              ))}
            </div>
          )}

          {/* Repository-specific controls */}
          {link.isRepo && (
            <>
              {/* Clone status */}
              <span className={`flex items-center gap-1 text-xs ${CLONE_STATUS_STYLES[link.cloneStatus]}`}>
                {link.cloneStatus === 'cloned' && <Check size={12} />}
                {link.cloneStatus === 'cloning' && <BrailleSpinner />}
                {link.cloneStatus === 'pending' && <Download size={12} />}
                {link.cloneStatus === 'failed' && <AlertCircle size={12} />}
                {link.cloneStatus === 'cloned' && 'Cloned'}
                {link.cloneStatus === 'cloning' && 'Cloning...'}
                {link.cloneStatus === 'pending' && 'Pending clone'}
                {link.cloneStatus === 'failed' && 'Clone failed'}
              </span>

              {/* Clone error */}
              {link.cloneError && (
                <span role="status" className="min-w-0 text-xs text-port-error break-words" title={link.cloneError}>
                  {link.cloneError}
                </span>
              )}

              {/* A capture-time scan is stamped `queued` before the agent runs,
                  and `failed` when the run landed without writing a report —
                  neither has a file to open, so say so instead of linking at a
                  404. finalizeMalwareScan flips it once the run lands. */}
              {link.malwareScan?.status === 'queued' ? (
                <span className="flex items-center gap-1 text-xs text-gray-400" title="Malware scan queued — track it in Chief of Staff">
                  <ShieldCheck size={12} />
                  Scan queued
                </span>
              ) : link.malwareScan?.status === 'failed' ? (
                <span className="flex items-center gap-1 text-xs text-port-error" title="Malware scan finished without producing a report — re-run it from Chief of Staff">
                  <ShieldCheck size={12} />
                  Scan failed
                </span>
              ) : hasScanReport(link) && !link.malwareScan.verdict ? (
                <Link
                  to={brainScanReportPath(link.id)}
                  className="flex items-center gap-1 text-xs text-port-warning hover:underline"
                  title="Malware scan finished but its verdict could not be read — open the report"
                >
                  <AlertTriangle size={12} />
                  Verdict unreadable
                </Link>
              ) : hasScanReport(link) && (
                <Link
                  to={brainScanReportPath(link.id)}
                  className={`flex items-center gap-1 text-xs ${link.malwareScan.verdict === 'DANGEROUS' ? 'text-port-error' : 'text-port-accent'} hover:underline`}
                  title="View malware scan report"
                >
                  {link.malwareScan.verdict === 'DANGEROUS' ? <Skull size={12} /> : <ShieldCheck size={12} />}
                  {link.malwareScan.verdict || 'Scan report'}
                </Link>
              )}

              {link.repoStudy?.taskId && (
                <Link
                  to="/cos/tasks"
                  className="flex items-center gap-1 text-xs text-gray-400 hover:text-port-accent transition-colors"
                  title={`Repo study queued as ${link.repoStudy.taskId} — track it in Chief of Staff`}
                >
                  <Lightbulb size={12} />
                  Repo study
                </Link>
              )}

              {/* Local path */}
              {link.localPath && (
                <span className="flex items-center gap-1 text-xs text-gray-500 truncate max-w-[200px]" title={link.localPath}>
                  <FolderOpen size={12} />
                  {link.localPath.split('/').slice(-2).join('/')}
                </span>
              )}

              {/* Action buttons */}
              {link.cloneStatus === 'none' && (
                <button
                  onClick={() => onClone(link.id)}
                  className="flex items-center gap-1 px-2 py-1 pointer-coarse:min-h-11 text-xs rounded border border-port-border text-gray-400 hover:text-white transition-colors"
                  title="Clone repository"
                >
                  <Download size={12} />
                  Clone
                </button>
              )}

              {link.cloneStatus === 'failed' && (
                <button
                  onClick={() => onClone(link.id)}
                  className="flex items-center gap-1 px-2 py-1 pointer-coarse:min-h-11 text-xs rounded border border-port-border text-gray-400 hover:text-white transition-colors"
                  title="Retry clone"
                >
                  <RefreshCw size={12} />
                  Retry
                </button>
              )}

              {link.cloneStatus === 'cloned' && (
                <>
                  <button
                    onClick={() => onOpenFolder(link.id)}
                    className="flex items-center gap-1 px-2 py-1 pointer-coarse:min-h-11 text-xs rounded border border-port-border text-gray-400 hover:text-white transition-colors"
                    title="Open folder in file manager"
                  >
                    <FolderOpen size={12} />
                    Open
                  </button>
                  <button
                    onClick={() => onPull(link.id)}
                    className="flex items-center gap-1 px-2 py-1 pointer-coarse:min-h-11 text-xs rounded border border-port-border text-gray-400 hover:text-white transition-colors"
                    title="Pull latest changes"
                  >
                    <RefreshCw size={12} />
                    Pull
                  </button>
                  <button
                    onClick={() => onToggleStudy(link.id)}
                    className={`flex items-center gap-1 px-2 py-1 pointer-coarse:min-h-11 text-xs rounded border transition-colors ${
                      isStudying
                        ? 'border-port-accent/30 bg-port-accent/20 text-port-accent'
                        : 'border-port-border text-gray-400 hover:text-white'
                    }`}
                    title="Pull the latest commits and queue a fresh repo study with your own brief"
                  >
                    <Lightbulb size={12} />
                    Update &amp; study
                  </button>
                  <button
                    onClick={() => onScan(link.id)}
                    disabled={isScanning}
                    className="flex items-center gap-1 px-2 py-1 pointer-coarse:min-h-11 text-xs rounded border border-port-border text-gray-400 hover:text-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                    title="Read-only malware/risk scan via /do:scan (writes report to ~/.claude/scans/)"
                  >
                    {isScanning ? <BrailleSpinner /> : <ShieldCheck size={12} />}
                    Scan
                  </button>
                </>
              )}

              {isStudying && (
                <RepoRestudyPanel
                  link={link}
                  onClose={onCloseStudy}
                  onQueued={onRepoStudyQueued}
                />
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
