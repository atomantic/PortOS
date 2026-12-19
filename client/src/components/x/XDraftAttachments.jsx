/** Shared media preview list for X drafts on draft cards, inline editors, compose handoff, and Review Hub. */

import { AlertTriangle, ArrowDown, ArrowUp, Download, ExternalLink, Image as ImageIcon, Replace, Trash2, Video as VideoIcon } from '../icons';
import { formatBytes } from '../../lib/formatters';

export const X_DRAFT_MAX_IMAGES = 4;

export const toAttachmentRefs = (attachments) => (
  Array.isArray(attachments)
    ? attachments.map(({ kind, ref }) => ({ kind, ref }))
    : []
);

export const attachmentsEqual = (left, right) => {
  const a = toAttachmentRefs(left);
  const b = toAttachmentRefs(right);
  if (a.length !== b.length) return false;
  return a.every((item, index) => item.kind === b[index].kind && item.ref === b[index].ref);
};

export function formatVideoDuration(seconds) {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return null;
  if (seconds < 60) {
    const rounded = Math.round(seconds * 10) / 10;
    return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}s`;
  }
  const total = Math.round(seconds);
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function attachmentFormatLabel(attachment) {
  const ext = typeof attachment?.filename === 'string' && attachment.filename.includes('.')
    ? attachment.filename.slice(attachment.filename.lastIndexOf('.') + 1).toUpperCase()
    : '';
  const kindLabel = attachment?.kind === 'video' ? 'Video' : 'Image';
  return ext ? `${kindLabel} · ${ext}` : kindLabel;
}

function attachmentMetaText(attachment) {
  const parts = [attachmentFormatLabel(attachment)];
  if (Number.isInteger(attachment.width) && Number.isInteger(attachment.height) && attachment.width > 0 && attachment.height > 0) {
    parts.push(`${attachment.width}×${attachment.height}`);
  }
  if (attachment.kind === 'video') {
    const duration = formatVideoDuration(attachment.durationSec);
    if (duration) parts.push(duration);
  }
  if (Number.isFinite(attachment.fileSizeBytes) && attachment.fileSizeBytes > 0) {
    parts.push(formatBytes(attachment.fileSizeBytes));
  }
  return parts.join(' · ');
}

const smallButton = 'inline-flex min-h-[36px] items-center gap-1 rounded border border-port-border px-2 py-1 text-xs text-gray-200 hover:border-port-accent hover:text-white disabled:cursor-not-allowed disabled:opacity-40';

export default function XDraftAttachments({
  attachments = [],
  editable = false,
  disabled = false,
  compact = false,
  state = 'draft',
  showHandoffAccess = false,
  onReplace,
  onRemove,
  onMove,
  onStartEdit,
}) {
  if (!Array.isArray(attachments) || attachments.length === 0) return null;
  const canReorder = editable && attachments.length > 1;
  const canRecoverReadOnly = !editable && (state === 'draft' || state === 'rejected') && Boolean(onStartEdit);

  return (
    <div className={compact ? 'mt-2 space-y-2' : 'mt-3 space-y-2'} aria-label="Draft media attachments">
      {showHandoffAccess && (
        <div className="rounded border border-port-accent/30 bg-port-accent/10 p-2.5 text-xs text-gray-200">
          <strong className="font-medium text-white">Manual media step:</strong> X compose opens with your approved text only. Attach the approved media {attachments.length === 1 ? 'file' : 'files'} below manually in X before posting. PortOS never attaches files or publishes automatically.
        </div>
      )}
      <ul className={`grid gap-2 ${attachments.length > 1 ? 'sm:grid-cols-2' : 'grid-cols-1'}`}>
        {attachments.map((attachment, index) => {
          const isVideo = attachment.kind === 'video';
          const isMissing = attachment.missing === true;
          const label = attachment.filename || attachment.ref;
          const meta = attachmentMetaText(attachment);
          return (
            <li
              key={`${attachment.kind}:${attachment.ref}:${index}`}
              className={`min-w-0 rounded border p-2.5 ${isMissing ? 'border-port-warning/50 bg-port-warning/5' : 'border-port-border bg-port-bg/60'}`}
            >
              <div className="flex flex-col gap-2">
                {isMissing ? (
                  <div className="flex items-center gap-2 rounded border border-port-warning/40 bg-port-warning/10 p-3 text-xs text-port-warning">
                    <AlertTriangle size={16} className="shrink-0" />
                    <div className="min-w-0">
                      <p className="font-medium">Missing local file</p>
                      <p className="mt-0.5 text-gray-300">This file is no longer in local PortOS storage.</p>
                    </div>
                  </div>
                ) : isVideo && attachment.mediaUrl ? (
                  <video
                    src={attachment.mediaUrl}
                    poster={attachment.thumbnailUrl || undefined}
                    controls
                    preload="metadata"
                    className={`w-full rounded border border-port-border bg-black object-contain ${compact ? 'max-h-40' : 'max-h-56'}`}
                    aria-label={`Video preview: ${label}`}
                  />
                ) : attachment.previewUrl || attachment.mediaUrl ? (
                  <img
                    src={attachment.previewUrl || attachment.mediaUrl}
                    alt={label}
                    className={`w-full rounded border border-port-border bg-black/40 object-contain ${compact ? 'max-h-36' : 'max-h-52'}`}
                  />
                ) : null}

                <div className="min-w-0">
                  <div className="flex items-center gap-1.5 text-xs font-medium text-white">
                    {isVideo ? <VideoIcon size={14} className="shrink-0 text-port-accent" /> : <ImageIcon size={14} className="shrink-0 text-port-accent" />}
                    <span className="truncate" title={label}>{label}</span>
                  </div>
                  <p className="mt-0.5 text-xs text-gray-400">{meta}</p>
                </div>

                {editable && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {canReorder && (
                      <>
                        <button
                          type="button"
                          className={smallButton}
                          disabled={disabled || index === 0}
                          onClick={() => onMove?.(index, index - 1)}
                          aria-label={`Move ${label} earlier`}
                        >
                          <ArrowUp size={13} /> Move earlier
                        </button>
                        <button
                          type="button"
                          className={smallButton}
                          disabled={disabled || index === attachments.length - 1}
                          onClick={() => onMove?.(index, index + 1)}
                          aria-label={`Move ${label} later`}
                        >
                          <ArrowDown size={13} /> Move later
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className={smallButton}
                      disabled={disabled}
                      onClick={() => onReplace?.(index, attachment.kind)}
                      aria-label={`Replace ${label}`}
                    >
                      <Replace size={13} /> {isMissing ? 'Replace missing file' : 'Replace'}
                    </button>
                    <button
                      type="button"
                      className={smallButton}
                      disabled={disabled}
                      onClick={() => onRemove?.(index)}
                      aria-label={`Remove ${label}`}
                    >
                      <Trash2 size={13} /> Remove
                    </button>
                  </div>
                )}

                {!editable && isMissing && (
                  <div className="flex flex-wrap items-center gap-2">
                    {canRecoverReadOnly ? (
                      <button type="button" className={smallButton} disabled={disabled} onClick={onStartEdit}>
                        <Replace size={13} /> Edit draft to replace or remove
                      </button>
                    ) : (
                      <p className="text-xs text-port-warning">
                        {state === 'pending_review'
                          ? 'Reject this draft so the author can replace or remove the missing file.'
                          : 'Re-edit a new draft to replace or remove the missing file before posting.'}
                      </p>
                    )}
                  </div>
                )}

                {!editable && !isMissing && showHandoffAccess && attachment.mediaUrl && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <a
                      href={attachment.mediaUrl}
                      download={label}
                      className={smallButton}
                    >
                      <Download size={13} /> Download file
                    </a>
                    <a
                      href={attachment.mediaUrl}
                      target="_blank"
                      rel="noreferrer"
                      className={smallButton}
                    >
                      <ExternalLink size={13} /> Open file
                    </a>
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
