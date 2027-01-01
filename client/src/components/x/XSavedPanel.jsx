import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { taskPath } from '../cos/crossLinks.js';
import { Bookmark, Code, ExternalLink, Heart, Image, Plus, RefreshCw, Video } from '../icons';
import { addXSaved, checkXSaved, getXSaved, refreshXSavedPost, runXSavedAction, updateXSavedPost, updateXSavedWatch } from '../../services/apiX.js';
import { createBrainLink } from '../../services/apiBrain.js';
import { listMoodBoardNames } from '../../services/apiMoodBoard.js';
import { usePagedCollection } from '../../hooks/usePagedCollection';
import { useSocketEvent } from '../../hooks/useSocketEvent';
import TabPills from '../ui/TabPills';
import SearchField from '../ui/SearchField';
import ToggleChip from '../ui/ToggleChip';
import useUrlParams from '../../hooks/useUrlParams';
import useCancelableDebounce from '../../hooks/useCancelableDebounce';
import CollapsibleText from '../ui/CollapsibleText';
import InfiniteScrollFooter from '../ui/InfiniteScrollFooter';
import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea';
import BrailleSpinner from '../BrailleSpinner';
import OpenTabLink from '../browser/OpenTabLink';
import XCreatorReference, { AGE_LABELS, RELEVANCE_LABELS } from './XCreatorReference';
import { GENERATION_MODE_LABELS } from '../../../../server/lib/generationModes.js';
import { capitalize, formatCount, formatDateTime } from '../../lib/formatters';
import { copyToClipboard } from '../../lib/clipboard.js';
import { X_SAVED_ACTIONS, X_SAVED_ACTION_LABELS, X_SAVED_INTERVALS, canStudyXSavedVideo, replyLikesMode, xSavedVideoSource } from '../../lib/xSavedPosts.js';

const DONE_NOTE_LIMIT = 2_000;
const repoUrl = (repo) => `https://${repo.forge === 'gitlab' ? 'gitlab.com' : 'github.com'}/${repo.slug}`;

const fieldClass = 'w-full rounded border border-port-border bg-port-bg px-3 py-2 text-sm text-port-text';
const buttonClass = 'port-btn port-btn-primary';
const secondaryButton = 'rounded border border-port-border px-3 py-2 text-sm text-port-text hover:border-port-accent disabled:cursor-not-allowed disabled:opacity-50';
const chipClass = 'inline-flex items-center gap-1 rounded border border-port-border px-2 py-0.5 text-xs text-port-text-muted';

const FILTERS = [
  { id: 'pending', label: 'Needs a decision' },
  { id: 'done', label: 'Done' },
  { id: 'baseline', label: 'Saved before watching' },
  { id: 'all', label: 'All' },
];
const MEDIA_CHIPS = [{ id: 'video', label: 'With video' }, { id: 'images', label: 'With images' }, { id: 'software', label: 'With software' }];
const SOURCE_CHIPS = [{ id: 'like', label: 'Liked' }, { id: 'bookmark', label: 'Bookmarked' }, { id: 'manual', label: 'Added by hand' }];
const SEARCH_DEBOUNCE_MS = 300;
const TRIAGE_OPTIONS = [
  { value: 'mind', label: 'The Persistent Mind, on its wakes' },
  { value: 'agent', label: 'A one-off agent task per batch' },
  { value: 'manual', label: 'Only me, here' },
];
const STATE_LABELS = { new: 'Needs a decision', triaging: 'Agent triaging', done: 'Done', baseline: 'Saved before watching' };
const CANONICAL_STATUS_URL = /^https:\/\/x\.com\/i\/status\/\d{1,25}$/;
const hasContextLink = (post) => typeof post?.url === 'string' && CANONICAL_STATUS_URL.test(post.url);
const intervalLabel = (minutes) => (minutes < 60 ? `${minutes} min` : minutes < 1440 ? `${minutes / 60} h` : 'Daily');
const matchesFilter = (post, filter) => filter === 'all'
  || (filter === 'pending' ? post.state === 'new' || post.state === 'triaging' : post.state === filter);

// Mirrors the server's action entry status: a download stays `pending` until
// its video is in the library, an investigation until its CoS task settles, and
// only `done` means the result is there.
const ENTRY_STATUS = {
  pending: { label: 'In progress', className: 'text-port-warning' },
  blocked: { label: 'Blocked', className: 'text-port-warning' },
  failed: { label: 'Failed', className: 'text-port-error' },
  done: { label: 'Done', className: 'text-port-success' },
};

function ActionResult({ entry, busy, onRetry }) {
  const ref = entry.ref || {};
  const status = ENTRY_STATUS[entry.status] || { label: String(entry.status || 'Unknown'), className: 'text-port-text-muted' };
  const study = entry.status === 'done' ? entry.study : null;
  let label = status.label;
  if (ref.mediaJobId && entry.status === 'done') label = 'Queued';
  if (entry.action === 'research-software' && entry.status === 'pending') label = 'Pending';
  const backend = GENERATION_MODE_LABELS[ref.backend] || ref.backend;
  const actionLabel = ref.mediaJobId
    ? (backend ? `${backend} ${ref.kind} draft` : `${capitalize(ref.kind)} draft`)
    : X_SAVED_ACTION_LABELS[entry.action] || entry.action;
  const link = ref.boardId ? { to: `/mood-boards/${ref.boardId}`, label: 'Open mood board' }
    : ref.videoId && entry.status !== 'failed' ? { to: '/devtools/video-download', label: 'Open video downloads' }
      : ref.mediaJobId ? { to: '/media/history', label: 'Open Media History' }
        : ref.proposalId ? { to: `/review/${encodeURIComponent(`media:${ref.proposalId}`)}?view=all`, label: 'Review proposal' }
          : ref.taskId ? { to: taskPath(ref.taskId), label: 'Open agent task' } : null;
  return (
    <li className="flex flex-wrap items-center gap-2 text-xs">
      <span className={status.className}>{label}</span>
      <span className="text-port-text-muted">{actionLabel}</span>
      <span className="text-port-text-muted">{entry.actor} · {formatDateTime(entry.at, '')}</span>
      {study && <Link className="text-port-accent hover:underline" to={`/media/history?preview=${encodeURIComponent(`video:${study.videoHistoryId}`)}`}>Open test render</Link>}
      {link && <Link className="text-port-accent hover:underline" to={link.to}>{link.label}</Link>}
      {onRetry && <button type="button" className="rounded border border-port-border px-2 py-1 text-xs text-port-text hover:border-port-accent disabled:cursor-not-allowed disabled:opacity-50" disabled={busy} onClick={onRetry}>Retry</button>}
      {entry.note && <span className="w-full text-port-text-muted">{entry.note}</span>}
      {study && (
        <span className="flex w-full items-start gap-2">
          <span className="wrap-anywhere text-port-text-muted">Prompt: {study.prompt}</span>
          <button type="button" className="shrink-0 text-port-accent hover:underline" onClick={() => copyToClipboard(study.prompt, 'Prompt copied')}>Copy prompt</button>
        </span>
      )}
      {entry.error && <span role="status" className={`w-full wrap-anywhere ${entry.status === 'blocked' ? 'text-port-warning' : 'text-port-error'}`}>{entry.error}</span>}
    </li>
  );
}

function MoodBoardPicker({ boards, busy, onPick, onCancel }) {
  const [boardId, setBoardId] = useState('');
  const [boardName, setBoardName] = useState('');
  const selectId = useId();
  const nameId = useId();
  const submit = (event) => {
    event.preventDefault();
    if (busy) return;
    if (boardId) onPick({ boardId });
    else if (boardName.trim()) onPick({ boardName: boardName.trim() });
  };
  return (
    <form className="mt-2 grid gap-2 rounded border border-port-border p-2 sm:grid-cols-[1fr_1fr_auto]" onSubmit={submit}>
      <label htmlFor={selectId} className="sr-only">Existing mood board</label>
      <select id={selectId} className={fieldClass} disabled={busy} value={boardId} onChange={(event) => setBoardId(event.target.value)}>
        <option value="">New mood board…</option>
        {boards.map((board) => <option key={board.id} value={board.id}>{board.name}</option>)}
      </select>
      <label htmlFor={nameId} className="sr-only">New mood board name</label>
      <input id={nameId} className={fieldClass} placeholder="New board name" disabled={busy || Boolean(boardId)} value={boardName} maxLength={120} onChange={(event) => setBoardName(event.target.value)} />
      <div className="flex gap-2">
        <button type="submit" className={buttonClass} disabled={busy || (!boardId && !boardName.trim())}>{busy ? 'Adding…' : 'Add'}</button>
        <button type="button" className={secondaryButton} disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

function ReplyParentContext({ parent }) {
  if (!hasContextLink(parent)) {
    return null;
  }
  const hasText = typeof parent.text === 'string' && parent.text.trim().length > 0;
  return (
    <div className="mt-2 rounded border border-port-border bg-port-bg/60 p-2 text-xs text-port-text-muted">
      <div className="flex flex-wrap items-center justify-between gap-2 text-port-text-muted">
        <span className="flex flex-wrap items-center gap-2">
          <span>Replying to {parent.authorHandle ? `@${parent.authorHandle}` : 'parent post'}</span>
          {parent.hasVideo && <span className={chipClass}><Video size={12} />Parent video</span>}
          {parent.imageCount > 0 && <span className={chipClass}><Image size={12} />Parent {parent.imageCount} image{parent.imageCount === 1 ? '' : 's'}</span>}
        </span>
        <a className="inline-flex items-center gap-1 text-port-accent hover:underline" href={parent.url} target="_blank" rel="noreferrer">View parent on X<ExternalLink size={12} /></a>
      </div>
      {hasText && <CollapsibleText className="mt-1 whitespace-pre-wrap wrap-anywhere text-xs text-port-text-muted" text={parent.text} lines={2} />}
    </div>
  );
}

function QuotedPostContext({ quoted, quotesPost }) {
  if (!hasContextLink(quoted)) {
    if (quotesPost === true) {
      return (
        <div className="mt-2 rounded border border-port-border bg-port-bg/60 p-2 text-xs text-port-text-muted">
          Quotes another post (details not captured)
        </div>
      );
    }
    return null;
  }
  const hasText = typeof quoted.text === 'string' && quoted.text.trim().length > 0;
  const repos = Array.isArray(quoted.repos) ? quoted.repos : [];
  return (
    <div className="mt-2 rounded border border-port-border bg-port-bg/60 p-2 text-xs text-port-text-muted">
      <div className="flex flex-wrap items-center justify-between gap-2 text-port-text-muted">
        <span className="flex flex-wrap items-center gap-2">
          <span>Quoting {quoted.authorHandle ? `@${quoted.authorHandle}` : 'post'}</span>
          {quoted.hasVideo && <span className={chipClass}><Video size={12} />Quoted video</span>}
          {quoted.externalVideo?.provider === 'youtube' && <span className={chipClass}><Video size={12} />Quoted YouTube card</span>}
          {quoted.imageCount > 0 && <span className={chipClass}><Image size={12} />Quoted {quoted.imageCount} image{quoted.imageCount === 1 ? '' : 's'}</span>}
          {repos.map((repo) => <span key={repo.slug} className={chipClass}><Code size={12} />Quoted {repo.slug}</span>)}
          {quoted.software && !repos.length && <span className={chipClass}><Code size={12} />Quoted software</span>}
        </span>
        <a className="inline-flex items-center gap-1 text-port-accent hover:underline" href={quoted.url} target="_blank" rel="noreferrer">View quoted post on X<ExternalLink size={12} /></a>
      </div>
      {hasText && <CollapsibleText className="mt-1 whitespace-pre-wrap wrap-anywhere text-xs text-port-text-muted" text={quoted.text} lines={2} />}
    </div>
  );
}

function RepoChip({ repo }) {
  const [status, setStatus] = useState('idle');
  const [linkId, setLinkId] = useState('');
  const [saveError, setSaveError] = useState('');
  const save = async () => {
    setStatus('saving');
    setSaveError('');
    try {
      const created = await createBrainLink({ url: repoUrl(repo), autoClone: false }, { silent: true });
      setLinkId(created?.id || '');
      setStatus('saved');
    } catch (err) {
      if (err?.status === 409 || err?.code === 'DUPLICATE_URL') {
        setLinkId(err?.context?.existingId || err?.data?.context?.existingId || '');
        setStatus('duplicate');
      } else {
        setSaveError(err?.message || 'Could not save to Brain');
        setStatus('idle');
      }
    }
  };
  const brainPath = linkId ? `/brain/links?link=${encodeURIComponent(linkId)}` : '/brain/links';
  return (
    <span className={chipClass}>
      <Code size={12} />
      <span>{repo.slug}</span>
      {status === 'saved' && <Link className="ml-1 text-port-success hover:underline" to={brainPath}>Saved</Link>}
      {status === 'duplicate' && <Link className="ml-1 text-port-accent hover:underline" to={brainPath}>Already in Brain</Link>}
      {(status === 'idle' || status === 'saving') && (
        <button
          type="button"
          className="ml-1 text-port-accent hover:underline disabled:cursor-not-allowed disabled:opacity-50"
          disabled={status === 'saving'}
          onClick={save}
        >
          {status === 'saving' ? 'Saving…' : 'Save to Brain'}
        </button>
      )}
      {saveError && <span role="alert" className="ml-1 text-port-error">{saveError}</span>}
    </span>
  );
}

function SavedPostCard({ post, signalsVersion, busy, refreshing, cardError, boards, onAction, onState, onRefresh, onReference }) {
  const [pickingBoard, setPickingBoard] = useState(false);
  const [doneNote, setDoneNote] = useState('');
  const noteId = useId();
  const noteOverLimit = isTextOverLimit(doneNote, DONE_NOTE_LIMIT);
  const signals = post.signals || {};
  const storedVersion = Number.isInteger(signals.v) ? signals.v : 0;
  const canRefresh = Boolean(signals.screeningHold) || signals.readable !== true || storedVersion < signalsVersion;
  const suggested = new Map((post.suggestions || []).map((entry) => [entry.action, entry.reason]));
  const run = (action, extra = {}, onSaved) => onAction(post, { action, ...extra }, onSaved);
  const videoSource = xSavedVideoSource(signals);
  const blocked = {
    'download-video': !videoSource,
    'study-video-style': !canStudyXSavedVideo(signals, post.actions),
  };
  const lastDownload = post.actions.findLastIndex((entry) => entry.action === 'download-video');
  const markDone = () => {
    const trimmed = doneNote.trim();
    onState(post, 'done', trimmed || undefined, () => setDoneNote(''));
  };
  return (
    <article className="rounded border border-port-border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-port-text-muted">
        <span className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-port-text">{post.authorHandle ? `@${post.authorHandle}` : 'Unknown author'}</span>
          {post.sources.includes('like') && <Heart size={13} aria-label="Liked" />}
          {post.sources.includes('bookmark') && <Bookmark size={13} aria-label="Bookmarked" />}
          <span>{STATE_LABELS[post.state] || post.state}</span>
          <span>saved {formatDateTime(post.firstSeenAt, '')}</span>
        </span>
        <a className="inline-flex items-center gap-1 text-port-accent hover:underline" href={post.sourceUrl} target="_blank" rel="noreferrer">{signals.partialText ? 'Read full post on X' : 'Open on X'}<ExternalLink size={12} /></a>
      </div>
      {post.body ? <CollapsibleText className="mt-2 whitespace-pre-wrap wrap-anywhere text-sm text-port-text" text={post.body} lines={3} /> : <p className="mt-2 text-sm text-port-text-muted">(no text captured)</p>}
      {signals.screeningHold && (
        <p className="mt-2 text-sm wrap-anywhere text-port-warning">
          Automation held by Abuse Guard ({signals.screeningHold.code}). Review here or refresh the preview to retry on the next check.
        </p>
      )}
      <ReplyParentContext parent={signals.replyParent} />
      <QuotedPostContext quoted={signals.quotedPost} quotesPost={signals.quotesPost} />
      <div className="mt-2 flex flex-wrap gap-2">
        {signals.readable === false && <span className={chipClass}>Could not inspect this post</span>}
        {signals.partialText && <span className={chipClass}>Partial preview</span>}
        {signals.hasVideo && <span className={chipClass}><Video size={12} />Video</span>}
        {signals.externalVideo?.provider === 'youtube' && <span className={chipClass}><Video size={12} />YouTube video card</span>}
        {signals.imageCount > 0 && <span className={chipClass}><Image size={12} />{signals.imageCount} image{signals.imageCount === 1 ? '' : 's'}</span>}
        {(signals.repos || []).map((repo) => <RepoChip key={repo.slug} repo={repo} />)}
        {signals.software && !(signals.repos || []).length && <span className={chipClass}><Code size={12} />Software</span>}
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        {canRefresh && (
          <button type="button" className={secondaryButton} disabled={busy} onClick={() => onRefresh(post)}>
            <RefreshCw size={15} className="mr-1 inline" />{refreshing ? 'Refreshing preview…' : 'Refresh preview'}
          </button>
        )}
        {X_SAVED_ACTIONS.map((action) => (
          <button
            key={action}
            type="button"
            title={suggested.get(action) || undefined}
            className={suggested.has(action) ? buttonClass : secondaryButton}
            disabled={busy || blocked[action]}
            onClick={() => (action === 'add-to-mood-board' ? setPickingBoard(true) : run(action))}
          >
            {X_SAVED_ACTION_LABELS[action]}
          </button>
        ))}
        {post.state !== 'done'
          ? (
            <div className="flex flex-wrap items-start gap-2">
              <label htmlFor={noteId} className="sr-only">Optional note when marking done</label>
              <LimitedTextarea
                id={noteId}
                rows={1}
                limit={DONE_NOTE_LIMIT}
                className="min-w-[12rem] rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm text-port-text"
                placeholder="Optional note…"
                value={doneNote}
                disabled={busy}
                onChange={(event) => setDoneNote(event.target.value)}
              />
              <button type="button" className={secondaryButton} disabled={busy || noteOverLimit} onClick={markDone}>Mark done</button>
            </div>
          )
          : <button type="button" className={secondaryButton} disabled={busy} onClick={() => onState(post, 'new')}>Reopen</button>}
      </div>
      {!videoSource && <p className="mt-2 text-xs text-port-text-muted">No video to download on this post or the post it replies to.</p>}
      {videoSource === 'parent' && <p className="mt-2 text-xs text-port-text-muted">Video actions use the video from the post this replies to.</p>}
      {suggested.size > 0 && <p className="mt-2 text-xs text-port-text-muted">Suggested: {[...suggested.values()].join(' ')}</p>}
      {pickingBoard && <MoodBoardPicker boards={boards} busy={busy} onCancel={() => setPickingBoard(false)} onPick={(extra) => run('add-to-mood-board', extra, () => setPickingBoard(false))} />}
      {cardError?.scope === 'card' && <p role="alert" className="mt-2 text-sm text-port-error">{cardError.message}</p>}
      {post.note && <p className="mt-2 wrap-anywhere text-xs text-port-text-muted">{post.note}{post.decidedBy ? ` (${post.decidedBy})` : ''}</p>}
      <XCreatorReference post={post} busy={busy} error={cardError?.scope === 'reference' ? cardError.message : ''} onSave={(reference, onSaved) => onReference(post, reference, onSaved)} />
      {post.actions.length > 0 && <ul className="mt-2 space-y-1 border-t border-port-border pt-2">{post.actions.map((entry, index) => (
        <ActionResult
          key={`${entry.at}-${index}`}
          entry={entry}
          busy={busy}
          onRetry={index === lastDownload && entry.status === 'failed' ? () => run('download-video') : null}
        />
      ))}</ul>}
    </article>
  );
}

/**
 * Likes & bookmarks tab of the X page: the watch settings, a manual add, and
 * the triage inbox where every post's checklist can be run or re-run.
 */
export default function XSavedPanel({ account }) {
  const accountId = account.id;
  const [watch, setWatch] = useState(null);
  const [counts, setCounts] = useState(null);
  // The view lives in the URL so a reload or shared link restores it. Defaults stay out of the query string.
  const [searchParams, updateParams] = useUrlParams();
  const stateParam = searchParams.get('state');
  const filter = FILTERS.some((entry) => entry.id === stateParam) ? stateParam : 'pending';
  const urlQ = searchParams.get('q') || '';
  const mediaParam = searchParams.get('media');
  const media = MEDIA_CHIPS.some((chip) => chip.id === mediaParam) ? mediaParam : '';
  const sourceParam = searchParams.get('source');
  const source = SOURCE_CHIPS.some((chip) => chip.id === sourceParam) ? sourceParam : '';
  const referenceParam = searchParams.get('reference');
  const reference = referenceParam === 'any' || Object.hasOwn(RELEVANCE_LABELS, referenceParam) ? referenceParam : '';
  const ageParam = searchParams.get('ageBand');
  const ageBand = Object.hasOwn(AGE_LABELS, ageParam) ? ageParam : '';
  const ratioParam = searchParams.get('minRatio');
  const minRatio = ['1', '5', '10'].includes(ratioParam) ? ratioParam : '';
  const hasReferenceFilters = Boolean(reference || ageBand || minRatio);
  const [searchInput, setSearchInput] = useState(urlQ);
  const [scheduleQMirror, cancelQMirror] = useCancelableDebounce();
  // The last q this panel wrote: any other URL q (Back/Forward, a pasted link) is external and replaces the field.
  const mirroredQ = useRef(urlQ);
  useEffect(() => {
    if (urlQ === mirroredQ.current) return;
    mirroredQ.current = urlQ;
    cancelQMirror();
    setSearchInput(urlQ);
  }, [urlQ, cancelQMirror]);
  const setFilter = (next) => updateParams({ state: next === 'pending' ? null : next });
  const setSearch = (next) => {
    setSearchInput(next);
    scheduleQMirror(() => {
      mirroredQ.current = next.trim();
      updateParams({ q: next.trim() }, { replace: true });
    }, next ? SEARCH_DEBOUNCE_MS : 0);
  };
  const toggleParam = (key, current, value) => updateParams({ [key]: current === value ? null : value });
  const clearContentFilters = () => {
    cancelQMirror();
    mirroredQ.current = '';
    setSearchInput('');
    updateParams({ q: null, media: null, source: null, reference: null, ageBand: null, minRatio: null });
  };
  const hasContentFilters = Boolean(urlQ || media || source || hasReferenceFilters);
  const viewQuery = useMemo(() => ({
    ...(filter === 'all' ? {} : { state: filter }),
    ...(urlQ ? { q: urlQ } : {}),
    ...(media ? { media } : {}),
    ...(source ? { source } : {}),
    ...(reference ? { reference } : {}),
    ...(ageBand ? { ageBand } : {}),
    ...(minRatio ? { minRatio } : {}),
  }), [filter, urlQ, media, source, reference, ageBand, minRatio]);
  const [busyKeys, setBusyKeys] = useState(() => new Set());
  const isBusy = (key) => busyKeys.has(key);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [signInPath, setSignInPath] = useState(null);
  const [cardErrors, setCardErrors] = useState({});
  const [url, setUrl] = useState('');
  const [boards, setBoards] = useState([]);
  const urlId = useId();
  const intervalId = useId();
  const triageId = useId();
  const filterId = useId();
  const replyFilterHelpId = useId();

  const fetchPage = useCallback(async ({ cursor, signal }) => {
    const query = cursor ? { ...viewQuery, before: cursor } : viewQuery;
    const { watch, posts, counts, signalsVersion, nextBefore } = await getXSaved(accountId, query, { silent: true, signal });
    return { items: posts.map((post) => ({ ...post, id: post.remoteId })), meta: { watch, counts, signalsVersion }, nextCursor: nextBefore };
  }, [accountId, viewQuery]);
  const { items, meta, loaded, loading, error: listError, hasMore, loadMore, refreshFirst, syncFirst, setItems } = usePagedCollection(fetchPage, {
    replaceOnRefresh: true,
  });
  const activeView = useRef({ filter, viewQuery, refreshFirst, syncFirst });
  activeView.current = { filter, viewQuery, refreshFirst, syncFirst };

  useEffect(() => {
    if (meta) {
      setWatch(meta.watch);
      setCounts(meta.counts);
    }
  }, [meta]);
  useEffect(() => {
    listMoodBoardNames({ silent: true }).then((result) => setBoards(Array.isArray(result) ? result : []), () => setBoards([]));
  }, []);
  const reconcileFirst = useCallback(async () => {
    const { filter: reqFilter, viewQuery: query, refreshFirst: reload } = activeView.current;
    // A changed reference may leave the filtered cohort, including on an older page.
    if (query.reference || query.ageBand || query.minRatio) return reload();
    const { watch: nextWatch, posts, counts: nextCounts } = await getXSaved(accountId, query, { silent: true }).catch(() => ({}));
    if (!posts || activeView.current.viewQuery !== query) return;
    setWatch(nextWatch);
    setCounts(nextCounts);
    setItems((previous) => {
      const seen = new Set();
      const merged = [];
      for (const post of posts) {
        merged.push({ ...post, id: post.remoteId });
        seen.add(post.remoteId);
      }
      for (const existing of previous) {
        if (!seen.has(existing.id) && matchesFilter(existing, reqFilter)) {
          merged.push(existing);
        }
      }
      return merged;
    });
  }, [accountId, setItems]);

  useSocketEvent('x:saved:changed', (payload) => {
    if (payload?.accountId == null || payload.accountId === accountId) void reconcileFirst();
  }, { reconcile: () => void reconcileFirst() });

  useEffect(() => {
    if (!loaded) return;
    const visibleIds = new Set(items.map((post) => post.remoteId));
    setCardErrors((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((id) => visibleIds.has(id))) return prev;
      const next = {};
      for (const id of keys) {
        if (visibleIds.has(id)) next[id] = prev[id];
      }
      return next;
    });
  }, [items, loaded]);

  const clearCardError = (postId) => setCardErrors((prev) => {
    if (!Object.hasOwn(prev, postId)) return prev;
    const next = { ...prev };
    delete next[postId];
    return next;
  });

  const act = (key, promise, onSuccess, { postId, scope = 'card' } = {}) => {
    setBusyKeys((prev) => new Set(prev).add(key));
    if (postId) clearCardError(postId);
    else { setError(''); setSignInPath(null); }
    setNotice('');
    return promise
      .then(onSuccess, (err) => {
        const message = err?.message || 'Action failed.';
        if (postId) {
          setCardErrors((prev) => ({ ...prev, [postId]: { scope, message } }));
          // Keep loaded older pages on transient per-card failure; syncFirst still
          // prunes departed cards when the fresh first page is the whole collection.
          void activeView.current.syncFirst();
        } else {
          setError(message);
          setSignInPath(err?.context?.livePath ?? null);
          void activeView.current.refreshFirst();
        }
      })
      .finally(() => setBusyKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      }));
  };
  const replacePost = (next) => setItems((previous) => (
    matchesFilter(next, activeView.current.filter)
      ? previous.map((post) => post.id === next.remoteId ? { ...next, id: post.id } : post)
      : previous.filter((post) => post.id !== next.remoteId)
  ));

  const saveWatch = (updates) => act('watch', updateXSavedWatch(accountId, updates, { silent: true }), (result) => {
    setWatch(result);
    if (updates.replyLikes !== undefined || updates.ignoreReplyLikes !== undefined || updates.ignoreOwnReplyLikes !== undefined) void activeView.current.refreshFirst();
  });
  const toggleSource = (source) => {
    const sources = watch.sources.includes(source) ? watch.sources.filter((value) => value !== source) : [...watch.sources, source];
    if (sources.length) saveWatch({ sources });
  };
  const checkNow = () => act('check', checkXSaved(accountId, { silent: true }), (result) => {
    setNotice([
      `${result.added} new saved post(s).`,
      result.triage?.queued ? 'An agent task is triaging them.' : '',
      result.triage?.mode === 'mind' && result.added ? `They wait in the Persistent Mind's queue${result.triage.woke ? ', and it was woken' : ' for its next wake'}.` : '',
      result.baseline ? `Recorded ${result.baseline} post(s) you had already saved; new saves from now on go through the checklist.` : '',
    ].filter(Boolean).join(' '));
    void activeView.current.refreshFirst();
  });
  const addPost = (event) => {
    event.preventDefault();
    if (!url.trim()) return;
    act('add', addXSaved(accountId, url.trim(), { silent: true }), (post) => {
      setUrl('');
      if (activeView.current.filter === 'pending' && !hasContentFilters && matchesFilter(post, 'pending')) {
        void setItems((previous) => [{ ...post, id: post.remoteId }, ...previous.filter((candidate) => candidate.id !== post.remoteId)]);
      }
      // A new post must be visible: drop any search or filter that could hide it.
      cancelQMirror();
      mirroredQ.current = '';
      setSearchInput('');
      updateParams({ state: null, q: null, media: null, source: null, reference: null, ageBand: null, minRatio: null });
    });
  };
  const runAction = (post, input, onSaved) => act(
    `post-${post.remoteId}`,
    runXSavedAction(accountId, post.remoteId, input, { silent: true }),
    ({ post: next, result }) => {
      void replacePost(next);
      onSaved?.();
      let outcome = 'done.';
      if (result?.status === 'pending') {
        if (input.action === 'download-video') outcome = 'started. It shows Done once the video is in the library.';
        else if (input.action === 'study-video-style') outcome = 'study task queued. The entry updates when the task finishes.';
        else outcome = 'Agent task queued.';
      }
      setNotice(`${X_SAVED_ACTION_LABELS[input.action]}: ${outcome}`);
    },
    { postId: post.remoteId, scope: 'card' },
  );
  const refreshPost = (post) => act(
    `refresh-${post.remoteId}`,
    refreshXSavedPost(accountId, post.remoteId, { silent: true }),
    (next) => {
      void replacePost(next);
      setNotice('Saved post preview refreshed.');
    },
    { postId: post.remoteId, scope: 'card' },
  );
  const setState = (post, state, note, onSaved) => act(
    `post-${post.remoteId}`,
    updateXSavedPost(accountId, post.remoteId, note !== undefined ? { state, note } : { state }, { silent: true }),
    (next) => {
      void replacePost(next);
      onSaved?.();
    },
    { postId: post.remoteId, scope: 'card' },
  );

  const saveReference = (post, creatorReference, onSaved) => act(
    `post-${post.remoteId}`,
    updateXSavedPost(accountId, post.remoteId, { creatorReference }, { silent: true }),
    (next) => {
      void replacePost(next);
      onSaved();
      if (activeView.current.viewQuery.reference || activeView.current.viewQuery.ageBand || activeView.current.viewQuery.minRatio) void activeView.current.refreshFirst();
    },
    { postId: post.remoteId, scope: 'reference' },
  );

  const loadingPosts = <div className="mt-4 text-sm text-port-text-muted"><BrailleSpinner text="Loading saved posts…" /></div>;
  const pageControls = (listError || (loaded && (hasMore || loading))) && (
    <InfiniteScrollFooter hasMore={hasMore} loading={loading} error={listError} onLoadMore={loadMore} autoLoad={false} label="Load older" />
  );

  if (!watch) return listError ? pageControls : loadingPosts;

  return (
    <div className="space-y-4">
      <section className="rounded border border-port-border bg-port-card p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="font-semibold text-port-text">Act on what @{account.username} likes and bookmarks</h2>
            <p className="mt-1 text-sm text-port-text-muted">PortOS reads your likes and bookmarks in its own browser, which must be signed in to X as @{account.username}. Each new post goes through the checklist. Nothing is posted to X.</p>
          </div>
          <button type="button" className={buttonClass} disabled={isBusy('check')} onClick={checkNow}><RefreshCw size={15} className="mr-1 inline" />{isBusy('check') ? 'Checking…' : 'Check now'}</button>
        </div>
        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <label className="flex items-center gap-2 text-sm text-port-text">
            <input type="checkbox" checked={watch.enabled} disabled={isBusy('watch')} onChange={(event) => saveWatch({ enabled: event.target.checked })} />
            Watch automatically
          </label>
          <div className="flex flex-wrap items-center gap-3 text-sm text-port-text">
            {[['like', 'Likes', Heart], ['bookmark', 'Bookmarks', Bookmark]].map(([source, label, Icon]) => (
              <label key={source} className="flex items-center gap-1">
                <input type="checkbox" checked={watch.sources.includes(source)} disabled={isBusy('watch') || (watch.sources.length === 1 && watch.sources.includes(source))} onChange={() => toggleSource(source)} />
                <Icon size={14} />{label}
              </label>
            ))}
          </div>
          <div className="sm:col-span-2">
            <label htmlFor={`${replyFilterHelpId}-select`} className="block text-sm text-port-text">Which liked posts to watch</label>
            <select id={`${replyFilterHelpId}-select`} aria-describedby={replyFilterHelpId} className={fieldClass}
              value={watch.replyLikes ?? replyLikesMode(watch)}
              disabled={isBusy('watch')} onChange={event => saveWatch({ replyLikes: event.target.value })}>
              <option value="source">Source posts only (default)</option>
              <option value="skip-own">Skip replies to my posts only</option>
              <option value="all">Include all replies</option>
            </select>
            <p id={replyFilterHelpId} className="text-xs text-port-text-muted">Bookmarks and links you add manually still go through the checklist.</p>
          </div>
          <div>
            <label htmlFor={intervalId} className="text-xs text-port-text-muted">Check every</label>
            <select id={intervalId} className={fieldClass} value={watch.intervalMinutes} disabled={isBusy('watch')} onChange={(event) => saveWatch({ intervalMinutes: Number(event.target.value) })}>
              {X_SAVED_INTERVALS.map((minutes) => <option key={minutes} value={minutes}>{intervalLabel(minutes)}</option>)}
            </select>
          </div>
          <div>
            <label htmlFor={triageId} className="text-xs text-port-text-muted">Who handles new saves</label>
            <select id={triageId} className={fieldClass} value={watch.triage} disabled={isBusy('watch')} onChange={(event) => saveWatch({ triage: event.target.value })}>
              {TRIAGE_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
            {watch.triage === 'mind' && <Link to="/cos/mind?panel=inputs" className="mt-1 block text-xs text-port-accent hover:underline">See the Mind's queue</Link>}
          </div>
          {watch.triage === 'mind' && (
            <label className="flex items-start gap-2 text-sm text-port-text sm:col-span-2">
              <input type="checkbox" className="mt-1" checked={watch.allowMindRenders === true} disabled={isBusy('watch')}
                onChange={event => saveWatch({ allowMindRenders: event.target.checked })} />
              <span>Let Mind queue local draft renders
                <span className="block text-xs text-port-text-muted">One original image or short video per post. Nothing is published.</span>
              </span>
            </label>
          )}
          {watch.triage === 'mind' && watch.allowMindRenders && (
            <label className="flex items-start gap-2 text-sm text-port-text sm:col-span-2">
              <input type="checkbox" className="mt-1" checked={watch.allowMindHostedRenders === true} disabled={isBusy('watch')}
                onChange={event => saveWatch({ allowMindHostedRenders: event.target.checked })} />
              <span>Also allow approved hosted draft providers
                <span className="block text-xs text-port-text-muted">Sends original draft prompts to the provider. Approved metered providers can incur charges.</span>
              </span>
            </label>
          )}
        </div>
        <p className="mt-3 text-xs text-port-text-muted">
          {watch.checkedAt ? `Last checked ${formatDateTime(watch.checkedAt, '')}.` : 'Not checked yet. The first check records what is already saved without acting on it.'}
          {watch.lastError ? ` Last error: ${watch.lastError}` : ''}
        </p>
        <form className="mt-3 flex flex-col gap-2 sm:flex-row" onSubmit={addPost}>
          <label htmlFor={urlId} className="sr-only">X post URL</label>
          <input id={urlId} className={fieldClass} placeholder="Paste an X post URL to run it through the checklist" value={url} maxLength={2000} onChange={(event) => setUrl(event.target.value)} />
          <button type="submit" className={secondaryButton} disabled={isBusy('add') || !url.trim()}><Plus size={15} className="mr-1 inline" />Add post</button>
        </form>
        {error && <p role="alert" className="mt-3 text-sm text-port-error">{error} <OpenTabLink path={signInPath} /></p>}
        {notice && <p role="status" className="mt-3 text-sm text-port-success">{notice}</p>}
      </section>
      <section className="rounded border border-port-border bg-port-card p-4">
        <TabPills tabs={FILTERS.map((entry) => ({
          ...entry,
          label: counts?.[entry.id] == null ? entry.label : `${entry.label} (${formatCount(counts[entry.id])})`,
        }))} activeTab={filter} onChange={setFilter} ariaLabel="Saved post filter" variant="filter" />
        <div className="mt-3 space-y-2">
          <SearchField label="Search saved posts" value={searchInput} onChange={setSearch} placeholder="Search post text or author" />
          <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Saved post media and source filters">
            {MEDIA_CHIPS.map((chip) => (
              <ToggleChip key={chip.id} id={`${filterId}-media-${chip.id}`} label={chip.label} checked={media === chip.id} onToggle={() => toggleParam('media', media, chip.id)} />
            ))}
            <span className="mx-1 h-5 w-px bg-port-border" aria-hidden="true" />
            {SOURCE_CHIPS.map((chip) => (
              <ToggleChip key={chip.id} id={`${filterId}-source-${chip.id}`} label={chip.label} checked={source === chip.id} onToggle={() => toggleParam('source', source, chip.id)} />
            ))}
            {hasContentFilters && <button type="button" className="text-xs text-port-accent hover:underline" onClick={clearContentFilters}>Clear filters</button>}
          </div>
        </div>
        <div className="mt-3 grid gap-2 sm:grid-cols-3" role="group" aria-label="Creator reference filters">
          <label className="text-xs text-port-text-muted min-w-0">Creator references
            <select className={fieldClass} value={reference} onChange={e => updateParams({ reference: e.target.value || null, state: e.target.value ? 'all' : stateParam })}>
              <option value="">All saved posts</option>
              <option value="any">With creator reference</option>
              {Object.entries(RELEVANCE_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <label className="text-xs text-port-text-muted min-w-0">Post age at observation
            <select className={fieldClass} value={ageBand} onChange={e => updateParams({ ageBand: e.target.value || null, state: e.target.value ? 'all' : stateParam })}>
              <option value="">Any age</option>
              {Object.entries(AGE_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>
          <label className="text-xs text-port-text-muted min-w-0">Views / author followers
            <select className={fieldClass} value={minRatio} onChange={e => updateParams({ minRatio: e.target.value || null, state: e.target.value ? 'all' : stateParam })}>
              <option value="">Any reach (including unknown)</option>
              <option value="1">1× or more</option>
              <option value="5">5× or more</option>
              <option value="10">10× or more</option>
            </select>
          </label>
        </div>
        {loaded
          ? items.length
            ? <div className="mt-4 space-y-3">{items.map((post) => (
              <SavedPostCard
                key={post.id}
                post={post}
                signalsVersion={meta?.signalsVersion}
                boards={boards}
                busy={isBusy(`post-${post.remoteId}`) || isBusy(`refresh-${post.remoteId}`)}
                refreshing={isBusy(`refresh-${post.remoteId}`)}
                cardError={cardErrors[post.remoteId]}
                onAction={runAction}
                onState={setState}
                onRefresh={refreshPost}
                onReference={saveReference}
              />
            ))}</div>
            : hasContentFilters
              ? (
                <p className="mt-4 text-sm text-port-text-muted">
                  No saved posts match these filters in this tab.{' '}
                  <button type="button" className="text-port-accent hover:underline" onClick={clearContentFilters}>Clear filters</button>
                </p>
              )
              : <p className="mt-4 text-sm text-port-text-muted">{filter === 'pending' ? 'Nothing waiting. New likes and bookmarks show up here.' : 'No posts here.'}</p>
          : !listError && loadingPosts}
        {pageControls}
      </section>
    </div>
  );
}
