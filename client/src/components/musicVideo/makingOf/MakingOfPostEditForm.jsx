import { useId, useMemo, useState } from 'react';
import LimitedTextarea, { isTextOverLimit } from '../../ui/LimitedTextarea.jsx';
import { Check } from '../../icons';
import { formatCount } from '../../../lib/formatters.js';
import { btnCls, inputCls } from './makingOfPostStyles.js';
import {
  MAKING_OF_POST_PLATFORMS,
  MAKING_OF_POST_PLATFORM_LABELS,
  MAKING_OF_POST_STATUSES,
  MAKING_OF_POST_STATUS_LABELS,
  MAKING_OF_STORY_LIMITS,
  normalizeMakingOfTags,
} from '../../../../../server/lib/musicVideo/musicVideoMakingOfStoryShared.js';

export default function MakingOfPostEditForm({ post, busy, updatePost, onClose }) {
  const prefix = useId();
  const idFor = (name) => `${prefix}-${name}`;
  const [title, setTitle] = useState(post.title);
  const [status, setStatus] = useState(post.status);
  const [platform, setPlatform] = useState(post.platform);
  const [tagsText, setTagsText] = useState((post.tags || []).join(', '));
  const [summary, setSummary] = useState(post.summary || '');
  const [body, setBody] = useState(post.body || '');
  const [publishedUrl, setPublishedUrl] = useState(post.publishedUrl || '');

  const editThreadParts = useMemo(() => body
    .split(/\n\s*---\s*\n/)
    .map((part) => part.trim())
    .filter(Boolean), [body]);

  const bodyOverLimit = isTextOverLimit(body, MAKING_OF_STORY_LIMITS.bodyMaxLength);
  const saveEdit = async (event) => {
    event.preventDefault();
    if (!title.trim() || bodyOverLimit) return;
    const ok = await updatePost({
      title: title.trim(),
      status,
      platform,
      tags: normalizeMakingOfTags(tagsText.split(',')),
      summary,
      body,
      publishedUrl: publishedUrl.trim(),
    });
    if (ok) onClose();
  };

  return (
    <form onSubmit={saveEdit} className="space-y-2.5">
      <div className="grid gap-2 sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)]">
        <div className="space-y-1">
          <label htmlFor={idFor('title')} className="block text-xs text-port-text-muted">Post title</label>
          <input id={idFor('title')} required value={title} maxLength={MAKING_OF_STORY_LIMITS.titleMaxLength}
            onChange={(e) => setTitle(e.target.value)} className={inputCls} />
        </div>
        <div className="space-y-1">
          <label htmlFor={idFor('status')} className="block text-xs text-port-text-muted">Status</label>
          <select id={idFor('status')} value={status} onChange={(e) => setStatus(e.target.value)} className={inputCls}>
            {MAKING_OF_POST_STATUSES.map((entry) => (
              <option key={entry} value={entry}>{MAKING_OF_POST_STATUS_LABELS[entry]}</option>
            ))}
          </select>
        </div>
        <div className="space-y-1">
          <label htmlFor={idFor('platform')} className="block text-xs text-port-text-muted">Platform</label>
          <select id={idFor('platform')} value={platform} onChange={(e) => setPlatform(e.target.value)} className={inputCls}>
            {MAKING_OF_POST_PLATFORMS.map((entry) => (
              <option key={entry} value={entry}>{MAKING_OF_POST_PLATFORM_LABELS[entry]}</option>
            ))}
          </select>
        </div>
      </div>

      <div className="grid gap-2 sm:grid-cols-2">
        <div className="space-y-1">
          <label htmlFor={idFor('tags')} className="block text-xs text-port-text-muted">Tags (comma-separated)</label>
          <input id={idFor('tags')} value={tagsText} onChange={(e) => setTagsText(e.target.value)}
            placeholder="continuity, lighting, bloopers, breakdown" className={inputCls} />
        </div>
        <div className="space-y-1">
          <label htmlFor={idFor('url')} className="block text-xs text-port-text-muted">Top-level post URL (optional)</label>
          <input id={idFor('url')} type="url" value={publishedUrl} maxLength={MAKING_OF_STORY_LIMITS.urlMaxLength}
            onChange={(e) => setPublishedUrl(e.target.value)} placeholder="https://x.com/…" className={inputCls} />
        </div>
      </div>

      <div className="space-y-1">
        <label htmlFor={idFor('summary')} className="block text-xs text-port-text-muted">Hook / angle summary</label>
        <input id={idFor('summary')} value={summary} maxLength={MAKING_OF_STORY_LIMITS.summaryMaxLength}
          onChange={(e) => setSummary(e.target.value)}
          placeholder="One-line takeaway or opening hook" className={inputCls} />
      </div>

      <div className="space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label htmlFor={idFor('body')} className="block text-xs text-port-text-muted">
            Draft post / thread copy (use <code className="rounded bg-port-bg px-1">---</code> between thread posts)
          </label>
          <span className="text-[11px] text-port-text-muted">
            {formatCount(body.length, { fallback: '0' })} chars
            {editThreadParts.length > 1 ? ` · ${formatCount(editThreadParts.length)} parts` : ''}
          </span>
        </div>
        <LimitedTextarea id={idFor('body')} rows={6} value={body} limit={MAKING_OF_STORY_LIMITS.bodyMaxLength}
          onChange={(e) => setBody(e.target.value)}
          placeholder="Write your Making-Of post or multi-part thread here…" className={inputCls} />
      </div>

      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" onClick={onClose} disabled={busy} className={btnCls}>Cancel</button>
        <button type="submit" disabled={busy || !title.trim() || bodyOverLimit}
          className="inline-flex min-h-[44px] items-center gap-1 rounded bg-port-accent px-3 py-1 text-xs font-medium text-white disabled:opacity-50 pointer-fine:sm:min-h-[30px]">
          <Check size={13} aria-hidden="true" /> Save post
        </button>
      </div>
    </form>
  );
}
