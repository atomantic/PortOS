import { useState, useEffect, useRef } from 'react';
import { Check, ExternalLink, Save } from '../icons';
import Drawer from '../Drawer';
import UnsavedChangesConfirm from '../ui/UnsavedChangesConfirm';
import BlenderUpdateControl from './BlenderUpdateControl';
import SuperColliderRebuildControl from './SuperColliderRebuildControl';
import RequiredCiMigrationApproval from './RequiredCiMigrationApproval';
import GitHubNotificationCard from '../github/GitHubNotificationCard';
import XDraftAttachments from '../x/XDraftAttachments';
import useAsyncAction from '../../hooks/useAsyncAction';
import useMounted from '../../hooks/useMounted';
import useUnsavedChangesGuard from '../../hooks/useUnsavedChangesGuard';
import { preventAccidentalEnter } from '../../lib/a11yKeyboard.js';
import { localDateKey } from '../../lib/formatters';
import { dueAtPatch } from '../../lib/brainThreads.js';
import { changedFields } from '../../lib/changedFields';
import { getThread, updateThread } from '../../services/apiBrainThreads.js';
import { updateReviewItem } from '../../services/apiReview.js';
import {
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
  onRefresh,
  onGitHubUpdated,
  onDrill,
  departed = false,
  onHold,
  onSettled,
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
  // The action is the path segment; `view` can drop its row from the queue, which unmounts the draft.
  const leaveGuard = useUnsavedChangesGuard(isDirty, { searchParam: 'view' });

  const [threadLoadState, setThreadLoadState] = useState(() => {
    if (!isThread) return 'idle';
    return threadRef ? 'loading' : 'error';
  });
  const [threadLoadAttempt, setThreadLoadAttempt] = useState(0);
  const canEdit = (isThread && threadLoadState === 'ready') || isTodo;
  // Set where nothing else navigates: "Discard edits" and a save with nothing to write.
  // Never by the leave question, which already has its own destination.
  const settled = useRef(false);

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
    // Only what the user changed: the other fields can be old by now. Both sides go through the
    // same projection, so a whitespace-only text edit is not a change.
    const toPatch = (values) => (isThread
      ? {
        title: values.title.trim(),
        status: values.status,
        priority: values.priority,
        nextAction: values.nextAction.trim(),
        dueAt: dueAtPatch(values.dueAt, record.dueAt),
        notes: values.notes,
      }
      : { title: values.title.trim(), description: values.description.trim() });
    const patch = changedFields(toPatch(draft), toPatch(savedDraft));
    if (Object.keys(patch).length === 0) {
      setDraft(savedDraft);
      settled.current = true;
      return null;
    }
    const updated = isThread
      ? await updateThread(threadRef, patch, { silent: true })
      : await updateReviewItem(item.sourceRef, patch, { silent: true });
    if (!mounted.current) return updated;
    const saved = { ...record, ...updated };
    setRecord(saved);
    setDraft(isThread ? threadDraft(saved) : todoDraft(saved));
    await onSaved?.(updated);
    return updated;
  }, { errorMessage: 'Failed to save action' });

  const dismissBlocked = saving || isDirty;
  // While there is something to lose, the owner keeps this item even if the queue drops its row.
  useEffect(() => {
    if (!dismissBlocked) return undefined;
    onHold?.(item);
    return () => onHold?.(null);
  }, [dismissBlocked, item, onHold]);

  // Declared after the guard so its blocker has seen the clean draft before the owner navigates.
  useEffect(() => {
    if (dismissBlocked || !settled.current) return;
    settled.current = false;
    onSettled?.();
  });

  if (!item) return null;

  const hasPromotion = Array.isArray(item.promoteTargets) && item.promoteTargets.length > 0;
  const operations = !hasPromotion && Array.isArray(item.operations)
    ? item.operations.filter(isInlineResolution)
    : [];
  const localStatus = item.meta?.localStatus || record?.status || item.meta?.status;
  const externalState = item.meta?.externalState;
  const pullRequestUrl = safeExternalHttpUrl(item.meta?.reviewLoopPRUrl);
  const updateDraft = (patch) => setDraft((previous) => ({ ...previous, ...patch }));
  // Server actions wait for the saved commitment: one that succeeds removes the row and the draft with it.
  const actionsBlocked = triagePending || dismissBlocked;
  const hasGatedActions = operations.length > 0 || hasPromotion
    || Boolean(item.triageOperations?.some((operation) => operation?.available !== false));
  return (
    <Drawer
      open
      // A save in flight keeps the drawer: a failed one must leave the edits on screen.
      onClose={() => { if (!saving) onClose(); }}
      closeOnEsc={!dismissBlocked}
      closeOnBackdrop={!dismissBlocked}
      beforeBody={(
        <UnsavedChangesConfirm
          guard={leaveGuard}
          when={!saving}
          question="Discard unsaved commitment edits?"
          onDiscard={() => { setDraft(savedDraft); leaveGuard.proceed(); }}
        />
      )}
      title={item.title}
      subtitle={item.sourceLabel}
      size="md"
      closeLabel="Close action"
    >
      <div className="space-y-5">
        {departed && isDirty && (
          <p role="status" className="text-sm text-port-warning">This commitment is no longer in this view. Save or discard your edits.</p>
        )}
        {item.actionKind === 'github.required-ci-migration' && item.meta?.notificationId && (
          <RequiredCiMigrationApproval key={item.meta.notificationId} notificationId={item.meta.notificationId} onApplied={onRefresh} />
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
          <fieldset disabled={!canEdit || saving || triagePending} className="min-w-0 space-y-3 disabled:opacity-60">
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
        {item.source === 'updates' && item.superColliderRebuild && !item.unverified && <SuperColliderRebuildControl />}
        <QueueInvestigation item={item} />
        {item.source === 'health' && (
          <div className="bg-port-card border border-port-border/60 rounded-lg p-3 text-xs text-gray-400 leading-relaxed">
            Mark resolved after correcting the issue. Earlier runs will no longer count toward run-based alerts; new evidence can raise another alert.
          </div>
        )}
        {item.source === 'brain-question' ? (
          <footer className="flex flex-wrap gap-2 border-t border-port-border pt-4">
            <QueueQuestionActions item={item} onOpen={() => onDrill(item)} onResolve={onResolve} onTriage={onTriage} disabled={actionsBlocked} />
          </footer>
        ) : (operations.length > 0 || item.drillTo || hasPromotion || item.triageOperations?.length > 0 || departed) && (
          <footer className="pt-4 border-t border-port-border space-y-3">
            {isDirty && !saving && (hasGatedActions || departed) && (
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-xs text-port-warning">Save or discard your edits first.</p>
                <button type="button" onClick={() => { settled.current = true; setDraft(savedDraft); }} className="port-btn port-btn-secondary">
                  Discard edits
                </button>
              </div>
            )}
            {operations.length > 0 && (
              <section className="flex flex-wrap gap-2">
                {operations.map((operation) => (
                  <button
                    key={operation.id}
                    type="button"
                    onKeyDown={preventAccidentalEnter}
                    onClick={() => onResolve(item, operation.id)}
                    disabled={actionsBlocked}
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
                <QueueAskPromotion item={item} onPromoteAsk={onPromoteAsk} disabled={actionsBlocked} />
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
              <QueueTriageControls
                item={item}
                onTriage={onTriage}
                disabled={actionsBlocked}
              />

              {item.drillTo && (
                <button
                  type="button"
                  onClick={() => onDrill(item)}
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
