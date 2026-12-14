import { Check, ChevronDown, ChevronRight, Copy, ExternalLink, Pencil, Send, Trash2, Undo2 } from '../../icons';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair.jsx';
import Pill from '../../ui/Pill.jsx';
import toast from '../../ui/Toast.jsx';
import { copyToClipboard } from '../../../lib/clipboard.js';
import { formatCount, formatDateTime } from '../../../lib/formatters.js';
import { btnCls } from './makingOfPostStyles.js';
import {
  MAKING_OF_POST_PLATFORM_LABELS,
  MAKING_OF_POST_STATUS_LABELS,
  formatMakingOfPostCopy,
} from '../../../../../server/lib/musicVideo/musicVideoMakingOfStoryShared.js';

const STATUS_TONE = {
  idea: 'muted',
  draft: 'warning',
  staged: 'accent',
  posted: 'success',
};

function FillDraftButton({ isPosted, xDraft, xDraftBusy, disabled, pendingConfirm, onConfirmChange, onFill }) {
  const filling = xDraftBusy === 'prepare';
  if (isPosted && !xDraft) {
    if (pendingConfirm === 'postAgain') return null;
    return (
      <button type="button" disabled={disabled} onClick={() => onConfirmChange('postAgain')} className={btnCls}>
        <Send size={12} aria-hidden="true" /> {filling ? 'Filling…' : 'Post again…'}
      </button>
    );
  }

  return (
    <button type="button" disabled={disabled} onClick={() => onFill(isPosted)}
      className="inline-flex min-h-[44px] items-center gap-1 rounded border border-port-accent/40 bg-port-accent/20 px-2.5 py-1 text-xs font-medium text-port-accent hover:bg-port-accent/25 disabled:opacity-50 pointer-fine:sm:min-h-[30px]">
      <Send size={12} aria-hidden="true" />
      {filling ? 'Filling…' : (xDraft ? 'Fill again' : 'Fill X draft')}
    </button>
  );
}

function PostConfirmation({ pendingConfirm, onConfirmChange, post, busy, xDraftBusy, onFill, updatePost, onDelete }) {
  const clear = () => onConfirmChange(null);
  switch (pendingConfirm) {
    case 'postAgain':
      if (!onFill || post.status !== 'posted') return null;
      return (
        <ConfirmButtonPair
          prompt={`Already posted "${post.title}". Fill another X draft?`}
          confirmText="Post again"
          ariaLabel={`Confirm filling X draft again for ${post.title}`}
          confirmAriaLabel={`Confirm filling X draft again for ${post.title}`}
          largeTouchTargets
          busy={!!xDraftBusy}
          onConfirm={() => { clear(); onFill(true); }}
          onCancel={clear}
        />
      );
    case 'undoPosted':
      if (post.status !== 'posted') return null;
      return (
        <ConfirmButtonPair
          prompt={`Remove PortOS's posted record and link for "${post.title}"? The post on X stays up.`}
          confirmText="Not done"
          ariaLabel={`Confirm marking ${post.title} not done`}
          confirmAriaLabel={`Confirm marking ${post.title} not done`}
          largeTouchTargets
          busy={busy}
          onConfirm={() => { clear(); updatePost({ status: 'staged', publishedUrl: '', publishedAt: null }); }}
          onCancel={clear}
        />
      );
    case 'delete':
      return (
        <ConfirmButtonPair
          prompt={`Remove "${post.title}"? Attached media stays in your Making-Of bank.`}
          confirmText="Delete post"
          busy={busy}
          onConfirm={() => { clear(); onDelete(post.id); }}
          onCancel={clear}
        />
      );
    default:
      return null;
  }
}

export default function MakingOfPostHeader({
  post, items, busy, isPosted, open, contentId, onToggle, onEdit,
  partCount, attachedCount, xDraft, xDraftBusy, fillDisabled, onFill,
  pendingConfirm, onConfirmChange, updatePost, onDelete, children,
}) {
  const Chevron = open ? ChevronDown : ChevronRight;
  const handleCopy = async (includeMedia) => {
    const text = formatMakingOfPostCopy(post, items, { includeMedia });
    const ok = await copyToClipboard(text);
    if (ok) toast.success(includeMedia ? 'Copied post with media list' : 'Copied post text');
    else toast.error('Could not copy to clipboard');
  };

  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <h4 className="min-w-0 text-sm font-semibold break-words">
              <button
                type="button"
                data-fold-toggle
                aria-expanded={open}
                aria-controls={open ? contentId : undefined}
                onClick={onToggle}
                className="inline-flex min-h-[44px] items-center gap-1.5 text-left hover:text-port-accent pointer-fine:sm:min-h-0"
              >
                <Chevron size={14} aria-hidden="true" className="shrink-0 text-port-text-muted" />
                <span className="break-words">{post.title}</span>
              </button>
            </h4>
            <Pill size="xs" tone={STATUS_TONE[post.status] || 'muted'}>
              {MAKING_OF_POST_STATUS_LABELS[post.status] || post.status}
            </Pill>
            {xDraft && !isPosted && (
              <Pill size="xs" tone="warning">
                {xDraft.state === 'closed' ? 'Tab closed' : 'Draft open'}
              </Pill>
            )}
            <Pill size="xs" tone="muted">
              {MAKING_OF_POST_PLATFORM_LABELS[post.platform] || post.platform}
            </Pill>
            {!open && (partCount > 0 || attachedCount > 0) && (
              <span className="text-[11px] text-port-text-muted">
                {partCount > 1 ? `${formatCount(partCount)} parts` : ''}
                {partCount > 1 && attachedCount > 0 ? ' · ' : ''}
                {attachedCount > 0 ? `${formatCount(attachedCount)} media` : ''}
              </span>
            )}
            {open && (post.tags || []).map((tag) => (
              <span key={tag} className="rounded bg-port-bg px-1.5 py-0.5 text-[11px] text-port-text-muted">#{tag}</span>
            ))}
          </div>
          {open && post.summary && <p className="text-xs text-port-text-muted break-words">{post.summary}</p>}
          {isPosted && post.publishedUrl && (
            <p className="text-xs">
              <a href={post.publishedUrl} target="_blank" rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-port-accent underline break-all">
                <ExternalLink size={12} aria-hidden="true" />
                Posted{post.publishedAt ? ` ${formatDateTime(post.publishedAt)}` : ''}: {post.publishedUrl}
              </a>
            </p>
          )}
          {isPosted && !post.publishedUrl && (
            <p className="text-xs text-port-text-muted inline-flex items-center gap-1">
              <Check size={12} aria-hidden="true" />
              Marked done{post.publishedAt ? ` ${formatDateTime(post.publishedAt)}` : ''}
            </p>
          )}
        </div>
        {open && (
          <div className="flex flex-wrap items-center gap-1.5">
            {onFill && (
              <FillDraftButton
                isPosted={isPosted}
                xDraft={xDraft}
                xDraftBusy={xDraftBusy}
                disabled={fillDisabled}
                pendingConfirm={pendingConfirm}
                onConfirmChange={onConfirmChange}
                onFill={onFill}
              />
            )}
            <button type="button" onClick={() => handleCopy(false)} className={btnCls}>
              <Copy size={12} aria-hidden="true" /> Copy text
            </button>
            {attachedCount > 0 && (
              <button type="button" onClick={() => handleCopy(true)} className={btnCls}>
                <Copy size={12} aria-hidden="true" /> Copy + media list
              </button>
            )}
            <button type="button" disabled={busy} onClick={onEdit} className={btnCls}>
              <Pencil size={12} aria-hidden="true" /> Edit
            </button>
            {isPosted && pendingConfirm !== 'undoPosted' && (
              <button type="button" disabled={busy} onClick={() => onConfirmChange('undoPosted')} className={btnCls}>
                <Undo2 size={12} aria-hidden="true" /> Not done…
              </button>
            )}
            {pendingConfirm !== 'delete' && (
              <button type="button" disabled={busy} onClick={() => onConfirmChange('delete')}
                aria-label={`Delete post ${post.title}`}
                className={`${btnCls} min-h-[44px] min-w-[44px] justify-center text-port-error pointer-fine:sm:min-w-[30px]`}>
                <Trash2 size={12} aria-hidden="true" />
              </button>
            )}
          </div>
        )}
      </div>
      {open && (
        <div id={contentId} className="space-y-3">
          <PostConfirmation
            pendingConfirm={pendingConfirm}
            onConfirmChange={onConfirmChange}
            post={post}
            busy={busy}
            xDraftBusy={xDraftBusy}
            onFill={onFill}
            updatePost={updatePost}
            onDelete={onDelete}
          />
          {children}
        </div>
      )}
    </>
  );
}
