import { useState } from 'react';
import { Archive, ExternalLink, Loader2, MailX, RefreshCw, Trash2 } from '../icons';
import { Link } from '../../lib/router/index.js';
import toast from '../ui/Toast';
import BrailleSpinner from '../BrailleSpinner';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import ListLoadError from '../ui/ListLoadError';
import Pill from '../ui/Pill';
import { useSingleFlight } from '../../hooks/useSingleFlight';
import { useSocketResource } from '../../hooks/useSocketResource';
import { formatDate, formatDateTime, plural } from '../../lib/formatters';
import { clearNewsletterMail, getNewsletters, requestUnsubscribe, scanNewsletters } from '../../services/apiMessages.js';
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

const fetchNewsletters = () => getNewsletters({ silent: true });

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

function NewsletterRow({ list, accountName, unsubscribing, clearing, confirm, onUnsubscribe, onConfirm, onClear }) {
  const count = list.messageIds.length;
  const { method } = list;
  const sends = method?.type === 'one-click' || method?.type === 'email';
  return (
    <li className="space-y-3 rounded-lg border border-port-border bg-port-card p-4">
      <div className="min-w-0">
        <h3 className="break-words text-sm font-semibold text-port-text">{list.name}</h3>
        {list.sender && <p className="break-all text-xs text-port-text-muted">{list.sender} · {accountName}</p>}
        <p className="mt-1 text-sm text-port-text">
          {count > 0 ? `${plural(count, 'message')}, latest ${formatDate(list.latestAt)}` : 'No messages left in the synced inbox'}
        </p>
        {list.sampleSubject && <p className="break-words text-sm text-port-text-muted">{list.sampleSubject}</p>}
      </div>
      <RequestStatus list={list} />
      {count > 0 && (
        <>
          <div className="text-xs text-port-text-muted"><UnsubscribeMethod method={method} /></div>
          {confirm ? (
            <InlineConfirmRow
              question={CLEAR_ACTIONS[confirm.action].question(plural(confirm.messageIds.length, 'message'), list.name)}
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
              <button type="button" onClick={() => onConfirm({ action: 'archive', messageIds: list.messageIds })} className="port-btn port-btn-secondary min-h-[40px] gap-2 px-3 text-sm">
                <Archive size={14} aria-hidden="true" /> Archive all from this list
              </button>
              <button type="button" onClick={() => onConfirm({ action: 'trash', messageIds: list.messageIds })} className="port-btn port-btn-danger min-h-[40px] gap-2 px-3 text-sm">
                <Trash2 size={14} aria-hidden="true" /> Move all to Trash
              </button>
            </div>
          )}
        </>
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

  if (!data) {
    return loading
      ? <BrailleSpinner text="Loading newsletters" />
      : <ListLoadError what="newsletters" error={error} onRetry={refetch} />;
  }

  const accountNames = new Map(data.accounts.map(account => [account.id, account.name]));
  const unscanned = data.accounts.some(account => account.unscanned > 0);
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

      {data.lists.length === 0 && data.accounts.some(account => account.supported) && (
        <p className="text-sm text-port-text-muted">{unscanned ? 'No newsletters in the mail scanned so far.' : 'No newsletters in your synced inbox.'}</p>
      )}
      {/* Gmail content: the marker also keeps the voice agent from pressing these buttons. */}
      {data.lists.length > 0 && <ul data-ai-private className="space-y-3">
        {data.lists.map(list => (
          <NewsletterRow
            key={rowId(list)}
            list={list}
            accountName={accountNames.get(list.accountId)}
            unsubscribing={busy[`unsubscribe:${rowId(list)}`] === true}
            clearing={busy[`clear:${rowId(list)}`] === true}
            confirm={confirm?.row === rowId(list) ? confirm : null}
            onUnsubscribe={handleUnsubscribe}
            onConfirm={(next) => setConfirm(next && { ...next, row: rowId(list) })}
            onClear={handleClear}
          />
        ))}
      </ul>}
    </div>
  );
}
