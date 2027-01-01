import LimitedTextarea, { isTextOverLimit } from '../components/ui/LimitedTextarea.jsx';
import TabbedSectionOutlet from '../components/TabbedSectionOutlet';
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from '../lib/router/index.js';
import { AtSign, BarChart3, Bookmark, Check, ExternalLink, FilePen, Flame, Link2, Plus, RefreshCw, ShieldAlert, X as XIcon } from '../components/icons';
import {
  getXAccounts,
  getXPosts,
  getXGrowth,
  getXDrafts,
  updateXAccount,
  createXAccount,
  deleteXAccount,
  syncXAccount,
  openXAccountDestination,
  createXDraft,
  updateXDraft,
  linkXDraft,
  deleteXDraft,
  reviewXDraft,
  openXDraft,
} from '../services/apiX.js';
import Drawer from '../components/Drawer';
import XSavedPanel from '../components/x/XSavedPanel';
import XDraftAttachments, { attachmentsEqual, hasOverLimitAltText, toAttachmentRefs } from '../components/x/XDraftAttachments';
import XDraftMediaEditor from '../components/x/XDraftMediaEditor';
import XDraftTagsFields, { XDraftTagBadges, draftTagsEqual, emptyDraftTags, tagsFromDraft } from '../components/x/XDraftTagsFields';
import XGrowthPanel from '../components/x/XGrowthPanel';
import PageHeader from '../components/PageHeader';
import CollapsibleListItem from '../components/ui/CollapsibleListItem';
import InlineConfirmRow from '../components/ui/InlineConfirmRow';
import PageSkeleton from '../components/ui/PageSkeleton';
import TabPills, { TabPanel } from '../components/ui/TabPills';
import BrailleSpinner from '../components/BrailleSpinner';
import OpenTabLink from '../components/browser/OpenTabLink';
import { useValidTab } from '../hooks/useValidTab';
import { formatCount, formatDateTime } from '../lib/formatters';
import { useSocketEvent } from '../hooks/useSocketEvent';
import useSwapFocus from '../hooks/useSwapFocus.js';

const DRAFT_LIMIT = 4000;

const TABS = [
  { id: 'health', label: 'Reach & health', icon: BarChart3 },
  { id: 'posts', label: 'Posts', icon: AtSign },
  { id: 'drafts', label: 'Drafts', icon: FilePen },
  { id: 'saved', label: 'Likes & bookmarks', icon: Bookmark },
  { id: 'accounts', label: 'Accounts & safety', icon: ShieldAlert },
];
const emptyAccount = { label: '', username: '', enabled: true, notes: '' };
const fieldClass = 'w-full rounded border border-port-border bg-port-bg px-3 py-2 text-sm text-white';
const buttonClass = 'port-btn port-btn-primary';
const secondaryButton = 'rounded border border-port-border px-3 py-2 text-sm text-gray-200 disabled:cursor-not-allowed disabled:opacity-50';

const sameAccount = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const formatDate = (value) => formatDateTime(value, '—');
// Mirrors MAX_DRAFT_AGE_MS in server/services/x.js; the server check stays authoritative.
const APPROVAL_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const isApprovalExpired = (draft) => !draft.approvedAt || Date.now() - new Date(draft.approvedAt).getTime() > APPROVAL_MAX_AGE_MS;
const stateLabel = (state) => ({ draft: 'Draft', pending_review: 'Awaiting review', approved: 'Approved', rejected: 'Rejected', opened: 'Opened in X' }[state] || state);
const xAccountPath = (id, tab) => `/x/${encodeURIComponent(id)}/${tab}`;
const normalizeHandle = (value) => String(value || '').trim().replace(/^@/, '');

function StatusBadge({ value, children }) {
  const classes = value === true
    ? 'border-port-success/40 bg-port-success/10 text-port-success'
    : value === false
      ? 'border-port-error/40 bg-port-error/10 text-port-error'
      : 'border-port-warning/40 bg-port-warning/10 text-port-warning';
  return <span className={`inline-flex items-center gap-1 rounded border px-2 py-1 text-xs ${classes}`}>{value === true ? <Check size={13} /> : value === false ? <XIcon size={13} /> : null}{children}</span>;
}

function DraftCard({ draft, posts = [], tagSuggestions = {}, busy, onUpdate, onLink, onRemove, onReview, onOpen }) {
  const [editBody, setEditBody] = useState(null);
  const [editAttachments, setEditAttachments] = useState([]);
  const [editTags, setEditTags] = useState(emptyDraftTags);
  const [linking, setLinking] = useState(false);
  const linkRef = useSwapFocus(linking);
  const [linkInput, setLinkInput] = useState('');
  const [confirming, setConfirming] = useState(false);
  const editFieldId = useId();
  const linkInputId = useId();
  const linkSelectId = useId();
  const deleteButtonRef = useRef(null);
  const canEdit = draft.state === 'draft' || draft.state === 'rejected';
  const editing = canEdit && editBody !== null;
  const editRef = useSwapFocus(editing);
  const linkedPost = draft.publishedRemoteId ? posts.find((post) => post.remoteId === draft.publishedRemoteId) || null : null;
  const originalPosts = posts.filter((post) => post.kind !== 'reply');

  const startEdit = () => {
    setEditBody(draft.body);
    setEditAttachments(Array.isArray(draft.attachments) ? draft.attachments : []);
    setEditTags(tagsFromDraft(draft));
  };
  const closeEditor = () => {
    setEditBody(null);
    setEditAttachments([]);
    setEditTags(emptyDraftTags);
  };

  const saveEdit = (event) => {
    event.preventDefault();
    if (busy || !editBody.trim() || isTextOverLimit(editBody, DRAFT_LIMIT) || hasOverLimitAltText(editAttachments)) return;
    const payload = { body: editBody.trim() };
    if (!attachmentsEqual(editAttachments, draft.attachments)) {
      payload.attachments = toAttachmentRefs(editAttachments);
    }
    if (!draftTagsEqual(editTags, tagsFromDraft(draft))) {
      payload.pillar = editTags.pillar.trim() || null;
      payload.format = editTags.format.trim() || null;
      payload.hookType = editTags.hookType.trim() || null;
    }
    onUpdate(draft, payload, closeEditor);
  };

  const startLinking = () => {
    setLinkInput(draft.publishedRemoteId || '');
    setLinking(true);
  };
  const closeLinking = () => {
    setLinking(false);
    setLinkInput('');
  };
  const submitLink = (event) => {
    event.preventDefault();
    const trimmed = linkInput.trim();
    if (busy || !trimmed) return;
    onLink(draft, trimmed, closeLinking);
  };

  const linkedUrl = draft.publishedRemoteId
    ? (linkedPost?.sourceUrl || (draft.username ? `https://x.com/${draft.username}/status/${draft.publishedRemoteId}` : `https://x.com/i/status/${draft.publishedRemoteId}`))
    : null;

  return (
    <article className="rounded border border-port-border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <StatusBadge value={draft.state === 'approved' || draft.state === 'opened'}>{stateLabel(draft.state)}</StatusBadge>
        <span className="text-xs text-gray-500">{formatDate(draft.updatedAt)}</span>
      </div>
      {editing ? (
        <form className="mt-3 space-y-2" onSubmit={saveEdit}>
          <label htmlFor={editFieldId} className="sr-only">Edit draft text</label>
          <LimitedTextarea ref={editRef} id={editFieldId} className={fieldClass} rows="4" limit={DRAFT_LIMIT} disabled={busy} value={editBody} onChange={(event) => setEditBody(event.target.value)} />
          <XDraftTagsFields value={editTags} onChange={setEditTags} suggestions={tagSuggestions} disabled={busy} />
          <XDraftMediaEditor attachments={editAttachments} onChange={setEditAttachments} disabled={busy} />
          <div className="flex flex-wrap items-center gap-2">
            <button type="submit" className={buttonClass} disabled={busy || !editBody.trim() || isTextOverLimit(editBody, DRAFT_LIMIT) || hasOverLimitAltText(editAttachments)}>Save changes</button>
            <button type="button" className={secondaryButton} disabled={busy} onClick={closeEditor}>Cancel</button>
          </div>
        </form>
      ) : (
        <>
          <p className="mt-3 whitespace-pre-wrap wrap-anywhere text-sm text-gray-200">{draft.body}</p>
          <XDraftTagBadges pillar={draft.pillar} format={draft.format} hookType={draft.hookType} className="mt-2" />
          <XDraftAttachments
            attachments={draft.attachments}
            state={draft.state}
            disabled={busy}
            showHandoffAccess={draft.state === 'approved' || draft.state === 'opened'}
            onStartEdit={canEdit ? startEdit : undefined}
          />
          {draft.publishedRemoteId && !linking && (
            <div className="mt-2 flex flex-wrap items-center gap-2 rounded border border-port-border bg-port-bg px-2.5 py-1.5 text-xs text-gray-300">
              <Link2 size={13} className="text-port-accent" />
              <span>Linked post:</span>
              <a className="text-port-accent hover:underline" href={linkedUrl} target="_blank" rel="noreferrer">#{draft.publishedRemoteId}</a>
              {linkedPost?.impressions != null && <span className="text-gray-400">· {formatCount(linkedPost.impressions)} impressions</span>}
              <button type="button" className="ml-auto text-gray-400 hover:text-white disabled:opacity-50" disabled={busy} onClick={startLinking}>Change</button>
              <button type="button" className="text-gray-400 hover:text-port-error disabled:opacity-50" disabled={busy} onClick={() => onLink(draft, null, closeLinking)}>Unlink</button>
            </div>
          )}
          {linking && (
            <form className="mt-2 space-y-2 rounded border border-port-border bg-port-bg p-2.5" onSubmit={submitLink}>
              {originalPosts.length > 0 && (
                <div>
                  <label htmlFor={linkSelectId} className="mb-1 block text-xs text-gray-400">Pick a captured post</label>
                  <select
                    id={linkSelectId}
                    className={fieldClass}
                    disabled={busy}
                    value={originalPosts.some((post) => post.remoteId === linkInput) ? linkInput : ''}
                    onChange={(event) => { if (event.target.value) setLinkInput(event.target.value); }}
                  >
                    <option value="">Select a captured original post…</option>
                    {originalPosts.slice(0, 30).map((post) => (
                      <option key={post.remoteId} value={post.remoteId}>
                        {post.remoteId} — {(post.body || '(no text)').slice(0, 60)}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              <div>
                <label htmlFor={linkInputId} className="mb-1 block text-xs text-gray-400">Published X post ID or status URL</label>
                <input
                  ref={linkRef}
                  id={linkInputId}
                  type="text"
                  disabled={busy}
                  placeholder="https://x.com/handle/status/1234567890 or 1234567890"
                  className={fieldClass}
                  value={linkInput}
                  onChange={(event) => setLinkInput(event.target.value)}
                />
              </div>
              <div className="flex flex-wrap gap-2">
                <button type="submit" className={buttonClass} disabled={busy || !linkInput.trim()}>Save link</button>
                <button type="button" className={secondaryButton} disabled={busy} onClick={closeLinking}>Cancel</button>
              </div>
            </form>
          )}
          {confirming ? (
            <fieldset disabled={busy} className="mt-3 disabled:opacity-50">
              <InlineConfirmRow question="Delete this local draft?" onConfirm={() => onRemove(draft)} onCancel={() => setConfirming(false)} autoFocus returnFocusRef={deleteButtonRef} />
            </fieldset>
          ) : (
            <div className="mt-3 flex flex-wrap gap-2">
              {draft.state === 'draft' && <button type="button" className={secondaryButton} disabled={busy} onClick={() => onReview(draft, 'pending_review')}>Submit for review</button>}
              {draft.state === 'pending_review' && <>
                <button type="button" className={buttonClass} disabled={busy} data-voice-guard="exclude" onClick={() => onReview(draft, 'approved')}>Approve</button>
                <button type="button" className={secondaryButton} disabled={busy} onClick={() => onReview(draft, 'rejected')}>Reject</button>
              </>}
              {draft.state === 'approved' && (isApprovalExpired(draft) ? <>
                <span className="self-center text-xs text-port-warning">Approval expired</span>
                <button type="button" className={secondaryButton} disabled={busy} onClick={() => onReview(draft, 'pending_review')}>Re-submit for review</button>
              </> : <button type="button" className={buttonClass} disabled={busy} onClick={() => onOpen(draft)}><ExternalLink size={15} className="mr-1 inline" />Open compose in X</button>)}
              {!draft.publishedRemoteId && !linking && draft.state === 'opened' && (
                <button ref={linkRef} type="button" className={secondaryButton} disabled={busy} onClick={startLinking}>
                  <Link2 size={14} className="mr-1 inline" />Link to post
                </button>
              )}
              {canEdit && <button ref={editRef} type="button" className={secondaryButton} disabled={busy} onClick={startEdit}>Edit</button>}
              <button type="button" ref={deleteButtonRef} className={secondaryButton} disabled={busy} onClick={() => setConfirming(true)}>Delete</button>
            </div>
          )}
        </>
      )}
      {draft.reviewNote && <p className="mt-2 wrap-anywhere text-xs text-gray-500">{draft.reviewNote}</p>}
    </article>
  );
}

export default function XPage() {
  const navigate = useNavigate();
  const { accountId: routeAccountId } = useParams();
  const activeRouteTab = useValidTab(TABS, 'health');
  const [searchParams, setSearchParams] = useSearchParams();
  const [accounts, setAccounts] = useState([]);
  const [posts, setPosts] = useState([]);
  const [drafts, setDrafts] = useState([]);
  const [growth, setGrowth] = useState(null);
  const [resourcesAccountId, setResourcesAccountId] = useState(null);
  const [loading, setLoading] = useState(true);
  const [accountsReadError, setAccountsReadError] = useState('');
  const [postRead, setPostRead] = useState({ status: 'loading', error: '' });
  const [draftRead, setDraftRead] = useState({ status: 'loading', error: '' });
  const [growthRead, setGrowthRead] = useState({ status: 'loading', error: '' });
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [signInPath, setSignInPath] = useState(null);
  const [notice, setNotice] = useState('');
  const [accountForm, setAccountForm] = useState(emptyAccount);
  const [savedAccountForm, setSavedAccountForm] = useState(emptyAccount);
  const [accountFormError, setAccountFormError] = useState('');
  const [deleteAccountId, setDeleteAccountId] = useState(null);
  const [draftBody, setDraftBody] = useState('');
  const [draftAttachments, setDraftAttachments] = useState([]);
  const [draftTags, setDraftTags] = useState(emptyDraftTags);
  const [followUpContext, setFollowUpContext] = useState(null);
  const [draftDeletion, setDraftDeletion] = useState(null);
  const selectedLoadRef = useRef({ posts: 0, drafts: 0, growth: 0 });
  const latestLoadRef = useRef({ posts: null, drafts: null, growth: null });
  const accountsLoadRef = useRef(0);
  const accountsLoadedRef = useRef(false);
  const currentAccountIdRef = useRef(null);
  const selectedAccountIdRef = useRef(null);
  const savedAccountRef = useRef(emptyAccount);
  const defaultAccount = accounts.find(account => account.enabled) || accounts[0] || null;
  // A missing route starts on an enabled account; an invalid explicit account
  // link must not silently redirect a write or browser action to another one.
  const selected = routeAccountId ? accounts.find(account => account.id === routeAccountId) || null : defaultAccount;
  const accountId = selected?.id ?? null;
  currentAccountIdRef.current = accountId;
  const activeTab = selected ? activeRouteTab : 'accounts';
  const accountFormMode = searchParams.get('xAccount');
  const accountDrawerOpen = accountFormMode === 'new' || (accountFormMode === 'edit' && Boolean(selected));
  // The diagnostic and "open on X" actions resolve `account.username` SERVER-side
  // from the saved record, so an unsaved handle edit would silently run against the
  // old handle while the form shows the new one. Dirtiness is deliberately NOT
  // scoped to `accountFormMode === 'edit'`: closing the drawer keeps the draft, so
  // the mismatch outlives the drawer. Mirrors StackerNews.jsx's gate.
  const accountFormDirty = Boolean(selected) && !sameAccount(accountForm, savedAccountForm);
  const accountActionsDisabled = accountFormDirty || Boolean(busy);
  const discardAccountEdits = () => { setAccountForm(savedAccountForm); setAccountFormError(''); };
  const unsavedAccountNotice = accountFormDirty && <div className="mt-4 flex flex-wrap items-center gap-2 rounded border border-port-warning/40 bg-port-warning/10 p-3"><p className="text-sm text-port-warning">Unsaved changes to this account. Save it before running these checks.</p><button type="button" className={secondaryButton} disabled={Boolean(busy)} onClick={discardAccountEdits}>Discard changes</button></div>;
  const visiblePosts = resourcesAccountId === accountId ? posts : [];
  const visibleDrafts = resourcesAccountId === accountId ? drafts : [];
  const visibleGrowth = resourcesAccountId === accountId ? growth : null;
  const tagSuggestions = visibleGrowth?.tagSuggestions || {};
  const breakoutIds = new Set((visibleGrowth?.breakouts || []).map((item) => item.remoteId));
  const draftsByRemoteId = new Map();
  for (const draft of visibleDrafts) {
    if (draft.publishedRemoteId) draftsByRemoteId.set(draft.publishedRemoteId, draft);
  }
  const currentDeletion = draftDeletion?.accountId === accountId ? draftDeletion : null;
  const queuedDrafts = [...visibleDrafts];
  // The socket notification can remove this row before the DELETE response arrives.
  if (currentDeletion && !queuedDrafts.some((draft) => draft.id === currentDeletion.draft.id)) {
    queuedDrafts.splice(currentDeletion.index, 0, currentDeletion.draft);
  }

  const openAccountForm = useCallback((mode) => {
    setAccountFormError('');
    setSearchParams((previous) => {
      const next = new URLSearchParams(previous);
      if (mode) next.set('xAccount', mode);
      else next.delete('xAccount');
      return next;
    }, { replace: true });
  }, [setSearchParams]);
  const closeAccountForm = useCallback(() => openAccountForm(null), [openAccountForm]);

  const openEditAccount = (account) => {
    setAccountForm({ label: account.label, username: account.username, enabled: account.enabled, notes: account.notes || '' });
    navigate(`${xAccountPath(account.id, 'accounts')}?xAccount=edit`);
  };

  // `refresh` is a socket-driven silent reload: keep the rendered list and skip the
  // skeleton. Callers that bind it to a DOM event must wrap it, since the event object
  // would otherwise be truthy. Only the latest call may write, so an older response
  // cannot restore a removed account or replace a newer read.
  const loadAccounts = useCallback(async (refresh = false) => {
    const requestId = ++accountsLoadRef.current;
    if (!refresh) {
      setLoading(true);
      setAccountsReadError('');
    }
    try {
      const result = await getXAccounts({ silent: true });
      if (accountsLoadRef.current !== requestId) return;
      accountsLoadedRef.current = true;
      setAccountsReadError('');
      setAccounts(result.accounts || []);
    } catch (err) {
      if (accountsLoadRef.current !== requestId) return;
      // A silent refresh keeps a list already on screen; the next socket event retries it.
      if (refresh && accountsLoadedRef.current) return;
      setAccountsReadError(err.message || 'Could not load X accounts.');
    } finally {
      if (accountsLoadRef.current === requestId) setLoading(false);
    }
  }, []);

  const loadResource = useCallback((kind, refresh = false) => {
    const requestedAccountId = accountId;
    if (currentAccountIdRef.current !== requestedAccountId) {
      return Promise.resolve({ ok: false, stale: true, error: '' });
    }
    const requestId = ++selectedLoadRef.current[kind];
    const setRead = kind === 'posts' ? setPostRead : kind === 'drafts' ? setDraftRead : setGrowthRead;
    const read = kind === 'posts' ? getXPosts : kind === 'drafts' ? getXDrafts : getXGrowth;
    if (!refresh) setRead({ status: 'loading', error: '' });
    if (!requestedAccountId) {
      latestLoadRef.current[kind] = null;
      return Promise.resolve({ ok: false, error: '' });
    }
    const settleSuperseded = () => {
      if (currentAccountIdRef.current !== requestedAccountId) {
        return { ok: false, stale: true, error: '' };
      }
      const latest = latestLoadRef.current[kind];
      if (latest && latest.accountId === requestedAccountId && latest.requestId > requestId) {
        return latest.promise;
      }
      return { ok: false, stale: true, error: `Could not verify refreshed X ${kind}.` };
    };
    const promise = (async () => {
      try {
        const result = await read(requestedAccountId, { silent: true });
        if (selectedLoadRef.current[kind] !== requestId || currentAccountIdRef.current !== requestedAccountId) {
          return settleSuperseded();
        }
        if (kind === 'posts') setPosts(result.posts || []);
        else if (kind === 'drafts') setDrafts(result.drafts || []);
        else setGrowth(result || null);
        setRead({ status: 'ready', error: '' });
        return { ok: true };
      } catch (err) {
        if (selectedLoadRef.current[kind] !== requestId || currentAccountIdRef.current !== requestedAccountId) {
          return settleSuperseded();
        }
        const message = err.message || `Could not load X ${kind}.`;
        // A silent reload keeps items already shown; the error replaces only a read with no data.
        setRead((previous) => (refresh && previous.status === 'ready' ? previous : { status: 'error', error: message }));
        return { ok: false, error: message };
      }
    })();
    latestLoadRef.current[kind] = { accountId: requestedAccountId, requestId, promise };
    return promise;
  }, [accountId]);

  const loadSelected = useCallback((refresh = false) => {
    setResourcesAccountId(accountId);
    if (!refresh) {
      setPosts([]);
      setDrafts([]);
      setGrowth(null);
    }
    loadResource('posts', refresh);
    loadResource('drafts', refresh);
    loadResource('growth', refresh);
  }, [accountId, loadResource]);

  const resourceError = (message, retry, label) => <div role="alert" className="mt-3 rounded border border-port-error p-3 text-sm text-port-error">{message} <button type="button" className={secondaryButton} onClick={retry}>Retry {label}</button></div>;

  useEffect(() => { loadAccounts(); }, [loadAccounts]);
  useEffect(() => {
    if (routeAccountId || !accountId) return;
    const query = searchParams.toString();
    navigate(`${xAccountPath(accountId, activeRouteTab)}${query ? `?${query}` : ''}`, { replace: true });
  }, [accountId, activeRouteTab, navigate, routeAccountId, searchParams]);
  useEffect(() => { loadSelected(); }, [loadSelected]);
  const reconcile = () => {
    void loadAccounts(true);
    if (accountId) void loadSelected(true);
  };
  useSocketEvent('x:changed', payload => {
    void loadAccounts(true);
    if (accountId && (payload?.accountId == null || payload.accountId === accountId)) void loadSelected(true);
  }, { reconcile });
  useEffect(() => {
    if (!selected) {
      selectedAccountIdRef.current = null;
      setFollowUpContext(null);
      return;
    }
    const next = { label: selected.label, username: selected.username, enabled: selected.enabled, notes: selected.notes || '' };
    const switched = selectedAccountIdRef.current !== selected.id;
    if (switched) {
      setDraftBody('');
      setDraftAttachments([]);
      setDraftTags(emptyDraftTags);
      setFollowUpContext(null);
      setDraftDeletion(null);
      setDeleteAccountId(null);
      setAccountFormError('');
      setError('');
      setNotice('');
    }
    setAccountForm((current) => switched || sameAccount(current, savedAccountRef.current) ? next : current);
    setSavedAccountForm(next);
    savedAccountRef.current = next;
    selectedAccountIdRef.current = selected.id;
  }, [selected]);

  const finish = (key, promise, onSuccess) => {
    setBusy(key);
    setError('');
    setSignInPath(null);
    setNotice('');
    promise.then(onSuccess, (err) => {
      if (currentAccountIdRef.current !== accountId) return;
      setError(err.message);
      setSignInPath(err.context?.livePath ?? null);
    }).finally(() => setBusy(''));
  };

  const updateAccountForm = (key, value) => setAccountForm((previous) => ({ ...previous, [key]: value }));
  const saveAccount = (event) => {
    event.preventDefault();
    const label = accountForm.label.trim();
    const username = normalizeHandle(accountForm.username);
    if (!label || !username) {
      setAccountFormError('A local label and X username are required.');
      return;
    }
    setAccountFormError('');
    const payload = { label, username, enabled: accountForm.enabled, notes: accountForm.notes };
    if (accountFormMode === 'edit' && selected) {
      const savedId = selected.id;
      finish('save-account', updateXAccount(savedId, payload, { silent: true }), (result) => {
        setAccounts((previous) => previous.map((candidate) => candidate.id === result.id ? result : candidate));
        if (currentAccountIdRef.current === savedId) {
          const next = { label: result.label, username: result.username, enabled: result.enabled, notes: result.notes || '' };
          setAccountForm(next);
          setSavedAccountForm(next);
          savedAccountRef.current = next;
          closeAccountForm();
          setNotice('X account settings saved.');
        }
      });
      return;
    }
    finish('create-account', createXAccount(payload, { silent: true }), (result) => {
      setAccounts((previous) => [...previous, result]);
      setAccountForm(emptyAccount);
      closeAccountForm();
      navigate(xAccountPath(result.id, 'health'));
      setNotice('X account added.');
    });
  };

  const removeAccount = (id) => finish(`delete-account-${id}`, deleteXAccount(id, { silent: true }), () => {
    setAccounts((previous) => previous.filter((candidate) => candidate.id !== id));
    setDeleteAccountId(null);
    if (id === accountId) {
      const remaining = accounts.filter(candidate => candidate.id !== id);
      const next = remaining.find(candidate => candidate.enabled) || remaining[0];
      navigate(next ? xAccountPath(next.id, 'accounts') : '/x', { replace: true });
    }
    setNotice('X account removed.');
  });

  const sync = () => selected && finish('sync', syncXAccount(selected.id, { silent: true }), (result) => {
    setAccounts((previous) => previous.map((candidate) => candidate.id === result.account.id ? result.account : candidate));
    if (currentAccountIdRef.current !== selected.id) return;
    ++selectedLoadRef.current.posts;
    setPosts(result.posts || []);
    setResourcesAccountId(selected.id);
    setPostRead({ status: 'ready', error: '' });
    void loadResource('growth', true);
    if (result.linkedDrafts > 0) void loadResource('drafts', true);
    const linkSuffix = result.linkedDrafts > 0 ? ` Linked ${result.linkedDrafts} opened draft(s) to published posts.` : '';
    setNotice(`Diagnostic complete: ${result.ingested} public post(s) captured.${linkSuffix}`);
  });

  const openDestination = (kind) => selected && finish(`open-${kind}`, openXAccountDestination(selected.id, kind, { silent: true }), () => {
    if (currentAccountIdRef.current !== accountId) return;
    setNotice('Opened the requested X page in the managed browser.');
  });

  const createDraft = (event) => {
    event.preventDefault();
    if (!selected || !draftBody.trim() || isTextOverLimit(draftBody, DRAFT_LIMIT) || hasOverLimitAltText(draftAttachments)) return;
    const payload = {
      accountId: selected.id,
      body: draftBody.trim(),
      ...(draftAttachments.length ? { attachments: toAttachmentRefs(draftAttachments) } : {}),
      ...(draftTags.pillar.trim() ? { pillar: draftTags.pillar.trim() } : {}),
      ...(draftTags.format.trim() ? { format: draftTags.format.trim() } : {}),
      ...(draftTags.hookType.trim() ? { hookType: draftTags.hookType.trim() } : {}),
    };
    finish('create-draft', createXDraft(payload, { silent: true }), (result) => {
      if (currentAccountIdRef.current !== accountId) return;
      setDrafts((previous) => [result, ...previous]);
      setDraftBody('');
      setDraftAttachments([]);
      setDraftTags(emptyDraftTags);
      setFollowUpContext(null);
      void loadResource('growth', true);
      setNotice('Draft saved locally. Submit it for review when you are ready.');
    });
  };

  const updateDraft = (draft, payload, closeEditor) => {
    ++selectedLoadRef.current.drafts;
    finish(`update-draft-${draft.id}`, updateXDraft(draft.id, payload, { silent: true }), (result) => {
      if (currentAccountIdRef.current !== result.accountId) return;
      setDrafts((previous) => previous.map((candidate) => candidate.id === result.id ? result : candidate));
      closeEditor();
      void loadResource('growth', true);
      setNotice('Draft changes saved.');
    });
  };

  const linkDraft = (draft, publishedRemoteId, closeLinking) => {
    ++selectedLoadRef.current.drafts;
    finish(`link-draft-${draft.id}`, linkXDraft(draft.id, publishedRemoteId, { silent: true }), (result) => {
      if (currentAccountIdRef.current !== result.accountId) return;
      setDrafts((previous) => previous.map((candidate) => candidate.id === result.id ? result : candidate));
      closeLinking();
      void loadResource('growth', true);
      setNotice(result.publishedRemoteId ? `Linked draft to post #${result.publishedRemoteId}.` : 'Unlinked draft from published post.');
    });
  };

  const handleDraftFollowUp = (breakout) => {
    if (!accountId || !breakout) return;
    const suggestedPillar = breakout?.draft?.pillar || '';
    const suggestedFormat = breakout?.draft?.format || '';
    const hasSuggestedTags = Boolean(suggestedPillar || suggestedFormat);
    const hasUnsavedComposer = Boolean(
      draftBody.trim()
      || draftAttachments.length > 0
      || !draftTagsEqual(draftTags, emptyDraftTags),
    );
    const tagsDiffer = hasSuggestedTags && (
      (suggestedPillar && draftTags.pillar.trim() !== suggestedPillar)
      || (suggestedFormat && draftTags.format.trim() !== suggestedFormat)
    );
    if (!hasUnsavedComposer) {
      setDraftTags({
        pillar: suggestedPillar,
        format: suggestedFormat,
        hookType: '',
      });
    }
    setFollowUpContext({
      remoteId: breakout.remoteId,
      multiplier: breakout.multiplier,
      impressions: breakout.impressions,
      ageHours: breakout.ageHours,
      body: breakout.body || '',
      sourceUrl: breakout.sourceUrl || '',
      pillar: suggestedPillar,
      format: suggestedFormat,
      tagsPending: hasUnsavedComposer && tagsDiffer,
    });
    setNotice('');
    navigate(xAccountPath(accountId, 'drafts'));
  };

  const applyFollowUpTags = () => {
    if (!followUpContext) return;
    setDraftTags((previous) => ({
      pillar: followUpContext.pillar || previous.pillar,
      format: followUpContext.format || previous.format,
      hookType: previous.hookType,
    }));
    setFollowUpContext((previous) => (previous ? { ...previous, tagsPending: false } : null));
  };

  const removeDraft = (draft) => {
    if (busy || currentDeletion) return;
    const deletion = { accountId, draft, index: visibleDrafts.findIndex((item) => item.id === draft.id), removing: false };
    ++selectedLoadRef.current.drafts;
    setDraftDeletion(deletion);
    const request = deleteXDraft(draft.id, { silent: true }).catch((err) => {
      setDraftDeletion(null);
      throw err;
    });
    finish(`delete-draft-${draft.id}`, request, () => {
      if (currentAccountIdRef.current === accountId) {
        setDraftDeletion({ ...deletion, removing: true });
        setNotice('Draft deleted.');
      } else {
        setDraftDeletion(null);
      }
    });
  };

  const reviewDraft = (draft, state) => finish(`review-${draft.id}`, reviewXDraft(draft.id, { state }, { silent: true }), (result) => {
    if (currentAccountIdRef.current !== accountId) return;
    setDrafts((previous) => previous.map((candidate) => candidate.id === result.id ? result : candidate));
    setNotice(state === 'pending_review' ? 'Draft submitted to Review Hub.' : `Draft ${state}.`);
  });

  const openDraft = (draft) => finish(`open-draft-${draft.id}`, openXDraft(draft.id, { silent: true }), (result) => {
    if (currentAccountIdRef.current !== accountId) return;
    setDrafts((previous) => previous.map((candidate) => candidate.id === result.id ? result : candidate));
    const mediaCount = Array.isArray(result.attachments) ? result.attachments.length : (Array.isArray(draft.attachments) ? draft.attachments.length : 0);
    setNotice(mediaCount > 0
      ? `Opened the approved draft text in X compose. Manually attach the ${mediaCount} approved media ${mediaCount === 1 ? 'file' : 'files'} listed on this draft in X before posting. Nothing was posted.`
      : 'Opened the approved draft in X for a final manual check. Nothing was posted.');
  });

  const accountSwitcher = <div className="flex min-w-0 flex-wrap items-end gap-2">
    <div className="min-w-0">
      <label htmlFor="x-account-switcher" className="mb-1 block text-xs font-medium text-gray-400">X account in scope</label>
      <select id="x-account-switcher" aria-describedby="x-account-scope-help" className={`${fieldClass} min-w-40`} value={accountId || ''} onChange={(event) => {
        if (event.target.value) navigate(xAccountPath(event.target.value, activeTab));
      }}>
        {!selected && <option value="" disabled>Select an account</option>}
        {accounts.map((account) => (
          <option key={account.id} value={account.id}>{account.label} (@{account.username}){account.enabled ? '' : ' · Disabled'}</option>
        ))}
      </select>
    </div>
  </div>;

  const renderHealth = () => {
    const snapshot = selected?.profileSnapshot || {};
    const profile = snapshot.profile || {};
    const checks = snapshot.diagnostics || {};
    // A check is only `true`/`false` when its own page actually rendered — anything else (unread
    // page, or no snapshot at all) is Unknown and must not carry an observation-shaped detail.
    const unreadDetail = (page) => `The ${page} did not render, so this check could not be observed. Re-run the diagnostic.`;
    const checkDetail = (value, page, observed) => value == null ? unreadDetail(page) : observed;
    const checkRows = [
      { label: 'Public profile reachable', value: checks.profilePublic ?? null, detail: checkDetail(checks.profilePublic, 'profile page', 'The profile page returned the configured handle.') },
      { label: 'Exact account search', value: checks.appearsInPeopleSearch ?? null, detail: checkDetail(checks.appearsInPeopleSearch, 'account search', 'The handle appeared in X People search.') },
      { label: 'Recent posts in Latest search', value: checks.recentPostsInLatestSearch ?? null, detail: checkDetail(checks.recentPostsInLatestSearch, 'Latest search', `${formatCount(checks.latestSearchPostCount)} matching original post(s) were returned.`) },
      { label: 'Recommendation eligibility', value: null, detail: 'X does not expose a public yes/no recommendation-eligibility signal here.' },
    ];
    return <div className="space-y-4">
      <section className="rounded border border-port-border bg-port-card p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div><h2 className="font-semibold text-white">Reach diagnostics for @{selected.username}</h2><p className="mt-1 text-sm text-gray-400">Read-only checks of the public profile, X search, and visible post metrics.</p></div>
          <div className="flex flex-wrap gap-2"><button type="button" className={buttonClass} disabled={accountActionsDisabled} onClick={sync}><RefreshCw size={15} className="mr-1 inline" />Run diagnostic</button><button type="button" className={secondaryButton} disabled={accountActionsDisabled} onClick={() => openDestination('profile')}><ExternalLink size={15} className="mr-1 inline" />Open profile</button></div>
        </div>
        {!selected.profileSnapshot?.diagnostics && <div className="mt-4 rounded border border-port-warning/40 bg-port-warning/10 p-3 text-sm text-port-warning">No snapshot yet. Run a diagnostic to capture the evidence PortOS can verify.</div>}
        {unsavedAccountNotice}
        <div className="mt-4 grid gap-3 sm:grid-cols-4">
          {[['Followers', profile.followers], ['Following', profile.following], ['Lifetime posts', profile.postCount], ['Captured posts', resourcesAccountId === accountId && postRead.status === 'ready' ? visiblePosts.length : undefined]].map(([label, value]) => <div key={label} className="rounded border border-port-border p-3"><div className="text-xs uppercase tracking-wide text-gray-500">{label}</div><div className="mt-1 text-2xl font-semibold text-white">{formatCount(value)}</div></div>)}
        </div>
        <div className="mt-4 grid gap-2 md:grid-cols-2">
          {checkRows.map((check) => <div key={check.label} className="rounded border border-port-border p-3"><div className="flex flex-wrap items-center justify-between gap-2"><span className="text-sm text-gray-200">{check.label}</span><StatusBadge value={check.value}>{check.value === true ? 'Observed' : check.value === false ? 'Not observed' : 'Unknown'}</StatusBadge></div><p className="mt-2 text-xs text-gray-500">{check.detail}</p></div>)}
        </div>
        {selected.lastSyncAt && <p className="mt-3 text-xs text-gray-500">Last checked {formatDate(selected.lastSyncAt)}{selected.lastError ? ` · Last error: ${selected.lastError}` : ''}</p>}
      </section>
      <XGrowthPanel
        growth={visibleGrowth}
        status={resourcesAccountId === selected?.id ? growthRead.status : 'loading'}
        error={growthRead.error}
        onRetry={(refresh = false) => loadResource('growth', refresh === true)}
        onDraftFollowUp={handleDraftFollowUp}
      />
      <section className="rounded border border-port-border bg-port-card p-4"><h2 className="font-semibold text-white">What this can and cannot conclude</h2><div className="mt-2 space-y-2 text-sm text-gray-300"><p>These checks rule out several hard visibility failures: the profile is public, the handle is searchable, and recent posts are returned in Latest search when a snapshot succeeds.</p><p>They cannot prove that X is recommending the account in Home or Explore. PortOS intentionally reports that as unknown instead of calling ordinary low reach a shadowban.</p><p className="text-gray-400">Automatic posting, follow/unfollow behavior, and background AI activity are off. Approved drafts only open X’s compose screen for a final human check.</p></div><div className="mt-3 flex flex-wrap gap-2"><button type="button" className={secondaryButton} disabled={accountActionsDisabled} onClick={() => openDestination('people')}>Open account search</button><button type="button" className={secondaryButton} disabled={accountActionsDisabled} onClick={() => openDestination('latest')}>Open Latest search</button><button type="button" className={secondaryButton} disabled={accountActionsDisabled} onClick={() => openDestination('settings')}>Open settings in X</button></div></section>
    </div>;
  };

  const renderPosts = () => <section className="rounded border border-port-border bg-port-card p-4"><div className="flex flex-wrap items-start justify-between gap-3"><div><h2 className="font-semibold text-white">Captured post reach</h2><p className="mt-1 text-sm text-gray-400">Public metrics from the last browser diagnostic; counts are impressions, not unique people.</p></div><button type="button" className={secondaryButton} disabled={accountActionsDisabled} onClick={sync}><RefreshCw size={15} className="mr-1 inline" />Refresh</button></div>{resourcesAccountId === selected?.id && postRead.status === 'error' ? resourceError(postRead.error, () => loadResource('posts'), 'posts') : resourcesAccountId !== selected?.id || postRead.status === 'loading' ? <div className="mt-4 text-sm text-gray-400"><BrailleSpinner text="Loading posts…" /></div> : !visiblePosts.length ? <p className="mt-4 text-sm text-gray-500">No captured posts yet. Run a diagnostic from Reach &amp; health.</p> : <div className="mt-4 space-y-2">{visiblePosts.map((post) => {
    const linkedDraft = post.remoteId ? draftsByRemoteId.get(post.remoteId) : null;
    const isBreakout = Boolean(post.remoteId && breakoutIds.has(post.remoteId));
    return <article key={post.id} className={`rounded border p-3 ${isBreakout ? 'border-port-warning/40 bg-port-warning/5' : 'border-port-border'}`}><div className="flex flex-wrap items-center justify-between gap-2 text-xs text-gray-500"><span className="flex flex-wrap items-center gap-2"><span>{post.kind === 'reply' ? 'Reply' : 'Post'} · {formatDate(post.remoteCreatedAt)}</span>{isBreakout && <span className="inline-flex items-center gap-1 rounded border border-port-warning/50 bg-port-warning/15 px-1.5 py-0.5 font-semibold text-port-warning"><Flame size={11} /> Breakout</span>}</span><span>{post.sourceUrl ? <a className="text-port-accent hover:underline" href={post.sourceUrl} target="_blank" rel="noreferrer">Open on X</a> : null}</span></div><p className="mt-2 whitespace-pre-wrap text-sm text-gray-200">{post.body || '(no text captured)'}</p>{linkedDraft && <XDraftTagBadges pillar={linkedDraft.pillar} format={linkedDraft.format} hookType={linkedDraft.hookType} className="mt-2" />}<div className="mt-3 flex flex-wrap gap-3 text-xs text-gray-400"><span><strong className="text-white">{formatCount(post.impressions)}</strong> impressions</span><span><strong className="text-white">{formatCount(post.engagements)}</strong> engagements</span><span>{formatCount(post.likes)} likes</span><span>{formatCount(post.reposts)} reposts</span><span>{formatCount(post.replies)} replies</span></div></article>;
  })}</div>}</section>;

  const renderDrafts = () => (
    <div className="space-y-4">
      <section className="rounded border border-port-border bg-port-card p-4">
        <h2 className="font-semibold text-white">Draft a post for review</h2>
        <p className="mt-1 text-sm text-gray-400">Drafts stay local until you submit them to Review Hub. Before posting an approved draft, verify that X compose is signed in as @{selected.username}. PortOS never publishes automatically.</p>
        {followUpContext && (
          <aside aria-label="Breakout post follow-up reference" className="mt-3 rounded border border-port-warning/40 bg-port-warning/5 p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="inline-flex items-center gap-1 rounded border border-port-warning/50 bg-port-warning/15 px-2 py-0.5 font-semibold text-port-warning">
                  <Flame size={12} /> {followUpContext.multiplier}× median
                </span>
                <span className="text-port-text-muted">
                  <strong className="text-port-text">{formatCount(followUpContext.impressions)}</strong> impressions
                </span>
                {followUpContext.ageHours != null && <span className="text-port-text-muted">{followUpContext.ageHours}h ago</span>}
                <span className="text-port-text-muted">Post #{followUpContext.remoteId}</span>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {followUpContext.sourceUrl && (
                  <a className="inline-flex items-center gap-1 text-xs text-port-accent hover:underline" href={followUpContext.sourceUrl} target="_blank" rel="noreferrer">
                    <ExternalLink size={12} /> Open on X
                  </a>
                )}
                <button type="button" className="port-btn port-btn-secondary text-xs" onClick={() => setFollowUpContext(null)}>Dismiss</button>
              </div>
            </div>
            <p className="whitespace-pre-wrap wrap-anywhere text-sm text-port-text">{followUpContext.body || '(no text captured)'}</p>
            <XDraftTagBadges pillar={followUpContext.pillar} format={followUpContext.format} />
            {followUpContext.tagsPending && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-port-border bg-port-bg p-2.5 text-xs">
                <span className="text-port-text-muted">Unsaved draft work detected. Keep your current tags or apply this breakout post’s tags?</span>
                <div className="flex flex-wrap items-center gap-2">
                  <button type="button" className="port-btn port-btn-tint text-xs" onClick={applyFollowUpTags}>Apply breakout tags</button>
                  <button type="button" className="port-btn port-btn-secondary text-xs" onClick={() => setFollowUpContext((previous) => (previous ? { ...previous, tagsPending: false } : null))}>Keep current tags</button>
                </div>
              </div>
            )}
          </aside>
        )}
        <form className="mt-3 space-y-3" onSubmit={createDraft}>
          <label htmlFor="x-draft-body" className="sr-only">X draft text</label>
          <LimitedTextarea id="x-draft-body" className={fieldClass} rows="5" limit={DRAFT_LIMIT} placeholder="Write something you actually want to say…" value={draftBody} onChange={(event) => setDraftBody(event.target.value)} />
          <XDraftTagsFields value={draftTags} onChange={setDraftTags} suggestions={tagSuggestions} disabled={Boolean(busy)} />
          <XDraftMediaEditor attachments={draftAttachments} onChange={setDraftAttachments} disabled={Boolean(busy)} />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button type="submit" className={buttonClass} disabled={!draftBody.trim() || Boolean(busy) || isTextOverLimit(draftBody, DRAFT_LIMIT) || hasOverLimitAltText(draftAttachments)}>Save draft</button>
          </div>
        </form>
      </section>
      <section className="rounded border border-port-border bg-port-card p-4" tabIndex={-1} aria-labelledby="x-draft-queue-heading">
        <h2 id="x-draft-queue-heading" className="font-semibold text-white">Draft queue</h2>
        {resourcesAccountId === selected?.id && draftRead.status === 'error' ? resourceError(draftRead.error, () => loadResource('drafts'), 'drafts')
          : resourcesAccountId !== selected?.id || draftRead.status === 'loading' ? <div className="mt-3 text-sm text-gray-400"><BrailleSpinner text="Loading drafts…" /></div>
          : !queuedDrafts.length ? <p className="mt-3 text-sm text-gray-500">No drafts for @{selected.username}.</p>
          : <div className="mt-3">
            {queuedDrafts.map((draft) => (
              <CollapsibleListItem
                key={draft.id}
                removing={currentDeletion?.draft.id === draft.id && currentDeletion.removing}
                onExited={() => {
                  setDrafts((previous) => previous.filter((item) => item.id !== draft.id));
                  setDraftDeletion(null);
                }}
              >
                <DraftCard draft={draft} posts={visiblePosts} tagSuggestions={tagSuggestions} busy={Boolean(busy || currentDeletion)} onUpdate={updateDraft} onLink={linkDraft} onRemove={removeDraft} onReview={reviewDraft} onOpen={openDraft} />
              </CollapsibleListItem>
            ))}
          </div>}
      </section>
    </div>
  );

  const renderAccounts = () => (
    <div className="space-y-4">
      {selected && (
        <section aria-labelledby="x-current-account" className="rounded border border-port-border bg-port-card p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <h2 id="x-current-account" className="font-semibold text-white">Settings for @{selected.username}</h2>
              <p className="mt-1 text-sm text-gray-400">{selected.label} · {selected.enabled ? 'Enabled' : 'Disabled'}</p>
            </div>
            <button type="button" className={secondaryButton} disabled={Boolean(busy)} onClick={() => openEditAccount(selected)}>Edit</button>
          </div>
          <p className="mt-3 text-sm text-gray-400">Watch settings are saved separately for each account.</p>
          <button type="button" className={`${secondaryButton} mt-2`} onClick={() => navigate(xAccountPath(accountId, 'saved'))}>Open watch settings</button>
        </section>
      )}
      <section aria-labelledby="x-configured-accounts" className="rounded border border-port-border bg-port-card p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 id="x-configured-accounts" className="font-semibold text-white">X accounts</h2>
            <p className="mt-1 text-sm text-gray-400">No X credentials are stored. Use the managed browser to change the account signed into X.</p>
          </div>
          <button type="button" className={buttonClass} onClick={() => { setAccountForm(emptyAccount); openAccountForm('new'); }}><Plus size={15} className="mr-1 inline" />Add account</button>
        </div>
        {accountsReadError ? resourceError(accountsReadError, () => loadAccounts(), 'accounts')
          : !accounts.length ? <p className="mt-4 rounded border border-port-border p-4 text-sm text-gray-400">Add an X account to begin. Nothing contacts X at boot.</p>
          : <div className="mt-4 grid gap-3 md:grid-cols-2">
            {accounts.map((account) => (
              <article key={account.id} className="rounded border border-port-border p-4">
                <div className="flex items-start justify-between gap-2">
                  <div><h3 className="font-semibold text-white">{account.label}</h3><p className="text-sm text-gray-400">@{account.username}</p></div>
                  <StatusBadge value={account.enabled}>{account.enabled ? 'Enabled' : 'Disabled'}</StatusBadge>
                </div>
                <p className="mt-3 text-xs text-gray-500">{account.lastSyncAt ? `Last diagnostic ${formatDate(account.lastSyncAt)}` : 'No diagnostic yet'}</p>
                <div className="mt-3 flex flex-wrap gap-2">
                  {account.id === accountId ? <span className="self-center text-sm text-port-accent">Current account</span>
                    : <button type="button" className={secondaryButton} onClick={() => navigate(xAccountPath(account.id, 'accounts'))}>Switch to @{account.username}</button>}
                  {deleteAccountId === account.id ? <><button type="button" className="rounded border border-port-error px-3 py-2 text-sm text-port-error disabled:opacity-50" disabled={Boolean(busy)} onClick={() => removeAccount(account.id)}>Delete</button><button type="button" className={secondaryButton} onClick={() => setDeleteAccountId(null)}>Cancel</button></>
                    : <button type="button" className={secondaryButton} onClick={() => setDeleteAccountId(account.id)}>Remove</button>}
                </div>
              </article>
            ))}
          </div>}
      </section>
    </div>
  );

  const accountDrawer = <Drawer open={accountDrawerOpen} onClose={closeAccountForm} title={accountFormMode === 'edit' ? 'Edit X account' : 'Add X account'} subtitle="Read-only diagnostics with human-reviewed drafts" size="md"><form className="space-y-4" onSubmit={saveAccount}><label className="block text-sm text-gray-300" htmlFor="x-account-label">Local label<input id="x-account-label" className={`${fieldClass} mt-1`} required value={accountForm.label} onChange={(event) => updateAccountForm('label', event.target.value)} /></label><label className="block text-sm text-gray-300" htmlFor="x-account-username">X username<input id="x-account-username" className={`${fieldClass} mt-1`} required placeholder="example_user" value={accountForm.username} onChange={(event) => updateAccountForm('username', event.target.value)} /><span className="mt-1 block text-xs text-gray-500">Enter the handle without or with @. PortOS normalizes it.</span></label><label className="block text-sm text-gray-300" htmlFor="x-account-notes">Notes<textarea id="x-account-notes" className={`${fieldClass} mt-1`} rows="4" value={accountForm.notes} onChange={(event) => updateAccountForm('notes', event.target.value)} /></label><label className="flex items-center gap-2 text-sm text-gray-300" htmlFor="x-account-enabled"><input id="x-account-enabled" type="checkbox" checked={accountForm.enabled} onChange={(event) => updateAccountForm('enabled', event.target.checked)} /> Allow diagnostics and compose handoffs</label><div className="rounded border border-port-border bg-port-bg p-3 text-xs text-gray-400">The managed browser reads public X pages. PortOS does not store your X password or API token, does not run background posting, and only opens an approved draft for final manual submission.</div>{accountFormError && <p role="alert" className="text-sm text-port-error">{accountFormError}</p>}<div className="flex justify-end gap-2"><button type="button" className={secondaryButton} onClick={closeAccountForm}>Cancel</button><button type="submit" className={buttonClass} disabled={Boolean(busy) || !accountForm.label.trim() || !accountForm.username.trim()}>{accountFormMode === 'edit' ? 'Save account' : 'Add account'}</button></div></form></Drawer>;

  const notFound = Boolean(routeAccountId && !selected && !accountsReadError);
  if (loading) return <PageSkeleton header="bar" label="Loading X" tabs={TABS.length} cards={3} />;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader icon={AtSign} title="X" subtitle="Reach, drafts, and saved posts by account" actions={accounts.length ? accountSwitcher : null} />
      {accounts.length > 0 && (
        <p id="x-account-scope-help" className="px-4 pb-2 text-xs text-gray-400">
          Switching here only changes what you see in PortOS. It does not sign you into a different X account. To change the X login, use the <Link to="/browser" className="text-port-accent underline">managed browser</Link>.
        </p>
      )}
      <TabPills tabs={selected ? TABS : TABS.map(tab => ({ ...tab, disabled: tab.id !== 'accounts' }))} activeTab={activeTab}
        onChange={(tab) => { if (accountId) navigate(xAccountPath(accountId, tab)); }} ariaLabel="X sections" controlsIdPrefix="x-panel" />
      <TabPanel prefix="x-panel" tabId={activeTab} isolate={false} className="flex-1 overflow-auto p-4">
        <TabbedSectionOutlet
          label={TABS.find((t) => t.id === activeTab)?.label || activeTab}
          resetKey={`${accountId ?? ''}:${activeTab}`}
        >
          {() => (
            <>
          {error && <div role="status" className="mb-3 rounded border border-port-error p-3 text-sm text-port-error">{error} <OpenTabLink path={signInPath} /></div>}
          {notice && <div className="mb-3 rounded border border-port-border p-3 text-sm text-gray-200">{notice}</div>}
          {notFound && <div role="status" className="mb-3 rounded border border-port-error p-4 text-sm text-port-error">This X account was not found. <button type="button" className="underline" onClick={() => navigate(defaultAccount ? xAccountPath(defaultAccount.id, 'accounts') : '/x')}>Return to accounts.</button></div>}
          {activeTab === 'health' && selected && renderHealth()}
          {activeTab === 'posts' && selected && renderPosts()}
          {activeTab === 'drafts' && selected && renderDrafts()}
          {activeTab === 'saved' && selected && <XSavedPanel key={selected.id} account={selected} />}
          {activeTab === 'accounts' && renderAccounts()}
          {accountDrawer}
            </>
          )}
        </TabbedSectionOutlet>
      </TabPanel>
    </div>
  );
}
