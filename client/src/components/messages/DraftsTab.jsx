import { subscribeSocketEvent, subscribeSocketReconcile } from '../../hooks/useSocketEvent';
import { useState, useEffect, useCallback, useRef } from 'react';
import { isBridgeAccountType } from '../../../../server/lib/messageTransport.js';
import { normalizeEmail } from '../../../../server/lib/messageRecipientEmail.js';
import { unfoldEmailHeader } from '../../../../server/lib/messageReplySubject.js';
import { CalendarClock, FileText, Trash2, Send, Check, RefreshCw, Copy, Pencil, Undo2, ChevronDown, ChevronRight } from '../icons';
import toast from '../ui/Toast';
import {
  reconcileMessageDraft,
  getMessageDetail,
  getMessageDrafts,
  approveMessageDraft,
  sendMessageDraft,
  scheduleMessageDraft,
  cancelMessageDraftSchedule,
  deleteMessageDraft,
  updateMessageDraft,
} from '../../services/apiMessages.js';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm';
import useUnsavedChangesGuard from '../../hooks/useUnsavedChangesGuard';
import { useConfirmDelete } from '../../hooks/useConfirmDelete';
import { formatDateTime } from '../../lib/formatters';
import useCopied from '../../hooks/useCopied';
import InlineStatus from '../ui/InlineStatus';
import BrailleSpinner from '../BrailleSpinner';
import ListLoadError from '../ui/ListLoadError';
import { isGmailMessage } from '../../lib/aiPrivate';
import { ScheduledSend, SendTimePicker } from './SendLater';

// Server invalidations only; the list is re-read rather than patched from the payload.
const DRAFT_EVENTS = ['messages:draft:created', 'messages:draft:sent', 'messages:changed'];

// updateDraft refuses sending, delivery_unknown, and sent. These four are the
// statuses a person can still change before or after a failed send.
const EDITABLE_DRAFT_STATUSES = ['draft', 'pending_review', 'approved', 'failed'];
// A definite send failure requires explicit reapproval before another attempt.
const APPROVABLE_DRAFT_STATUSES = ['draft', 'pending_review', 'failed'];

// Mirrors deleteDraft's refusals: a send that may still be in progress, and a sent
// opt-out request that Privacy Center would otherwise draft and send again.
const isRetainedOptOut = draft => draft.status === 'sent' && draft.generatedBy === 'privacy-optout';
const canDeleteDraft = draft => !['sending', 'delivery_unknown'].includes(draft.status) && !isRetainedOptOut(draft);

const draftFieldClass = 'w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-sm text-port-text placeholder:text-port-text-muted focus:outline-hidden focus:border-port-accent';

function parseRecipientList(value) {
  return value.split(',').map(part => part.trim()).filter(Boolean);
}

function formatRecipientList(recipients) {
  return Array.isArray(recipients) ? recipients.join(', ') : recipients ?? '';
}

const EMPTY_EDIT_FORM = { to: '', cc: '', subject: '', body: '' };

function draftToEditForm(draft) {
  return {
    to: formatRecipientList(draft.to),
    cc: formatRecipientList(draft.cc),
    subject: draft.subject || '',
    body: draft.body || '',
  };
}

// Fingerprint of the scheduled draft revision the operator reviewed before arming "Send now".
// Any change to approval, content, recipients/destination, schedule time, or revision invalidates it.
function sendNowSnapshot(draft) {
  if (!draft || draft.status !== 'approved' || draft.needsDestinationApproval || !draft.sendAt) {
    return null;
  }
  const dest = draft.destination;
  return JSON.stringify({
    id: draft.id,
    accountId: draft.accountId ?? null,
    sendVia: draft.sendVia ?? null,
    status: draft.status,
    needsDestinationApproval: Boolean(draft.needsDestinationApproval),
    approvedChatId: draft.approvedChatId ?? null,
    sendAt: draft.sendAt,
    updatedAt: draft.updatedAt ?? null,
    privacyErased: Boolean(draft.privacyErased),
    to: Array.isArray(draft.to) ? draft.to : (draft.to ?? null),
    cc: Array.isArray(draft.cc) ? draft.cc : (draft.cc ?? null),
    subject: draft.subject ?? '',
    body: draft.body ?? '',
    replyToMessageId: draft.replyToMessageId ?? null,
    threadId: draft.threadId ?? null,
    destination: dest ? {
      chatId: dest.chatId ?? null,
      chatName: dest.chatName ?? null,
      transport: dest.transport ?? null,
      accountLabel: dest.accountLabel ?? null,
      chatType: dest.chatType ?? null,
      unresolved: Boolean(dest.unresolved),
    } : null,
  });
}

function DeliveryReconciliation({ draft, onReconciled }) {
  const startedAt = draft.sendAttempts?.find(attempt => attempt.id === draft.sendAttemptId)?.startedAt;
  const [checkedMailbox, setCheckedMailbox] = useState(false);
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [error, setError] = useState(null);

  const reconcile = async (outcome) => {
    if (!checkedMailbox || pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const result = await reconcileMessageDraft(draft.id, {
      attemptId: draft.sendAttemptId, outcome
    }, { silent: true }).catch(err => {
      setError(err.message || 'Could not record delivery. Refresh the draft and try again.');
      return null;
    }).finally(() => {
      pendingRef.current = false;
      setPending(false);
    });
    if (result) onReconciled(result);
  };

  return (
    <div className="rounded border border-port-warning/40 p-3 space-y-3 text-sm">
      <p className="text-port-warning">
        Delivery is unknown because this send was interrupted or the provider never
        confirmed it. It may already have reached the recipient. Check your sent mailbox
        or conversation before recording the outcome. PortOS will not resend it automatically.
      </p>
      {draft.privacyErased && startedAt && <p>Send attempt started {formatDateTime(startedAt)}.</p>}
      <label className="flex items-start gap-2" htmlFor={`checked-mailbox-${draft.id}`}>
        <input id={`checked-mailbox-${draft.id}`} type="checkbox"
          checked={checkedMailbox} disabled={pending}
          onChange={event => setCheckedMailbox(event.target.checked)} />
        I checked the mailbox or conversation and can confirm the delivery outcome.
      </label>
      <div className="flex flex-wrap gap-2">
        <button disabled={!checkedMailbox || pending} aria-busy={pending}
          onClick={() => reconcile('sent')}
          className="min-h-[44px] px-3 rounded bg-port-success/20 text-port-success disabled:opacity-50">
          Confirm sent
        </button>
        <button disabled={!checkedMailbox || pending} aria-busy={pending}
          onClick={() => reconcile('not_sent')}
          className="min-h-[44px] px-3 rounded bg-port-warning/20 text-port-warning disabled:opacity-50">
          Confirm not sent
        </button>
      </div>
      <p className="text-port-text-muted">{draft.privacyErased
        ? 'This draft was erased. Either choice records the outcome and keeps the draft closed.'
        : 'Confirmed sent is final. Confirmed not sent restores a draft that needs fresh approval before sending.'}</p>
      {error && <p role="alert" className="text-port-error">{error}</p>}
    </div>
  );
}

export default function DraftsTab({ accounts }) {
  const [drafts, setDrafts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(null);
  const sendingRef = useRef(new Set());
  const [sendingIds, setSendingIds] = useState(new Set());
  const approvingRef = useRef(new Set());
  const [approvingIds, setApprovingIds] = useState(new Set());
  const draftsRequestRef = useRef(0);
  const [copiedId, copy] = useCopied();
  const [pickingTimeId, setPickingTimeId] = useState(null);
  const [confirmingSendNow, setConfirmingSendNow] = useState(null);
  const [editingId, setEditingId] = useState(null);
  const [editForm, setEditForm] = useState(EMPTY_EDIT_FORM);
  // Snapshot taken when Edit opens: a background refresh of the draft must not
  // make an untouched form read dirty or hide a real edit.
  const [editBaseline, setEditBaseline] = useState(EMPTY_EDIT_FORM);
  // A discard confirm parked by Edit-on-another-draft or Cancel: { nextDraft: draft | null }.
  const [pendingDiscard, setPendingDiscard] = useState(null);
  const savingEditRef = useRef(false);
  const [editAction, setEditAction] = useState(null);
  const savingEdit = editAction !== null;
  const [expandedIds, setExpandedIds] = useState(() => new Set());
  const [showSent, setShowSent] = useState(false);
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();

  const fetchDrafts = useCallback(async () => {
    const request = ++draftsRequestRef.current;
    setLoading(true);
    // A failed read keeps whatever drafts are already shown and surfaces an error row;
    // it must not read as "No drafts".
    const data = await getMessageDrafts({}, { silent: true }).catch((err) => {
      if (request === draftsRequestRef.current) {
        setLoadError(err instanceof Error ? err : new Error('Request failed'));
      }
      return null;
    });
    if (request !== draftsRequestRef.current) return;
    if (data) {
      setDrafts(data);
      setConfirmingSendNow(prev => {
        if (!prev) return null;
        const current = data.find(d => d.id === prev.id);
        const snapshot = sendNowSnapshot(current);
        return snapshot && snapshot === prev.snapshot ? prev : null;
      });
      setLoadError(null);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    fetchDrafts();
    return () => { draftsRequestRef.current += 1; };
  }, [fetchDrafts]);

  useEffect(() => {
    const refresh = () => { fetchDrafts(); };
    const unsubscribe = DRAFT_EVENTS.map(event => subscribeSocketEvent(event, refresh));
    unsubscribe.push(subscribeSocketReconcile(refresh));
    return () => {
      unsubscribe.forEach(stop => stop());
    };
  }, [fetchDrafts]);

  // One lock per draft, so approve, withdraw and a send time cannot overlap. Resolves whether the change was saved.
  const changeApproval = async (id, change, message, { reloadOnFailure = true } = {}) => {
    if (approvingRef.current.has(id)) return false;
    approvingRef.current.add(id);
    setApprovingIds(new Set(approvingRef.current));
    const result = await change().catch(() => null).finally(() => {
      approvingRef.current.delete(id);
      setApprovingIds(new Set(approvingRef.current));
    });
    if (!result) {
      if (reloadOnFailure) void fetchDrafts();
      return false;
    }
    setDrafts(prev => prev.map(d => d.id === id ? result : d));
    setConfirmingSendNow(prev => {
      if (!prev || prev.id !== id) return prev;
      const snapshot = sendNowSnapshot(result);
      return snapshot && snapshot === prev.snapshot ? prev : null;
    });
    toast.success(message);
    return true;
  };

  const clearConfirmingSendNow = (id) => {
    setConfirmingSendNow(prev => (prev?.id === id ? null : prev));
  };

  const isConfirmingSendNow = (draft) => {
    if (!confirmingSendNow || confirmingSendNow.id !== draft.id) return false;
    const snapshot = sendNowSnapshot(draft);
    return snapshot !== null && snapshot === confirmingSendNow.snapshot;
  };

  const handleApprove = ({ id, destination }) => changeApproval(
    id, () => destination ? approveMessageDraft(id, { chatId: destination.chatId }) : approveMessageDraft(id),
    'Draft approved', { reloadOnFailure: Boolean(destination) }
  );

  const handleWithdraw = (id) => {
    clearConfirmingSendNow(id);
    return changeApproval(id, () => updateMessageDraft(id, { status: 'draft' }), 'Approval withdrawn');
  };

  const handleSchedule = async (id, date) => {
    const saved = await changeApproval(id, () => scheduleMessageDraft(id, date.toISOString()), 'Send time saved');
    if (saved) setPickingTimeId(null);
  };

  const handleCancelSchedule = (id) => {
    clearConfirmingSendNow(id);
    return changeApproval(id, () => cancelMessageDraftSchedule(id), 'Scheduled send cancelled');
  };

  const openEdit = (draft) => {
    const form = draftToEditForm(draft);
    setPendingDiscard(null);
    clearConfirmingSendNow(draft.id);
    setEditingId(draft.id);
    setEditForm(form);
    setEditBaseline(form);
  };

  const closeEdit = () => {
    setPendingDiscard(null);
    setEditingId(null);
  };

  const startEdit = (draft) => {
    if (savingEditRef.current) return;
    if (isEditDirty && draft.id !== editingId) {
      setPendingDiscard({ nextDraft: draft });
      return;
    }
    openEdit(draft);
  };

  const cancelEdit = () => {
    if (isEditDirty) setPendingDiscard({ nextDraft: null });
    else closeEdit();
  };

  const confirmDiscard = () => {
    const next = pendingDiscard?.nextDraft;
    if (next) openEdit(next);
    else closeEdit();
  };

  const isBridgeDraft = draft => Boolean(draft?.destination || draft?.sendVia === 'bridge' ||
    isBridgeAccountType(accounts.find(account => account.id === draft?.accountId)?.type));
  const destinationUnavailable = draft => isBridgeDraft(draft) && !draft.destination?.chatId;
  const editingDraft = drafts.find(draft => draft.id === editingId);
  const isEditDirty = Boolean(editingDraft) &&
    Object.keys(editBaseline).some(key => editForm[key] !== editBaseline[key]);
  const guard = useUnsavedChangesGuard(isEditDirty && !savingEdit);
  const editingAccount = accounts.find(account => account.id === editingDraft?.accountId);
  const isTeamsDraft = editingAccount?.type === 'teams';
  const editingBridgeDraft = isBridgeDraft(editingDraft);
  const isEmailReply = !isTeamsDraft && Boolean(editingDraft?.replyToMessageId);
  // Outlook replies use the recipients already set by the provider.
  const canEditCc = editingAccount?.canSend !== false && (
    (editingAccount?.type === 'gmail' && editingDraft?.sendVia === 'api') ||
    (editingAccount?.type === 'outlook' && editingDraft?.sendVia === 'playwright' && !editingDraft.replyToMessageId)
  );

  const runEditAction = async (action, update) => {
    if (!editingDraft || savingEditRef.current) return;
    savingEditRef.current = true;
    setEditAction(action);
    try {
      const result = await update(editingDraft).catch(() => null);
      if (!result) return;
      // The response is the draft after the server drops approval when content changed.
      setDrafts(prev => prev.map(d => d.id === result.id ? result : d));
      clearConfirmingSendNow(result.id);
      if (action === 'save') setEditingId(null);
      toast.success(action === 'restore' ? 'Original subject restored' : 'Draft updated');
    } finally {
      savingEditRef.current = false;
      setEditAction(null);
    }
  };

  const handleSaveEdit = (event) => {
    event.preventDefault();
    return runEditAction('save', draft => updateMessageDraft(draft.id, {
      ...(!editingBridgeDraft && { to: parseRecipientList(editForm.to) }),
      ...(canEditCc && { cc: parseRecipientList(editForm.cc) }),
      ...(!editingBridgeDraft && !isEmailReply && !isTeamsDraft && { subject: editForm.subject }),
      body: editForm.body,
    }));
  };

  const handleRestoreSubject = () => runEditAction('restore', async draft => {
    const { accountId, replyToMessageId, status } = draft;
    const original = await getMessageDetail(accountId, replyToMessageId, { silent: true }).catch((error) => {
      if (!error.toasted) toast.error(`Could not restore the original subject: ${error.message}`);
      return null;
    });
    if (!original) return null;
    if (original.id !== replyToMessageId || original.accountId !== accountId || typeof original.subject !== 'string') {
      toast.error('The original subject is unavailable. Sync this account and try again.');
      return null;
    }
    const subject = editingAccount?.type === 'gmail' ? unfoldEmailHeader(original.subject) : original.subject;
    return updateMessageDraft(draft.id, { subject, ...(status === 'failed' && { status: 'draft' }) });
  });

  const toggleExpanded = (id) => {
    setExpandedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSend = async (id) => {
    if (sendingRef.current.has(id)) return;
    // A delete or send-now confirm armed before the send must not come back once it settles.
    if (isConfirming(id)) cancelDelete();
    clearConfirmingSendNow(id);
    sendingRef.current.add(id);
    setSendingIds(new Set(sendingRef.current));
    const result = await sendMessageDraft(id).catch(() => null).finally(() => {
      sendingRef.current.delete(id);
      setSendingIds(new Set(sendingRef.current));
    });
    if (!result || result.success === false) {
      // The server has already moved the draft out of "approved" — to failed, or to
      // delivery unknown when the provider never confirmed — so show that state now.
      if (!result) fetchDrafts();
      return;
    }
    setDrafts(prev => prev.map(d => d.id === id ? { ...d, status: 'sent' } : d));
    toast.success('Message sent');
  };

  const handleDelete = async (id) => {
    const ok = await deleteMessageDraft(id).then(() => true).catch(() => false);
    if (!ok) return;
    setDrafts(prev => prev.filter(d => d.id !== id));
    clearConfirmingSendNow(id);
    toast.success('Draft deleted');
  };

  const getAccountName = (accountId) => {
    const account = accounts.find(a => a.id === accountId);
    // Tribe-outreach drafts (#2158) for iMessage/Signal have no message account.
    if (!account) return accountId ? 'Unknown' : 'Tribe outreach';
    return account.name;
  };

  const isCopyOnly = draft => !draft.privacyErased && (draft.sendVia === 'review' ||
    accounts.find(account => account.id === draft.accountId)?.canSend === false);

  const needsTeamsRecipient = draft =>
    accounts.find(account => account.id === draft.accountId)?.type === 'teams' &&
    (!draft.to?.length || !draft.to.every(normalizeEmail));

  const statusColors = {
    draft: 'bg-port-border text-port-text-muted',
    erased: 'bg-port-border text-port-text-muted',
    pending_review: 'bg-port-warning/20 text-port-warning',
    approved: 'bg-port-success/20 text-port-success',
    sending: 'bg-port-accent/20 text-port-accent',
    delivery_unknown: 'bg-port-warning/20 text-port-warning',
    sent: 'bg-port-success/20 text-port-success',
    failed: 'bg-port-error/20 text-port-error'
  };

  // An open editor stays visible even if its draft is sent elsewhere.
  const isFiledSent = draft => draft.status === 'sent' && draft.id !== editingId;
  const activeDrafts = drafts.filter(draft => !isFiledSent(draft));
  const sentDrafts = drafts.filter(isFiledSent);

  const renderDraft = (draft) => {
    const aiPrivate = isGmailMessage(draft, accounts.find(account => account.id === draft.accountId)) || undefined;
    const canApprove = (APPROVABLE_DRAFT_STATUSES.includes(draft.status) || draft.needsDestinationApproval) && !isCopyOnly(draft) && editingId !== draft.id;
    const offersSend = draft.status === 'approved' && !draft.needsDestinationApproval && !isCopyOnly(draft) && editingId !== draft.id;
    const sendBlocked = sendingIds.has(draft.id) || approvingIds.has(draft.id) || needsTeamsRecipient(draft) || destinationUnavailable(draft);
    const isScheduled = draft.status === 'approved' && Boolean(draft.sendAt);
    const showsDisabledSchedule = canApprove && !isScheduled;
    const scheduleHintId = `draft-schedule-hint-${draft.id}`;
    return (
    <div
      key={draft.id}
      className="p-4 bg-port-card rounded-lg border border-port-border space-y-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <span className={`px-2 py-0.5 rounded text-xs ${statusColors[draft.status] || ''}`}>
            {draft.status === 'delivery_unknown' ? 'Delivery unknown' : draft.needsDestinationApproval ? 'Needs approval' : draft.status}
          </span>
          <span className="text-xs text-port-text-muted">{getAccountName(draft.accountId)}</span>
          {draft.generatedBy === 'ai' && (
            <span className="text-xs text-port-accent-2">AI generated</span>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {EDITABLE_DRAFT_STATUSES.includes(draft.status) && editingId !== draft.id && (
            <button
              type="button"
              onClick={() => startEdit(draft)}
              disabled={savingEdit}
              className="port-btn port-btn-secondary min-h-[44px]"
              title="Edit"
            >
              <Pencil size={16} aria-hidden="true" />
              <span>Edit</span>
            </button>
          )}
          {canApprove && (
            <button
              type="button"
              onClick={() => handleApprove(draft)}
              data-voice-guard="exclude"
              disabled={approvingIds.has(draft.id) || needsTeamsRecipient(draft) || destinationUnavailable(draft)}
              aria-busy={approvingIds.has(draft.id)}
              className="port-btn port-btn-tint min-h-[44px]"
              title="Approve"
            >
              <Check size={16} aria-hidden="true" />
              <span>Approve</span>
            </button>
          )}
          {draft.status === 'approved' && editingId !== draft.id && (
            <button
              type="button"
              onClick={() => handleWithdraw(draft.id)}
              disabled={approvingIds.has(draft.id) || sendingIds.has(draft.id)}
              aria-busy={approvingIds.has(draft.id)}
              className="port-btn port-btn-secondary min-h-[44px]"
              title="Withdraw approval" aria-label="Withdraw approval"
            >
              <Undo2 size={16} aria-hidden="true" />
              <span>Withdraw</span>
            </button>
          )}
          {/* Review-only drafts (e.g. Tribe outreach for iMessage/Signal,
              which have no programmatic send channel) never offer Send —
              messageSender can't deliver them, so the button would only
              fail. Send them yourself from the Messages/Signal app. */}
          {/* Send goes out from the user's account and cannot be recalled, so
              the click is the user's own: the control stays out of the voice
              index (ETHOS §4). Approving a draft by voice still works. */}
          {offersSend && !isScheduled && (
            <button
              type="button"
              onClick={() => handleSend(draft.id)}
              className="port-btn port-btn-primary min-h-[44px]"
              title="Send"
              disabled={sendBlocked}
              aria-busy={sendingIds.has(draft.id)}
              data-voice-guard="exclude"
            >
              {sendingIds.has(draft.id) ? <RefreshCw size={16} aria-hidden="true" className="animate-spin" /> : <Send size={16} aria-hidden="true" />}
              <span>Send</span>
            </button>
          )}
          {offersSend && !isScheduled && (
            <button
              type="button"
              onClick={() => setPickingTimeId(open => open === draft.id ? null : draft.id)}
              className="port-btn port-btn-secondary min-h-[44px]"
              title="Send later"
              aria-expanded={pickingTimeId === draft.id}
              disabled={sendBlocked}
              data-voice-guard="exclude"
            >
              <CalendarClock size={16} aria-hidden="true" />
              <span>Send later</span>
            </button>
          )}
          {showsDisabledSchedule && (
            <button
              type="button"
              disabled
              aria-describedby={scheduleHintId}
              className="port-btn port-btn-secondary min-h-[44px]"
              title="Approve draft first to schedule sending"
              data-voice-guard="exclude"
            >
              <CalendarClock size={16} aria-hidden="true" />
              <span>Send later</span>
            </button>
          )}
          {isCopyOnly(draft) && (
            <>
              <span className="text-xs text-port-text-muted" title="No programmatic send — copy and send from your messaging app">
                {draft.sendVia === 'review' ? 'Review only' : "Sending from this account isn't supported yet — copy the draft"}
              </span>
              <button
                type="button"
                onClick={() => copy(draft.body || '', draft.id)}
                className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-port-text-muted hover:text-port-accent transition-colors"
                title="Copy message"
                aria-label="Copy message"
              >
                {copiedId === draft.id ? <Check size={16} /> : <Copy size={16} />}
              </button>
              <InlineStatus icon={null} className="sr-only">{copiedId === draft.id ? 'Copied to clipboard' : ''}</InlineStatus>
            </>
          )}
          {isRetainedOptOut(draft) && (
            <span className="text-xs text-port-text-muted">Kept for Privacy Center tracking</span>
          )}
          {canDeleteDraft(draft) && (
            <button
              type="button"
              onClick={() => {
                clearConfirmingSendNow(draft.id);
                requestDelete(draft.id);
              }}
              disabled={sendingIds.has(draft.id)}
              className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-port-text-muted hover:text-port-error transition-colors disabled:opacity-50"
              title="Delete" aria-label="Delete"
            >
              <Trash2 size={16} />
            </button>
          )}
        </div>
      </div>
      {showsDisabledSchedule && (
        <p id={scheduleHintId} className="text-xs text-port-text-muted">
          Approve this draft first to unlock Send and Send later.
        </p>
      )}
      {isScheduled && (
        <ScheduledSend
          sendAt={draft.sendAt}
          editing={editingId === draft.id}
          canSend={offersSend}
          sendBlocked={sendBlocked}
          cancelBlocked={sendingIds.has(draft.id) || approvingIds.has(draft.id)}
          confirmingSendNow={isConfirmingSendNow(draft)}
          onChange={() => {
            clearConfirmingSendNow(draft.id);
            setPickingTimeId(draft.id);
          }}
          onCancel={() => handleCancelSchedule(draft.id)}
          onSendNow={() => {
            if (isConfirming(draft.id)) cancelDelete();
            setPickingTimeId(prev => prev === draft.id ? null : prev);
            const snapshot = sendNowSnapshot(draft);
            setConfirmingSendNow(snapshot ? { id: draft.id, snapshot } : null);
          }}
        />
      )}
      {isScheduled && offersSend && isConfirmingSendNow(draft) && (
        <InlineConfirmRow
          tone="warning"
          question="Send this scheduled draft now? Once sent, the message cannot be recalled."
          confirmText="Send now"
          confirmTitle="Send scheduled draft now"
          confirmDisabled={sendBlocked}
          cancelText="Keep scheduled"
          cancelDisabled={sendingIds.has(draft.id)}
          onConfirm={() => {
            const matches = isConfirmingSendNow(draft);
            setConfirmingSendNow(null);
            if (!matches) return;
            void handleSend(draft.id);
          }}
          onCancel={() => setConfirmingSendNow(null)}
          dismissOnEscape
          data-voice-guard="exclude"
          aria-label="Confirm sending scheduled draft now"
        />
      )}
      {offersSend && pickingTimeId === draft.id && (
        <SendTimePicker
          key={draft.sendAt ?? 'new'}
          draftId={draft.id}
          sendAt={draft.sendAt}
          disabled={sendBlocked}
          onChoose={date => handleSchedule(draft.id, date)}
          onClose={() => setPickingTimeId(null)}
        />
      )}
      {EDITABLE_DRAFT_STATUSES.includes(draft.status) && !isCopyOnly(draft) && needsTeamsRecipient(draft) && (
        <p className="text-sm text-port-warning">
          {editingId === draft.id
            ? 'Enter a valid Teams recipient email in the To field. Use an email address for each recipient.'
            : 'Choose Edit and enter a valid Teams recipient email in the To field before approval or sending.'}
        </p>
      )}
      {isBridgeDraft(draft) && (destinationUnavailable(draft) ? (
        <p className="text-sm text-port-warning">Destination chat unavailable. Sync this account and refresh drafts.</p>
      ) : (
        <div className="text-sm break-words">
          To: <bdi>{draft.destination.chatName}</bdi> · {draft.destination.transport} · <bdi>{draft.destination.accountLabel}</bdi>
          {draft.destination.chatName !== draft.destination.chatId && (
            <p className="text-xs text-port-text-muted">Chat ID <bdi>{draft.destination.chatId}</bdi></p>
          )}
        </div>
      ))}
      {!isBridgeDraft(draft) && (draft.privacyErased || editingId !== draft.id) && (
        <>
          <div data-ai-private={aiPrivate} className="text-sm text-port-text">{draft.subject || '(no subject)'}</div>
          {draft.to?.length > 0 && (
            <div data-ai-private={aiPrivate} className="text-xs text-port-text-muted break-words">To: {formatRecipientList(draft.to)}</div>
          )}
        </>
      )}
      {!isBridgeDraft(draft) && draft.cc?.length > 0 && (editingId !== draft.id || !canEditCc) && (
        <div data-ai-private={aiPrivate} className="text-xs text-port-text-muted break-words">Cc: {formatRecipientList(draft.cc)}</div>
      )}
      {!draft.privacyErased && editingId === draft.id ? (
        <form onSubmit={handleSaveEdit} className="space-y-2">
          {!isBridgeDraft(draft) && (
            <div>
              <label htmlFor={`draft-to-${draft.id}`} className="block text-xs text-port-text-muted mb-1">To</label>
              <input
                id={`draft-to-${draft.id}`}
                data-ai-private={aiPrivate}
                value={editForm.to}
                onChange={event => setEditForm(prev => ({ ...prev, to: event.target.value }))}
                placeholder="one@example.com, two@example.com"
                disabled={savingEdit}
                className={draftFieldClass}
              />
            </div>
          )}
          {canEditCc && (
            <div>
              <label htmlFor={`draft-cc-${draft.id}`} className="block text-xs text-port-text-muted mb-1">Cc</label>
              <input
                id={`draft-cc-${draft.id}`}
                data-ai-private={aiPrivate}
                value={editForm.cc}
                onChange={event => setEditForm(prev => ({ ...prev, cc: event.target.value }))}
                placeholder="one@example.com, two@example.com"
                disabled={savingEdit}
                className={draftFieldClass}
              />
            </div>
          )}
          {!isBridgeDraft(draft) && !isTeamsDraft && (
            <div>
              <label htmlFor={`draft-subject-${draft.id}`} className="block text-xs text-port-text-muted mb-1">Subject</label>
              <input
                id={`draft-subject-${draft.id}`}
                data-ai-private={aiPrivate}
                value={isEmailReply ? draft.subject || '' : editForm.subject}
                onChange={isEmailReply ? undefined : event => setEditForm(prev => ({ ...prev, subject: event.target.value }))}
                readOnly={isEmailReply}
                aria-describedby={isEmailReply ? `draft-subject-note-${draft.id}` : undefined}
                disabled={savingEdit}
                className={draftFieldClass}
              />
              {isEmailReply && (
                <div className="flex flex-wrap items-center gap-2 mt-1">
                  <p id={`draft-subject-note-${draft.id}`} className="text-xs text-port-text-muted">
                    The mail provider keeps the conversation subject.
                  </p>
                  {draft.accountId && (
                    <button
                      type="button"
                      onClick={handleRestoreSubject}
                      disabled={savingEdit}
                      aria-busy={editAction === 'restore'}
                      className="min-h-[44px] px-3 rounded border border-port-border text-sm text-port-accent hover:bg-port-border disabled:opacity-50"
                    >
                      Restore original subject
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
          <div>
            <label htmlFor={`draft-body-${draft.id}`} className="block text-xs text-port-text-muted mb-1">Body</label>
            <textarea
              id={`draft-body-${draft.id}`}
              data-ai-private={aiPrivate}
              value={editForm.body}
              onChange={event => setEditForm(prev => ({ ...prev, body: event.target.value }))}
              rows={6}
              disabled={savingEdit}
              className={`${draftFieldClass} resize-y`}
            />
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="submit"
              disabled={savingEdit}
              aria-busy={editAction === 'save'}
              className="port-btn port-btn-primary min-h-[44px]"
            >
              Save draft
            </button>
            <button
              type="button"
              onClick={cancelEdit}
              disabled={savingEdit}
              className="min-h-[44px] px-3 rounded bg-port-border text-port-text text-sm disabled:opacity-50"
            >
              Cancel
            </button>
          </div>
          {pendingDiscard && (
            <InlineConfirmRow
              tone="warning"
              question="Discard your unsaved draft edits?"
              confirmText="Discard"
              cancelText="Keep editing"
              onConfirm={confirmDiscard}
              onCancel={() => setPendingDiscard(null)}
              aria-label="Discard unsaved draft edits"
            />
          )}
        </form>
      ) : (
        <>
          {/* Review-only drafts are sent by hand, so show the full body (not
              clamped) — it's the text the user copies into their messaging app. */}
          <div
            id={`draft-body-text-${draft.id}`}
            data-ai-private={aiPrivate}
            className={`text-sm text-port-text-muted whitespace-pre-wrap ${isCopyOnly(draft) || expandedIds.has(draft.id) ? '' : 'line-clamp-3'}`}
          >
            {draft.body}
          </div>
          {!isCopyOnly(draft) && draft.body && (
            <button
              type="button"
              aria-expanded={expandedIds.has(draft.id)}
              aria-controls={`draft-body-text-${draft.id}`}
              onClick={() => toggleExpanded(draft.id)}
              className="min-h-[44px] px-1 text-sm text-port-accent hover:text-port-text"
            >
              {expandedIds.has(draft.id) ? 'Show less' : 'Show full message'}
            </button>
          )}
        </>
      )}
      {draft.status === 'delivery_unknown' && (
        <DeliveryReconciliation key={draft.sendAttemptId} draft={draft}
          onReconciled={updated => setDrafts(prev => prev.map(d =>
            d.id === updated.id && d.sendAttemptId === updated.sendAttemptId ? updated : d
          ))} />
      )}
      {isConfirming(draft.id) && canDeleteDraft(draft) && !sendingIds.has(draft.id) && (
        <InlineConfirmRow
          question={draft.status === 'sent'
            ? 'Delete this record? The message stays sent. This cannot be undone.'
            : 'Delete this draft? This cannot be undone.'}
          confirmText="Delete"
          confirmTitle="Delete draft"
          cancelTitle="Cancel"
          onConfirm={() => confirmDelete(() => handleDelete(draft.id))}
          onCancel={cancelDelete}
        />
      )}
    </div>
    );
  };

  return (
    <div className="space-y-4">
      <UnsavedChangesConfirm
        guard={guard}
        when={!savingEdit}
        question="Discard your unsaved draft edits?"
        label="Discard unsaved draft edits"
        onDiscard={() => { closeEdit(); guard.proceed(); }}
      />
      <div className="flex items-center justify-between">
        <h2 className="text-lg font-semibold text-port-text">Drafts</h2>
        <button
          onClick={fetchDrafts}
          aria-label="Refresh drafts"
          className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-2 text-port-text-muted hover:text-port-text transition-colors"
        >
          <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
        </button>
      </div>

      {loading && drafts.length === 0 && (
        <div className="text-center py-12 text-port-text-muted">
          <BrailleSpinner text="Loading drafts…" />
        </div>
      )}

      {loadError && (
        <ListLoadError what="drafts" error={loadError} onRetry={fetchDrafts} retrying={loading} />
      )}

      {drafts.length === 0 && !loading && !loadError && (
        <div className="text-center py-12 text-port-text-muted">
          <FileText size={48} className="mx-auto mb-4 opacity-50" />
          <p>No drafts</p>
          <p className="text-sm mt-1">Generate AI replies from the Inbox or create manual drafts</p>
        </div>
      )}

      <div className="space-y-2">
        {activeDrafts.map(renderDraft)}
      </div>

      {sentDrafts.length > 0 && (
        <div className="space-y-2">
          <button
            type="button"
            onClick={() => setShowSent(open => !open)}
            aria-expanded={showSent}
            className="min-h-[44px] inline-flex items-center gap-2 text-sm text-port-text-muted hover:text-port-text"
          >
            {showSent ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
            Sent ({sentDrafts.length})
          </button>
          {showSent && sentDrafts.map(renderDraft)}
        </div>
      )}
    </div>
  );
}
