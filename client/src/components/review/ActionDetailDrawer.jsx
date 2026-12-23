import { useState, useEffect } from 'react';
import { Check, ExternalLink, Save } from '../icons';
import Drawer from '../Drawer';
import MindOutputRating from './MindOutputRating.jsx';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import BlenderUpdateControl from './BlenderUpdateControl';
import RequiredCiMigrationApproval from './RequiredCiMigrationApproval';
import GitHubNotificationCard from '../github/GitHubNotificationCard';
import XDraftAttachments from '../x/XDraftAttachments';
import useAsyncAction from '../../hooks/useAsyncAction';
import useMounted from '../../hooks/useMounted';
import { preventAccidentalEnter } from '../../lib/a11yKeyboard.js';
import { localDateKey } from '../../lib/formatters';
import { getThread, updateThread } from '../../services/apiBrainThreads.js';
import { updateReviewItem } from '../../services/apiReview.js';
import {
  AgentFeedbackReview,
  QueueAskPromotion,
  QueueInvestigation,
  QueueQuestionActions,
  QueueTriageControls,
  isInlineResolution,
  safeExternalHttpUrl,
  SourceWatchLink,
} from './ActionQueueRow';

const threadDraft = (record) => ({
  title: record?.title || '',
  status: record?.status || 'open',
  priority: record?.priority || 'normal',
  nextAction: record?.nextAction || '',
  dueAt: typeof record?.dueAt === 'string' ? localDateKey(new Date(record.dueAt)) : '',
  notes: record?.notes || '',
});

const todoDraft = (record) => ({
  title: record?.title || '',
  description: record?.description ?? record?.meta?.description ?? '',
});

export default function ActionDetailDrawer({
  item,
  onClose,
  onResolve,
  onPromoteAsk,
  onTriage,
  triagePending = false,
  onSaved,
  onGitHubUpdated,
  onDrill,
}) {
  const isThread = item?.source === 'threads';
  const isTodo = item?.source === 'todo';
  const threadRef = isThread ? item.sourceRef : null;
  // Review keys the drawer by action ID, so a switch disposes this save's owner.
  const mounted = useMounted();
  const [record, setRecord] = useState(item);
  const [draft, setDraft] = useState(() => (isThread ? threadDraft(item) : todoDraft(item)));
  const savedDraft = isThread ? threadDraft(record) : todoDraft(record);
  const isDirty = Object.keys(savedDraft).some(key => draft[key] !== savedDraft[key]);
  const [pendingExit, setPendingExit] = useState(null); // 'close' | 'drill' | null
  if (pendingExit && !isDirty) setPendingExit(null);

  const [threadLoadState, setThreadLoadState] = useState(() => {
    if (!isThread) return 'idle';
    return threadRef ? 'loading' : 'error';
  });
  const [threadLoadAttempt, setThreadLoadAttempt] = useState(0);
  const canEdit = (isThread && threadLoadState === 'ready') || isTodo;

  useEffect(() => {
    if (!threadRef) return;
    let cancelled = false;
    getThread(threadRef, { silent: true })
      .then((full) => {
        if (cancelled) return;
        if (full?.id !== threadRef) {
          setThreadLoadState('error');
          return;
        }
        setRecord(full);
        setDraft(threadDraft(full));
        setThreadLoadState('ready');
      })
      .catch(() => {
        if (!cancelled) setThreadLoadState('error');
      });
    return () => { cancelled = true; };
  }, [threadRef, threadLoadAttempt]);

  const retryThreadLoad = () => {
    setThreadLoadState('loading');
    setThreadLoadAttempt((attempt) => attempt + 1);
  };

  const [save, saving] = useAsyncAction(async () => {
    if (!canEdit || !draft.title.trim()) return null;
    const updated = isThread
      ? await updateThread(threadRef, {
        title: draft.title.trim(),
        status: draft.status,
        priority: draft.priority,
        nextAction: draft.nextAction.trim(),
        dueAt: draft.dueAt ? new Date(`${draft.dueAt}T00:00:00`).toISOString() : null,
        notes: draft.notes,
      }, { silent: true })
      : await updateReviewItem(item.sourceRef, {
        title: draft.title.trim(),
        description: draft.description.trim(),
      }, { silent: true });
    if (!mounted.current) return updated;
    const saved = { ...record, ...updated };
    setRecord(saved);
    setDraft(isThread ? threadDraft(saved) : todoDraft(saved));
    await onSaved?.(updated);
    return updated;
  }, { errorMessage: 'Failed to save action' });

  if (!item) return null;

  const hasPromotion = Array.isArray(item.promoteTargets) && item.promoteTargets.length > 0;
  const operations = !hasPromotion && Array.isArray(item.operations)
    ? item.operations.filter(isInlineResolution)
    : [];
  const localStatus = item.meta?.localStatus || record?.status || item.meta?.status;
  const externalState = item.meta?.externalState;
  const pullRequestUrl = safeExternalHttpUrl(item.meta?.reviewLoopPRUrl);
  const updateDraft = (patch) => setDraft((previous) => ({ ...previous, ...patch }));
  const dismissBlocked = saving || isDirty;
  const exit = (kind) => {
    onClose();
    if (kind === 'drill') onDrill(item);
  };
  // Every exit waits out a save (a failed one keeps the edits) and asks before dropping dirty edits.
  const requestExit = (kind) => {
    if (saving) return;
    if (isDirty) setPendingExit(kind);
    else exit(kind);
  };
  return (
    <Drawer
      open
      onClose={() => requestExit('close')}
      closeOnEsc={!dismissBlocked}
      closeOnBackdrop={!dismissBlocked}
      beforeBody={pendingExit && isDirty && !saving ? (
        <InlineConfirmRow
          className="shrink-0"
          variant="separator"
          question="Discard unsaved commitment edits?"
          confirmText="Discard"
          cancelText="Keep editing"
          onConfirm={() => { setPendingExit(null); exit(pendingExit); }}
          onCancel={() => setPendingExit(null)}
          autoFocus
        />
      ) : null}
      title={item.title}
      subtitle={item.sourceLabel}
      size={item.source === 'feedback' ? 'lg' : 'md'}
      closeLabel="Close action"
    >
      <div className="space-y-5">
        {item.actionKind === 'github.required-ci-migration' && item.meta?.notificationId && (
          <RequiredCiMigrationApproval key={item.meta.notificationId} notificationId={item.meta.notificationId} onApplied={onSaved} />
        )}

        {item.source === 'github' && item.githubNotification ? (
          <GitHubNotificationCard
            key={item.id}
            notification={item.githubNotification}
            accountLabel={item.githubNotification.accountLabel}
            onUpdated={(_row, updated) => onGitHubUpdated(item, updated)}
          />
        ) : (
          <div className="space-y-2">
            <p className="text-sm text-gray-300 break-words">{item.summary || 'No additional context.'}</p>
            {item.source === 'x' && item.xDraft?.attachments?.length > 0 && (
              <XDraftAttachments attachments={item.xDraft.attachments} state="pending_review" />
            )}
            {item.sourceWatchChange?.before && (
              <p className="text-sm text-gray-400 break-words">Previous page excerpt · {item.sourceWatchChange.before}</p>
            )}
            <SourceWatchLink change={item.sourceWatchChange} />
            <div className="flex flex-wrap gap-2 text-xs">
              {localStatus && <span className="rounded border border-port-accent/30 px-2 py-1 text-port-accent">Commitment: {localStatus}</span>}
              {item.meta?.taskStatus && <span className={`rounded border px-2 py-1 ${item.meta.taskStatus === 'blocked' ? 'border-port-warning/30 text-port-warning' : 'border-port-border text-gray-400'}`}>Task: {item.meta.taskStatus}</span>}
              {item.meta?.blockedCategory && <span className="rounded border border-port-warning/30 px-2 py-1 text-port-warning">Block: {item.meta.blockedCategory}</span>}
              {externalState && <span className="rounded border border-port-border px-2 py-1 text-gray-400">External: {externalState}</span>}
              {item.meta?.externalSource && <span className="rounded border border-port-border px-2 py-1 text-gray-400">Source: {item.meta.externalSource}</span>}
              {item.meta?.appLabel && <span className="rounded border border-port-border px-2 py-1 text-gray-400">App: {item.meta.appLabel}</span>}
            </div>
            {pullRequestUrl && <a href={pullRequestUrl} target="_blank" rel="noopener noreferrer" className="inline-flex min-h-[44px] items-center gap-1 text-sm text-port-accent hover:underline"><ExternalLink size={14} /> Open pull request</a>}
          </div>
        )}

        {threadLoadState === 'loading' && (
          <p role="status" className="text-sm text-gray-400">Loading thread details…</p>
        )}
        {threadLoadState === 'error' && (
          <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-port-warning">
            Commitment details could not be loaded.
            {threadRef && (
              <button type="button" onClick={retryThreadLoad} className="rounded border border-port-warning/40 px-3 py-2 hover:bg-port-warning/10">
                Retry
              </button>
            )}
          </div>
        )}
        {(isThread || isTodo) && (
          <fieldset disabled={!canEdit || saving} className="min-w-0 space-y-3 disabled:opacity-60">
            <legend className="mb-3 text-sm font-semibold text-white">Edit commitment</legend>
            <label className="block text-xs text-gray-400" htmlFor="action-detail-title">
              Title
              <input
                id="action-detail-title"
                value={draft?.title || ''}
                onChange={(e) => updateDraft({ title: e.target.value })}
                className="mt-1 w-full bg-port-bg border border-port-border rounded px-3 py-2 text-sm text-white"
              />
            </label>
            {isThread ? (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="block text-xs text-gray-400" htmlFor="action-detail-status">
                    Local status
                    <select id="action-detail-status" value={draft.status} onChange={(e) => updateDraft({ status: e.target.value })} className="mt-1 w-full bg-port-bg border border-port-border rounded px-3 py-2 text-sm text-white">
                      <option value="open">Open</option>
                      <option value="waiting">Waiting</option>
                      <option value="someday">Someday</option>
                      <option value="done">Done</option>
                      <option value="archived">Archived</option>
                    </select>
                  </label>
                  <label className="block text-xs text-gray-400" htmlFor="action-detail-priority">
                    Priority
                    <select id="action-detail-priority" value={draft.priority} onChange={(e) => updateDraft({ priority: e.target.value })} className="mt-1 w-full bg-port-bg border border-port-border rounded px-3 py-2 text-sm text-white">
                      <option value="urgent">Urgent</option>
                      <option value="high">High</option>
                      <option value="normal">Normal</option>
                      <option value="low">Low</option>
                    </select>
                  </label>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="block text-xs text-gray-400" htmlFor="action-detail-next-action">
                    Next action
                    <input id="action-detail-next-action" value={draft.nextAction} onChange={(e) => updateDraft({ nextAction: e.target.value })} className="mt-1 w-full bg-port-bg border border-port-border rounded px-3 py-2 text-sm text-white" />
                  </label>
                  <label className="block text-xs text-gray-400" htmlFor="action-detail-due">
                    Due date
                    <input id="action-detail-due" type="date" value={draft.dueAt} onChange={(e) => updateDraft({ dueAt: e.target.value })} className="mt-1 w-full bg-port-bg border border-port-border rounded px-3 py-2 text-sm text-white" />
                  </label>
                </div>
                <label className="block text-xs text-gray-400" htmlFor="action-detail-notes">
                  Notes
                  <textarea id="action-detail-notes" rows={5} value={draft.notes} onChange={(e) => updateDraft({ notes: e.target.value })} className="mt-1 w-full bg-port-bg border border-port-border rounded px-3 py-2 text-sm text-white resize-y" />
                </label>
              </>
            ) : (
              <label className="block text-xs text-gray-400" htmlFor="action-detail-description">
                Notes
                <textarea id="action-detail-description" rows={5} value={draft.description} onChange={(e) => updateDraft({ description: e.target.value })} className="mt-1 w-full bg-port-bg border border-port-border rounded px-3 py-2 text-sm text-white resize-y" />
              </label>
            )}
            <button type="button" onClick={save} disabled={!canEdit || saving || !draft.title.trim()} className="inline-flex items-center gap-2 rounded border border-port-accent/40 px-3 py-2 text-sm text-port-accent hover:bg-port-accent/10 disabled:opacity-50">
              <Save size={14} /> {saving ? 'Saving…' : 'Save changes'}
            </button>
          </fieldset>
        )}

        {item.source === 'updates' && item.id === 'updates:software:blender' && item.blenderUpdateVersion && !item.unverified && (
          <BlenderUpdateControl key={item.blenderUpdateVersion} version={item.blenderUpdateVersion} />
        )}
        <QueueInvestigation item={item} />
        {item.source === 'health' && (
          <div className="bg-port-card border border-port-border/60 rounded-lg p-3 text-xs text-gray-400 leading-relaxed">
            Mark resolved after correcting the issue. Earlier runs will no longer count toward run-based alerts; new evidence can raise another alert.
          </div>
        )}
        {item.source === 'feedback' && item.available !== false && item.availability !== 'unavailable' && (
          <AgentFeedbackReview key={item.sourceRef} item={item} onSaved={async () => {
            await onSaved?.();
            onClose();
          }} />
        )}
        {item.actionKind === 'media.research-ready' && operations.some((operation) => operation.id === 'rate') && (
          <MindOutputRating onRate={(rating, comment) => onResolve(item, 'rate', { rating, comment })} disabled={triagePending} />
        )}
        {item.source === 'brain-question' ? (
          <footer className="flex flex-wrap gap-2 border-t border-port-border pt-4">
            <QueueQuestionActions item={item} onOpen={() => requestExit('drill')} onResolve={onResolve} onTriage={onTriage} disabled={triagePending} />
          </footer>
        ) : ((item.source !== 'feedback' && (operations.length > 0 || item.drillTo)) || hasPromotion || item.triageOperations?.length > 0) && (
          <footer className="pt-4 border-t border-port-border space-y-3">
            {item.source !== 'feedback' && operations.length > 0 && (
              <section className="flex flex-wrap gap-2">
                {operations.filter((operation) => operation.id !== 'rate').map((operation) => (
                  <button
                    key={operation.id}
                    type="button"
                    onKeyDown={preventAccidentalEnter}
                    onClick={() => onResolve(item, operation.id)}
                    disabled={triagePending}
                    data-voice-guard={item.source === 'drafts' ? 'exclude' : undefined}
                    className="inline-flex items-center gap-2 rounded bg-port-success/10 border border-port-success/30 px-3.5 py-2 text-sm font-medium text-port-success hover:bg-port-success/20 transition-colors disabled:opacity-50"
                  >
                    <Check size={14} /> {operation.label}
                  </button>
                ))}
              </section>
            )}

            {hasPromotion && (
              <div className="flex flex-wrap items-center gap-2">
                <QueueAskPromotion item={item} onPromoteAsk={onPromoteAsk} disabled={triagePending} />
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <QueueTriageControls
                item={item}
                onTriage={onTriage}
                disabled={triagePending}
              />

              {item.drillTo && (
                <button
                  type="button"
                  onClick={() => requestExit('drill')}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-port-accent hover:text-port-accent/80 hover:underline py-1.5 px-2.5 rounded border border-port-accent/30 hover:bg-port-accent/10 transition-colors"
                >
                  <ExternalLink size={13} /> {item.drillLabel || (item.source === 'health' ? (item.drillTo?.startsWith('/cos/learning') ? 'Open Learning' : 'View details') : 'Open source')}
                </button>
              )}
            </div>
          </footer>
        )}
      </div>
    </Drawer>
  );
}
