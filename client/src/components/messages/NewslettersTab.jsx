import { useEffect, useId, useState } from 'react';
import {
  AlertTriangle, Archive, CheckCircle, ChevronDown, ChevronRight, ExternalLink, Loader2, MailX, RefreshCw, Search, Trash2, X,
} from '../icons';
import { Link } from '../../lib/router/index.js';
import toast from '../ui/Toast';
import BrailleSpinner from '../BrailleSpinner';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import ListLoadError from '../ui/ListLoadError';
import Pill from '../ui/Pill';
import { useSingleFlight } from '../../hooks/useSingleFlight';
import { useSocketResource } from '../../hooks/useSocketResource';
import { formatDate, formatDateTime, plural } from '../../lib/formatters';
import {
  clearNewsletterMail, dismissNewsletterRecord, getNewsletterMessages, getNewsletters, requestUnsubscribe, scanNewsletters,
} from '../../services/apiMessages.js';
import { failureMessage } from './failureMessage';

const NEWSLETTER_EVENTS = ['messages:changed', 'messages:sync:completed'];

const REQUEST_STATUS = {
  sending: { tone: 'accent', label: 'Sending' },
  requested: { tone: 'success', label: 'Requested' },
  failed: { tone: 'error', label: 'Failed' },
  unknown: { tone: 'warning', label: 'Unknown' },
};

const CLEAR_ACTIONS = {
  archive: { question: (mail, name) => `Archive ${mail} from ${name}?`, confirmText: 'Archive', done: 'archived', tone: 'warning' },
  trash: { question: (mail, name) => `Move ${mail} from ${name} to Trash?`, confirmText: 'Move to Trash', done: 'moved to Trash', tone: 'error' },
};

const rowId = (list) => `${list.accountId}:${list.key}`;
const isSenderGrouped = (list) => list.groupedBy === 'sender' || (!list.groupedBy && list.key?.startsWith('from:'));
const isProtectedRequest = (request) =>
  request?.status === 'sending' || (request?.status === 'unknown' && Boolean(request?.draftId));

const fetchNewsletters = () => getNewsletters({ silent: true });

function buildConfirmDescription(list, selectedIds, previewMessages) {
  const parts = [];
  if (Array.isArray(previewMessages) && previewMessages.length > 0) {
    const selectedSet = new Set(selectedIds);
    const subjects = previewMessages
      .filter(msg => selectedSet.has(msg.id))
      .map(msg => msg.subject || '(no subject)');
    if (subjects.length > 0) {
      const shown = subjects.slice(0, 3).map(subject => `“${subject}”`).join(', ');
      const more = subjects.length > 3 ? `, and ${subjects.length - 3} more` : '';
      parts.push(`Includes: ${shown}${more}.`);
    }
  } else if (list.sampleSubject) {
    parts.push(selectedIds.length === 1
      ? `Subject: “${list.sampleSubject}”.`
      : `Latest: “${list.sampleSubject}” (+${selectedIds.length - 1} more).`);
  }
  if (isSenderGrouped(list)) {
    parts.push('Grouped by sender — non-promotional mail from this address may be included.');
  }
  return parts.length > 0 ? parts.join(' ') : undefined;
}

/** What the click does and where it goes, shown before the click because the click is the consent. */
function UnsubscribeMethod({ method }) {
  if (!method) return <p>The sender gives no unsubscribe address that PortOS can use.</p>;
  const destination = <strong className="break-all text-port-text">{method.destination}</strong>;
  if (method.type === 'email') {
    return (
      <div>
        <p>Unsubscribe sends an email as you to {destination} with the subject “{method.subject}”.</p>
        {method.body && <p className="mt-1 whitespace-pre-wrap break-words border-l-2 border-port-border pl-2">{method.body}</p>}
      </div>
    );
  }
  return (
    <div>
      <p>{method.type === 'one-click' ? 'Unsubscribe sends one web request to ' : 'The unsubscribe page opens in your browser at '}{destination}.</p>
      <details>
        <summary className="cursor-pointer">Full address</summary>
        <code className="break-all">{method.url}</code>
      </details>
    </div>
  );
}

function RequestStatus({ list: { request, stillSending } }) {
  if (!request) return null;
  const { tone, label } = REQUEST_STATUS[request.status];
  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-port-text-muted">
      <Pill tone={tone}>{label}</Pill>
      {stillSending && <Pill tone="warning">Still sending</Pill>}
      <span>{formatDateTime(request.requestedAt)} to <span className="break-all">{request.destination}</span></span>
      {request.detail && <span>{request.detail}</span>}
      {request.status === 'unknown' && request.draftId && (
        <span>Check your Sent mail, then record the outcome in <Link to="/messages/drafts" className="text-port-accent hover:underline">Drafts</Link>.</span>
      )}
    </div>
  );
}

function NewsletterRow({
  list, accountName, unsubscribing, clearing, dismissing, confirm, onUnsubscribe, onConfirm, onClear, onDismiss,
}) {
  const count = list.messageIds.length;
  const { method } = list;
  const sends = method?.type === 'one-click' || method?.type === 'email';
  const senderGrouped = isSenderGrouped(list);
  const protectedRequest = isProtectedRequest(list.request);

  const [expanded, setExpanded] = useState(false);
  const [previewMessages, setPreviewMessages] = useState(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState(null);
  const [previewReload, setPreviewReload] = useState(0);
  const [excludedIds, setExcludedIds] = useState(() => new Set());

  const messageIdsKey = list.messageIds.join('\0');
  useEffect(() => {
    if (!expanded || count === 0) return undefined;
    let cancelled = false;
    setPreviewLoading(true);
    setPreviewError(null);
    getNewsletterMessages({ accountId: list.accountId, listKey: list.key }, { silent: true })
      .then(result => {
        if (cancelled) return;
        setPreviewMessages(Array.isArray(result?.messages) ? result.messages : []);
        setPreviewLoading(false);
      })
      .catch(err => {
        if (cancelled) return;
        setPreviewMessages(null);
        setPreviewError(failureMessage('Could not load messages', err));
        setPreviewLoading(false);
      });
    return () => { cancelled = true; };
  }, [expanded, list.accountId, list.key, count, messageIdsKey, previewReload]);

  const selectedIds = list.messageIds.filter(id => !excludedIds.has(id));
  const allSelected = selectedIds.length === count;
  const noneSelected = selectedIds.length === 0;

  const toggleMessage = (id) => {
    setExcludedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    setExcludedIds(allSelected ? new Set(list.messageIds) : new Set());
  };

  const openClearConfirm = (action) => {
    onConfirm({
      action,
      messageIds: selectedIds,
      description: buildConfirmDescription(list, selectedIds, previewMessages),
    });
  };

  return (
    <li className="space-y-3 rounded-lg border border-port-border bg-port-card p-4">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="break-words text-sm font-semibold text-port-text">{list.name}</h3>
          {senderGrouped && (
            <Pill
              tone="warning"
              icon={AlertTriangle}
              title="No List-Id header was found, so messages are grouped by sender address. Non-promotional mail from this sender may be included."
            >
              Grouped by sender
            </Pill>
          )}
        </div>
        {list.sender && <p className="break-all text-xs text-port-text-muted">{list.sender} · {accountName}</p>}
        <p className="mt-1 text-sm text-port-text">
          {count > 0 ? `${plural(count, 'message')}, latest ${formatDate(list.latestAt)}` : 'No messages left in the synced inbox'}
        </p>
        {list.sampleSubject && <p className="break-words text-sm text-port-text-muted">{list.sampleSubject}</p>}
        {senderGrouped && count > 0 && (
          <p className="mt-1 text-xs text-port-warning">
            No List-Id header — non-promotional mail from this address may be included. Preview messages before clearing.
          </p>
        )}
      </div>
      <RequestStatus list={list} />
      {count > 0 ? (
        <>
          <div>
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded(prev => !prev)}
              className="inline-flex min-h-[44px] pointer-fine:min-h-[32px] items-center gap-1.5 text-xs font-medium text-port-accent hover:underline"
            >
              {expanded ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
              {expanded ? 'Hide messages' : `Preview ${plural(count, 'message')}`}
            </button>
            {expanded && (
              <div className="mt-2 space-y-2">
                {previewLoading && !previewMessages && (
                  <p role="status" className="flex items-center gap-2 text-xs text-port-text-muted">
                    <Loader2 size={14} className="animate-spin" aria-hidden="true" /> Loading messages…
                  </p>
                )}
                {previewError && (
                  <div role="alert" className="flex flex-wrap items-center gap-2 rounded border border-port-error/30 bg-port-error/10 p-2 text-xs text-port-text">
                    <span>{previewError}</span>
                    <button
                      type="button"
                      onClick={() => setPreviewReload(n => n + 1)}
                      className="port-btn port-btn-secondary min-h-[32px] px-2 text-xs"
                    >
                      Retry
                    </button>
                  </div>
                )}
                {previewMessages && (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-port-text-muted">
                      <span>{selectedIds.length} of {count} selected</span>
                      <button
                        type="button"
                        disabled={Boolean(confirm)}
                        onClick={toggleSelectAll}
                        className="min-h-[44px] pointer-fine:min-h-[28px] text-xs text-port-accent hover:underline disabled:opacity-50"
                      >
                        {allSelected ? 'Deselect all' : 'Select all'}
                      </button>
                    </div>
                    <ul className="divide-y divide-port-border rounded border border-port-border bg-port-bg/50">
                      {previewMessages.map(msg => {
                        const checked = !excludedIds.has(msg.id);
                        return (
                          <li key={msg.id} className="flex flex-wrap items-start justify-between gap-2 p-2.5 text-xs">
                            <label className="flex min-w-0 flex-1 cursor-pointer items-start gap-2.5">
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={Boolean(confirm)}
                                onChange={() => toggleMessage(msg.id)}
                                className="mt-0.5 shrink-0 accent-port-accent"
                              />
                              <span className="min-w-0 flex-1">
                                <span className="block break-words font-medium text-port-text">{msg.subject || '(no subject)'}</span>
                                <span className="block text-port-text-muted">
                                  {msg.date ? formatDate(msg.date) : ''}
                                  {msg.preview ? `${msg.date ? ' · ' : ''}${msg.preview}` : ''}
                                </span>
                              </span>
                            </label>
                            <Link
                              to={`/messages/inbox?message=${encodeURIComponent(msg.id)}&account=${encodeURIComponent(list.accountId)}`}
                              className="shrink-0 text-xs text-port-accent hover:underline"
                            >
                              Open in Inbox
                            </Link>
                          </li>
                        );
                      })}
                    </ul>
                  </>
                )}
              </div>
            )}
          </div>
          <div className="text-xs text-port-text-muted"><UnsubscribeMethod method={method} /></div>
          {confirm ? (
            <InlineConfirmRow
              question={CLEAR_ACTIONS[confirm.action].question(plural(confirm.messageIds.length, 'message'), list.name)}
              description={confirm.description}
              confirmText={clearing ? 'Working…' : CLEAR_ACTIONS[confirm.action].confirmText}
              confirmDisabled={clearing}
              cancelDisabled={clearing}
              tone={CLEAR_ACTIONS[confirm.action].tone}
              onConfirm={() => onClear(list, confirm)}
              onCancel={() => onConfirm(null)}
            />
          ) : (
            <div className="flex flex-wrap gap-2">
              {sends && list.canRequest && (
                <button type="button" onClick={() => onUnsubscribe(list)} disabled={unsubscribing} className="port-btn port-btn-tint min-h-[40px] gap-2 px-3 text-sm disabled:opacity-50">
                  {unsubscribing ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <MailX size={14} aria-hidden="true" />}
                  {list.request ? 'Unsubscribe again' : 'Unsubscribe'}
                </button>
              )}
              {method?.type === 'link' && (
                <a href={method.url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer" className="port-btn port-btn-tint min-h-[40px] gap-2 px-3 text-sm">
                  <ExternalLink size={14} aria-hidden="true" /> Open unsubscribe page
                </a>
              )}
              <button
                type="button"
                disabled={noneSelected}
                onClick={() => openClearConfirm('archive')}
                className="port-btn port-btn-secondary min-h-[40px] gap-2 px-3 text-sm disabled:opacity-50"
              >
                <Archive size={14} aria-hidden="true" />
                {allSelected ? 'Archive all from this list' : `Archive ${selectedIds.length} selected`}
              </button>
              <button
                type="button"
                disabled={noneSelected}
                onClick={() => openClearConfirm('trash')}
                className="port-btn port-btn-danger min-h-[40px] gap-2 px-3 text-sm disabled:opacity-50"
              >
                <Trash2 size={14} aria-hidden="true" />
                {allSelected ? 'Move all to Trash' : `Move ${selectedIds.length} selected to Trash`}
              </button>
            </div>
          )}
        </>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => onDismiss(list)}
            disabled={dismissing || protectedRequest}
            title={protectedRequest
              ? (list.request?.status === 'sending'
                ? 'Wait for this unsubscribe request to finish sending before dismissing.'
                : 'Record the outcome of this email in Drafts before dismissing.')
              : undefined}
            className="port-btn port-btn-secondary min-h-[40px] gap-2 px-3 text-sm disabled:opacity-50"
          >
            {dismissing ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <X size={14} aria-hidden="true" />}
            Dismiss
          </button>
        </div>
      )}
    </li>
  );
}

// Comms → Newsletters (#28170). Reading this view never contacts a sender or moves mail.
export default function NewslettersTab() {
  const { data, loading, error, refetch, updateData } = useSocketResource(fetchNewsletters, { events: NEWSLETTER_EVENTS });
  // Row id → true while its request runs, so rows work side by side.
  const [busy, setBusy] = useState({});
  // The ids are fixed when the question opens: mail that arrives later is not part of the answer.
  const [confirm, setConfirm] = useState(null);
  const [search, setSearch] = useState('');
  const [accountFilter, setAccountFilter] = useState('');
  const [clearedOpen, setClearedOpen] = useState(false);
  const searchId = useId();
  const accountFilterId = useId();

  const runBusy = async (key, work) => {
    setBusy(prev => ({ ...prev, [key]: true }));
    await work();
    setBusy(prev => ({ ...prev, [key]: false }));
  };

  const handleScan = (account) => runBusy(`scan:${account.id}`, async () => {
    const result = await scanNewsletters(account.id, { silent: true }).catch(err => {
      toast.error(failureMessage(`Could not scan ${account.name}`, err));
      return null;
    });
    if (!result) return;
    if (result.failed) toast.error(`${plural(result.failed, 'message')} could not be read. Scan again to retry.`);
    else toast.success(`Scanned ${plural(result.scanned, 'message')}`);
    await refetch();
  });

  const handleUnsubscribe = useSingleFlight((list) => runBusy(`unsubscribe:${rowId(list)}`, async () => {
    const request = await requestUnsubscribe({
      accountId: list.accountId, listKey: list.key, messageId: list.sourceMessageId, previousRequestId: list.request?.id ?? null,
    }, { silent: true }).catch(err => {
      toast.error(failureMessage(`Could not confirm the request to ${list.name}`, err, 'Check its status here before you try again.'));
      return null;
    });
    if (request?.status === 'requested') toast.success(`Asked ${list.name} to stop`);
    else if (request) toast.error(`The request to ${list.name} ${request.status === 'failed' ? 'failed' : 'was not confirmed'}`);
    await refetch();
  }), rowId);

  const handleClear = useSingleFlight((list, { action, messageIds }) => runBusy(`clear:${rowId(list)}`, async () => {
    const result = await clearNewsletterMail({ accountId: list.accountId, listKey: list.key, action, messageIds }, { silent: true }).catch(err => {
      toast.error(failureMessage(`Could not finish clearing mail from ${list.name}`, err));
      return null;
    });
    setConfirm(null);
    if (!result) return;
    const moved = new Set(result.movedIds);
    updateData(prev => prev && {
      ...prev,
      lists: prev.lists.flatMap(row => {
        if (rowId(row) !== rowId(list)) return [row];
        const left = row.messageIds.filter(id => !moved.has(id));
        return left.length || row.request ? [{ ...row, messageIds: left }] : [];
      }),
    }, { reconcilePending: true });
    const summary = `${plural(moved.size, 'message')} ${CLEAR_ACTIONS[action].done}`;
    const left = [
      result.failed && `${plural(result.failed, 'message')} failed and stayed in the list`,
      result.skipped && `${plural(result.skipped, 'message')} skipped because the list changed`,
    ].filter(Boolean);
    if (left.length) toast.error(`${summary}. ${left.join('. ')}.`);
    else toast.success(summary);
  }), rowId);

  const handleDismiss = useSingleFlight((list) => runBusy(`dismiss:${rowId(list)}`, async () => {
    const result = await dismissNewsletterRecord({ accountId: list.accountId, listKey: list.key }, { silent: true }).catch(err => {
      toast.error(failureMessage(`Could not dismiss ${list.name}`, err));
      return null;
    });
    if (!result) return;
    updateData(prev => prev && {
      ...prev,
      lists: prev.lists.filter(row => rowId(row) !== rowId(list)),
    }, { reconcilePending: true });
    toast.success(`Dismissed ${list.name}`);
  }), rowId);

  const handleDismissAll = useSingleFlight(() => runBusy('dismiss:all', async () => {
    const payload = accountFilter ? { all: true, accountId: accountFilter } : { all: true };
    const result = await dismissNewsletterRecord(payload, { silent: true }).catch(err => {
      toast.error(failureMessage('Could not dismiss cleared records', err));
      return null;
    });
    if (!result) return;
    updateData(prev => prev && {
      ...prev,
      lists: prev.lists.filter(row => {
        if (row.messageIds.length > 0) return true;
        if (accountFilter && row.accountId !== accountFilter) return true;
        return isProtectedRequest(row.request);
      }),
    }, { reconcilePending: true });
    if (result.skipped) {
      toast.success(`Dismissed ${plural(result.dismissed, 'cleared record')}. ${plural(result.skipped, 'record')} stayed because it is still pending.`);
    } else {
      toast.success(`Dismissed ${plural(result.dismissed, 'cleared record')}`);
    }
  }), () => 'all');

  if (!data) {
    return loading
      ? <BrailleSpinner text="Loading newsletters" />
      : <ListLoadError what="newsletters" error={error} onRetry={refetch} />;
  }

  const accountNames = new Map(data.accounts.map(account => [account.id, account.name]));
  const supportedAccounts = data.accounts.filter(account => account.supported);
  const unscanned = data.accounts.some(account => account.unscanned > 0);
  const normalizedSearch = search.trim().toLowerCase();
  const hasFilter = Boolean(normalizedSearch || accountFilter);

  const filteredLists = data.lists.filter(list => {
    if (accountFilter && list.accountId !== accountFilter) return false;
    if (!normalizedSearch) return true;
    return [list.name, list.sender, list.sampleSubject, list.key, list.request?.destination]
      .some(value => typeof value === 'string' && value.toLowerCase().includes(normalizedSearch));
  });

  const activeLists = filteredLists.filter(list => list.messageIds.length > 0);
  const clearedLists = filteredLists.filter(list => list.messageIds.length === 0);
  const dismissibleClearedCount = clearedLists.filter(list => !isProtectedRequest(list.request)).length;

  return (
    <div className="max-w-4xl space-y-4">
      <p className="text-sm text-port-text-muted">
        Bulk mail in your synced inbox, by list. Unsubscribe asks the sender to stop, but only the sender can end the subscription.
        Mail you move to Trash can be restored in Gmail.
      </p>
      {error && <ListLoadError what="the latest newsletters" error={error} onRetry={refetch} retrying={loading} />}

      {data.accounts.length === 0 && (
        <p className="text-sm text-port-text-muted">No email accounts yet. Add one in <Link to="/messages/config" className="text-port-accent hover:underline">Config</Link>.</p>
      )}
      {data.accounts.map(account => (
        <div key={account.id} className="flex flex-wrap items-center gap-3 text-sm text-port-text">
          <span className="min-w-0 break-words font-medium">{account.name}</span>
          {!account.supported && <span className="text-port-text-muted">Newsletters are not available for this account.</span>}
          {account.supported && account.unscanned === 0 && (
            <Pill tone="success" icon={CheckCircle}>Up to date</Pill>
          )}
          {account.unscanned > 0 && (
            <>
              <span className="text-port-text-muted">{plural(account.unscanned, 'message')} not scanned yet</span>
              <button type="button" onClick={() => handleScan(account)} disabled={busy[`scan:${account.id}`]} className="port-btn port-btn-secondary min-h-[40px] gap-2 px-3 text-sm disabled:opacity-50">
                <RefreshCw size={14} aria-hidden="true" className={busy[`scan:${account.id}`] ? 'animate-spin' : ''} />
                Scan for newsletters
              </button>
            </>
          )}
        </div>
      ))}

      {data.lists.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-0 flex-1 sm:max-w-sm">
            <label htmlFor={searchId} className="sr-only">Filter newsletters</label>
            <Search size={14} aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-port-text-muted" />
            <input
              id={searchId}
              type="search"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="Search newsletters…"
              className="min-h-[40px] w-full rounded-lg border border-port-border bg-port-card py-1.5 pl-8 pr-3 text-sm text-port-text placeholder:text-port-text-muted focus:border-port-accent focus:outline-hidden"
            />
          </div>
          {supportedAccounts.length > 1 && (
            <div>
              <label htmlFor={accountFilterId} className="sr-only">Filter by account</label>
              <select
                id={accountFilterId}
                value={accountFilter}
                onChange={(event) => setAccountFilter(event.target.value)}
                className="min-h-[40px] rounded-lg border border-port-border bg-port-card px-3 py-1.5 text-sm text-port-text focus:border-port-accent focus:outline-hidden"
              >
                <option value="">All accounts</option>
                {supportedAccounts.map(account => (
                  <option key={account.id} value={account.id}>{account.name}</option>
                ))}
              </select>
            </div>
          )}
        </div>
      )}

      {data.lists.length === 0 && supportedAccounts.length > 0 && (
        <p className="text-sm text-port-text-muted">{unscanned ? 'No newsletters in the mail scanned so far.' : 'No newsletters in your synced inbox.'}</p>
      )}

      {data.lists.length > 0 && filteredLists.length === 0 && (
        <div className="flex flex-wrap items-center gap-3 text-sm text-port-text-muted">
          <span>No newsletters match your filter.</span>
          <button
            type="button"
            onClick={() => { setSearch(''); setAccountFilter(''); }}
            className="port-btn port-btn-secondary min-h-[36px] px-3 text-xs"
          >
            Clear filters
          </button>
        </div>
      )}

      {/* Gmail content: the marker also keeps the voice agent from pressing these buttons. */}
      {filteredLists.length > 0 && (
        <div data-ai-private className="space-y-4">
          {activeLists.length > 0 ? (
            <ul className="space-y-3">
              {activeLists.map(list => (
                <NewsletterRow
                  key={rowId(list)}
                  list={list}
                  accountName={accountNames.get(list.accountId)}
                  unsubscribing={busy[`unsubscribe:${rowId(list)}`] === true}
                  clearing={busy[`clear:${rowId(list)}`] === true}
                  dismissing={false}
                  confirm={confirm?.row === rowId(list) ? confirm : null}
                  onUnsubscribe={handleUnsubscribe}
                  onConfirm={(next) => setConfirm(next && { ...next, row: rowId(list) })}
                  onClear={handleClear}
                  onDismiss={handleDismiss}
                />
              ))}
            </ul>
          ) : (
            !hasFilter && <p className="text-sm text-port-text-muted">No active newsletters in your synced inbox.</p>
          )}

          {clearedLists.length > 0 && (
            <section className="space-y-3 border-t border-port-border pt-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <button
                  type="button"
                  aria-expanded={clearedOpen}
                  onClick={() => setClearedOpen(prev => !prev)}
                  className="inline-flex min-h-[44px] pointer-fine:min-h-[36px] items-center gap-1.5 text-sm font-medium text-port-text hover:text-port-accent"
                >
                  {clearedOpen ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
                  Cleared history ({clearedLists.length})
                </button>
                <button
                  type="button"
                  onClick={() => handleDismissAll()}
                  disabled={busy['dismiss:all'] === true || dismissibleClearedCount === 0}
                  className="port-btn port-btn-secondary min-h-[40px] gap-2 px-3 text-sm disabled:opacity-50"
                >
                  {busy['dismiss:all'] ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <X size={14} aria-hidden="true" />}
                  Dismiss all
                </button>
              </div>
              {clearedOpen && (
                <ul className="space-y-3">
                  {clearedLists.map(list => (
                    <NewsletterRow
                      key={rowId(list)}
                      list={list}
                      accountName={accountNames.get(list.accountId)}
                      unsubscribing={false}
                      clearing={false}
                      dismissing={busy[`dismiss:${rowId(list)}`] === true}
                      confirm={null}
                      onUnsubscribe={handleUnsubscribe}
                      onConfirm={() => {}}
                      onClear={handleClear}
                      onDismiss={handleDismiss}
                    />
                  ))}
                </ul>
              )}
            </section>
          )}
        </div>
      )}
    </div>
  );
}
