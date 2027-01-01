import { useId } from 'react';
import { Check, Link as LinkIcon, LogIn, X } from '../../icons';
import OpenTabLink from '../../browser/OpenTabLink';
import ConfirmButtonPair from '../../ui/ConfirmButtonPair.jsx';
import { btnCls, inputCls } from './makingOfPostStyles.js';

function summaryRows(summary) {
  return Object.entries(summary || {})
    .filter(([, value]) => value != null && value !== '' && (
      typeof value !== 'object'
      || (Array.isArray(value) && value.every((entry) => typeof entry === 'string' || typeof entry === 'number'))
    ))
    .map(([key, value]) => [key, Array.isArray(value) ? value.join(' · ') : String(value)]);
}

export default function MakingOfXDraftSection({
  post, busy, isPosted, xDraft, xDraftBusy, xDraftProgress, xDraftError, onDiscardXDraft,
  showVideoLinkToggle, publishedVideoXUrl, includeVideoLink, onIncludeVideoLinkChange,
  recordUrlDraft, setRecordUrlDraft, pendingConfirm, onConfirmChange, updatePost,
}) {
  const recordUrlId = useId();
  const validRecordUrl = /^https?:\/\/\S+$/.test(recordUrlDraft.trim());
  const handleRecordLink = async (event) => {
    event.preventDefault();
    if (!validRecordUrl) return;
    const ok = await updatePost({
      status: 'posted',
      publishedUrl: recordUrlDraft.trim(),
    });
    if (ok) setRecordUrlDraft('');
  };

  const handleMarkDone = () => updatePost({ status: 'posted' });

  return (
    <>
      {/* Optional toggle: append closing post linking to the published X music video */}
      {showVideoLinkToggle && (
        <label className="flex flex-wrap items-center gap-2 text-xs text-port-text-muted min-h-[44px] pointer-fine:sm:min-h-0">
          <input
            type="checkbox"
            checked={includeVideoLink}
            disabled={busy || !!xDraftBusy}
            onChange={(e) => onIncludeVideoLinkChange(e.target.checked)}
          />
          <span>Append closing post linking to published X video</span>
          <span className="text-[11px] text-port-text-muted/80 break-all">({publishedVideoXUrl})</span>
        </label>
      )}

      {/* Live X draft fill progress, error, and review screenshot */}
      {xDraftBusy === 'prepare' && (
        <p role="status" className="text-xs text-port-text-muted">
          {xDraftProgress || 'Filling X thread in the PortOS Browser…'}
        </p>
      )}

      {xDraftError && (
        <div role="alert" className="rounded border border-port-error/40 bg-port-error/10 p-2 text-xs text-port-error space-y-0.5">
          <div className="flex items-center gap-1.5">
            {xDraftError.code === 'PUBLISH_LOGIN_REQUIRED' && <LogIn size={12} aria-hidden="true" />}
            <span>{xDraftError.message}</span>
          </div>
          {xDraftError.url && <div className="text-[11px] text-port-text-muted break-all">Sign-in page: {xDraftError.url}</div>}
          <OpenTabLink path={xDraftError.livePath} />
        </div>
      )}

      {xDraft && (
        <div className="rounded border border-port-accent/40 bg-port-bg p-2.5 space-y-2">
          {xDraft.state === 'closed' ? (
            <p role="status" className="text-xs text-port-warning">Tab closed — click Fill again to stage a fresh X draft.</p>
          ) : (
            <>
              <p className="text-xs text-port-text-muted">
                X draft staged in the PortOS Browser. Review and press <strong>Post all</strong> there, then paste the top-level post link below and click <strong>Record</strong>.
              </p>
              {xDraft.screenshot && (
                <img src={xDraft.screenshot} alt={`X draft as filled for ${post.title}`} className="w-full rounded border border-port-border" />
              )}
              <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5 text-[11px]">
                {summaryRows(xDraft.summary).map(([key, value]) => (
                  <div key={key} className="contents">
                    <dt className="text-port-text-muted">{key}</dt>
                    <dd className="min-w-0 break-words whitespace-pre-wrap">{value}</dd>
                  </div>
                ))}
              </dl>
            </>
          )}
          {pendingConfirm === 'discard' ? (
            <ConfirmButtonPair
              prompt="Discard this X draft and close its browser tab?"
              confirmText="Discard"
              ariaLabel={`Confirm discard X draft for ${post.title}`}
              confirmAriaLabel={`Confirm discard X draft for ${post.title}`}
              largeTouchTargets
              busy={!!xDraftBusy}
              onConfirm={() => { onConfirmChange(null); onDiscardXDraft?.(post.id); }}
              onCancel={() => onConfirmChange(null)}
            />
          ) : (
            <button type="button" disabled={!!xDraftBusy} onClick={() => onConfirmChange('discard')} className={btnCls}>
              <X size={12} aria-hidden="true" /> Discard draft
            </button>
          )}
        </div>
      )}

      {/* Inline Record link / Mark done bar (mirrors PublishPostingPanel ManualLink) */}
      {(!isPosted || !post.publishedUrl) && (
        <form onSubmit={handleRecordLink} className="flex flex-wrap items-center gap-2 rounded border border-port-border bg-port-bg/60 p-2">
          <label htmlFor={recordUrlId} className="sr-only">Link to the top-level {post.title} post</label>
          <input id={recordUrlId} type="url" value={recordUrlDraft}
            onChange={(e) => setRecordUrlDraft(e.target.value)}
            placeholder="Posted it? Paste the link to the top-level post (https://x.com/…)"
            className={`${inputCls} basis-full sm:basis-auto sm:flex-1`} />
          <button type="submit" disabled={busy || !validRecordUrl} className={btnCls}>
            <LinkIcon size={12} aria-hidden="true" /> Record
          </button>
          {!isPosted && (
            <button type="button" disabled={busy} aria-label={`Mark ${post.title} done`} onClick={handleMarkDone} className={btnCls}>
              <Check size={12} aria-hidden="true" /> Mark done
            </button>
          )}
        </form>
      )}
    </>
  );
}
