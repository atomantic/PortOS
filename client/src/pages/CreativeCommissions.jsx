/**
 * Creative Commissions page — the Ideas feed, and below it the Autonomous Creation Engine index (#2657).
 *
 * The feed (`components/ideas/IdeaFeed.jsx`) shows everything PortOS made for the user, from any source.
 * A Creative Commission is a standing, recurring creative brief the server fires
 * on a schedule through the Creative Director directive pipeline. This page lists
 * every commission and hosts the deep-linked create Drawer:
 *   /creative-commission        → index (feed and list); `?sketch=<id>` opens one idea
 *   /creative-commission/new    → preset chooser or preset configuration
 *   /creative-commission/:id     → routed detail page (CreativeCommissionDetail.jsx)
 *
 * EDITING a commission is no longer a sidebar drawer — clicking a card navigates
 * to the routed detail page, which shows the render history + editable config.
 * The URL is the source of truth for what's open, per the ID-based deep-linking
 * rule. Mutations update local state directly (no full refetch).
 */

import { useMemo, useRef, useState, useCallback } from 'react';
import { Link, useNavigate, useLocation } from '../lib/router/index.js';
import { CalendarClock, Plus, Sparkles, Trash2, Clock, Cpu, Pause, Play, Zap, Images } from '../components/icons';
import PageHeader from '../components/PageHeader';
import PageSkeleton from '../components/ui/PageSkeleton';
import ListLoadError from '../components/ui/ListLoadError';
import useListResource from '../hooks/useListResource';
import { useSocketEvent } from '../hooks/useSocketEvent';
import EmptyState from '../components/EmptyState';
import IdeaFeed from '../components/ideas/IdeaFeed';
import toast from '../components/ui/Toast';
import Drawer from '../components/Drawer';
import ConfirmButtonPair from '../components/ui/ConfirmButtonPair';
import { timeAgo } from '../lib/formatters';
import { useConfirmDelete } from '../hooks/useConfirmDelete';
import useUnsavedChangesGuard from '../hooks/useUnsavedChangesGuard';
import UnsavedChangesConfirm from '../components/ui/UnsavedChangesConfirm';
import CommissionConfigForm from '../components/creative-commission/CommissionConfigForm.jsx';
import { toastRunOutcome } from '../components/creative-commission/runOutcomeToast.jsx';
import { PROJECT_STATE } from '../components/creative-commission/RenderHistory.jsx';
import RunReason, { NextRunProblem } from '../components/creative-commission/RunReason.jsx';
import {
  blankForm, dailySketchSetForm, toPayload, patchFormState, validateForm, describeOutput, describeSchedule, describeWriter,
  commissionStopCopy,
} from '../components/creative-commission/commissionForm.js';
import {
  listCommissions,
  createCommission,
  updateCommission,
  deleteCommission,
  runCommissionNow,
} from '../services/apiCreativeCommission.js';

const fetchCommissions = () => listCommissions({ silent: true }, { view: 'summary' });

const NEW_COMMISSION_PATH = '/creative-commission/new';
const COMMISSION_STARTERS = [
  {
    id: 'daily-sketches',
    label: 'Daily sketch set',
    description: 'Choose quantities of images, video clips, instrumental music and writing, plus writing form and tense. Starts paused.',
    icon: Images,
    makeForm: dailySketchSetForm,
  },
  {
    id: 'blank',
    label: 'Start from scratch',
    description: 'Choose an output, write your own brief, and set the schedule.',
    icon: Plus,
    makeForm: blankForm,
  },
];

const OUTCOME_STATE = {
  ...PROJECT_STATE,
  completed: PROJECT_STATE.complete,
  skipped: ['Skipped', 'text-port-warning'],
};

// What the newest run came to; a bare "Last run" only when that is unknown.
function LastOutcome({ commission }) {
  const latest = commission.runs?.at(-1);
  const outcome = commission.lastOutcome;
  if (!outcome) return latest ? `Last run ${timeAgo(latest.ranAt)}` : null;
  const [label, tone] = OUTCOME_STATE[outcome.state] || [outcome.state, ''];
  return (
    <>
      <span className={tone}>{label}</span>
      {outcome.reason && ['skipped', 'failed', 'paused', 'complete', 'completed'].includes(outcome.state) && <>: <RunReason reason={outcome.reason} /></>}
      {` · ${timeAgo(outcome.at)}`}
    </>
  );
}

function CommissionPresetPicker() {
  return (
    <div className="space-y-4">
      <p className="text-sm text-port-text-muted">Choose a preset or start with a blank commission.</p>
      <ul className="space-y-3">
        {COMMISSION_STARTERS.map(({ id, label, description, icon: Icon }) => (
          <li key={id}>
            <Link
              to={`${NEW_COMMISSION_PATH}?preset=${id}`}
              aria-labelledby={`commission-starter-${id}`}
              aria-describedby={`commission-starter-${id}-description`}
              className="flex items-start gap-3 rounded-lg border border-port-border bg-port-bg p-4 hover:border-port-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-port-accent"
            >
              <Icon className="mt-0.5 h-5 w-5 shrink-0 text-port-accent" aria-hidden="true" />
              <span className="min-w-0">
                <span id={`commission-starter-${id}`} className="block text-sm font-semibold text-port-text">{label}</span>
                <span id={`commission-starter-${id}-description`} className="mt-1 block text-sm text-port-text-muted">{description}</span>
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

function CreateCommissionForm({ makeForm, onCreated, onCancel }) {
  const [blank] = useState(makeForm);
  const [form, setForm] = useState(blank);
  const [saving, setSaving] = useState(false);
  const leaveGuard = useUnsavedChangesGuard(!saving && JSON.stringify(form) !== JSON.stringify(blank));
  const patchForm = useCallback((path, value) => setForm((prev) => patchFormState(prev, path, value)), []);

  const handleCreate = async () => {
    const err = validateForm(form);
    if (err) { toast.error(err); return; }
    setSaving(true);
    try {
      const created = await createCommission(toPayload(form), { silent: true });
      onCreated(created);
    } catch (e) {
      toast.error(e?.message || 'Save failed');
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <UnsavedChangesConfirm guard={leaveGuard} presentation="dialog" question="Discard this new commission?" onDiscard={leaveGuard.proceed} />
      <CommissionConfigForm
        form={form}
        patchForm={patchForm}
        saving={saving}
        onSave={handleCreate}
        onCancel={onCancel}
        saveLabel="Create"
        showEnabled
      />
    </>
  );
}

export default function CreativeCommissions() {
  const navigate = useNavigate();
  const location = useLocation();
  const listRef = useRef(null);
  const { items: commissions, setItems: setCommissions, state, error, retry } = useListResource(fetchCommissions, { retainOnRetry: true });
  useSocketEvent('commission:changed', retry, { reconcile: retry });
  // A row states what its newest run came to, and that run's project settles later.
  useSocketEvent('creative-director:project:changed', (event) => {
    if (commissions.some((c) => c.runs?.at(-1)?.projectId === event?.id)) retry();
  });
  // A set has no project: its ideas settle one by one.
  useSocketEvent('creative-sketch:changed', () => {
    if (commissions.some((c) => c.lastOutcome?.state === 'rendering')) retry();
  });
  const loading = state === 'loading' && commissions.length === 0;
  const [runningIds, setRunningIds] = useState(() => new Set()); // per-card "Run Now" in flight
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();

  const creating = location.pathname.replace(/\/+$/, '') === NEW_COMMISSION_PATH;
  const presetId = new URLSearchParams(location.search).get('preset');
  const starter = COMMISSION_STARTERS.find(({ id }) => id === presetId);
  const closeDrawer = useCallback(() => navigate('/creative-commission'), [navigate]);

  const onCreated = (created) => {
    toast.success(created.enabled ? 'Commission created' : 'Commission created. It is paused');
    navigate(`/creative-commission/${encodeURIComponent(created.id)}`, { replace: true });
  };

  const handleDelete = async (commission) => {
    const prev = commissions;
    setCommissions((cur) => cur.filter((c) => c.id !== commission.id));
    try {
      await deleteCommission(commission.id, { silent: true });
      toast.success(commissionStopCopy(commission).deletedToast);
    } catch (err) {
      setCommissions(prev); // rollback
      toast.error(err?.message || 'Delete failed');
    }
  };

  // Fire a commission immediately, outside its schedule — the "does this actually
  // work" test button. Runs the same gated path as a cron tick, so a skip
  // (autonomy off, over budget) is itself the test result and is toasted.
  const handleRunNow = async (commission) => {
    setRunningIds((prev) => new Set(prev).add(commission.id));
    try {
      const result = await runCommissionNow(commission.id, { silent: true });
      if (result?.commission?.id) {
        const fresh = result.commission;
        const latestRun = fresh.runs?.at(-1);
        const lastOutcome = {
          // A set answers `rendering` while its renders or tunes are still being made.
          state: result.status === 'started' ? 'planning' : result.rendering ? 'rendering' : result.status,
          reason: result.reason || result.error || null,
          at: latestRun?.ranAt,
        };
        const runs = latestRun
          ? [{
            ranAt: latestRun.ranAt ?? null,
            status: latestRun.status ?? null,
            projectId: latestRun.projectId ?? null,
          }]
          : [];
        setCommissions((prev) => prev.map((c) => (c.id === fresh.id ? { ...c, runs, lastOutcome } : c)));
      }
      toastRunOutcome(result, 'Run started — open the commission to watch the render');
    } catch (err) {
      toast.error(err?.message || 'Run failed');
    } finally {
      setRunningIds((prev) => { const next = new Set(prev); next.delete(commission.id); return next; });
    }
  };

  const toggleEnabled = async (commission) => {
    const next = !commission.enabled;
    setCommissions((prev) => prev.map((c) => (c.id === commission.id ? { ...c, enabled: next } : c)));
    try {
      await updateCommission(commission.id, { enabled: next }, { silent: true });
      toast.success(next ? commissionStopCopy(commission).resumedToast : commissionStopCopy(commission).pausedToast);
    } catch (err) {
      setCommissions((prev) => prev.map((c) => (c.id === commission.id ? { ...c, enabled: commission.enabled } : c)));
      toast.error(err?.message || 'Update failed');
    }
  };

  const sorted = useMemo(
    () => [...commissions].sort((a, b) => (a.name || '').localeCompare(b.name || '')),
    [commissions],
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <PageHeader
        icon={CalendarClock}
        title="Creative Commissions"
        subtitle="What PortOS made for you, and the standing briefs behind it"
        actions={(
          <>
            <button type="button" onClick={() => listRef.current.scrollIntoView()} className="port-btn port-btn-secondary">Your commissions</button>
            <Link
              to={NEW_COMMISSION_PATH}
              className="port-btn port-btn-primary flex gap-2"
            >
              <Plus className="w-4 h-4" /> New Commission
            </Link>
          </>
        )}
      />
      <div className="flex-1 min-h-0 overflow-auto p-4">
        <IdeaFeed empty={(
          <p className="rounded-lg border border-dashed border-port-border px-4 py-12 text-center text-port-text-muted">
            The pictures, clips, tunes and texts PortOS makes for you appear here.{' '}
            <Link to={`${NEW_COMMISSION_PATH}?preset=daily-sketches`} className="text-port-accent hover:underline">Start a daily sketch set</Link>
          </p>
        )} />
        <h2 ref={listRef} className="mb-3 mt-12 scroll-mt-4 text-lg font-semibold text-port-text">Your commissions</h2>
        {loading ? (
          <PageSkeleton header="none" label="Loading commissions" cards={3} sidebar={false} />
        ) : state === 'error' ? (
          <ListLoadError what="commissions" error={error} onRetry={retry} />
        ) : sorted.length === 0 ? (
          <EmptyState
            icon={Sparkles}
            title="No commissions yet"
            headingLevel={3}
            message="Create a standing brief like “every night at 2am, make me something surreal” and it runs unattended."
            actionTo={NEW_COMMISSION_PATH}
            actionLabel="Create your first commission"
          />
        ) : (
          <div className="space-y-2">
            {sorted.map((c) => (
              <div
                key={c.id}
                className="flex flex-wrap items-center gap-x-3 gap-y-1 bg-port-card border border-port-border rounded-lg p-3 hover:border-port-accent/50 transition-colors"
              >
                <button
                  type="button"
                  className="flex-1 text-left min-w-0"
                  onClick={() => navigate(`/creative-commission/${encodeURIComponent(c.id)}`)}
                >
                  <div className="text-port-text font-medium break-words">{c.name}</div>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 mt-1">
                    <span className={`text-[10px] uppercase px-1.5 py-0.5 rounded ${c.enabled ? 'bg-port-success/20 text-port-success' : 'bg-port-border text-port-text-muted'}`}>
                      {c.enabled ? 'Active' : 'Paused'}
                    </span>
                    <span className="text-[10px] uppercase px-1.5 py-0.5 rounded bg-port-accent/20 text-port-accent">{describeOutput(c)}</span>
                  </div>
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-1 text-xs text-port-text-muted">
                    <span className="flex items-center gap-1"><Clock className="w-3 h-3" /> {describeSchedule(c.schedule)}</span>
                    <span className="flex items-center gap-1" title={describeWriter(c).title}>
                      <Cpu className="w-3 h-3" /> {describeWriter(c).label}
                    </span>
                  </div>
                </button>
                <button
                  onClick={() => handleRunNow(c)}
                  disabled={runningIds.has(c.id)}
                  title="Run now (ignores schedule)"
                  aria-label={`Run commission ${c.name} now`}
                  className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-2 text-port-text-muted hover:text-port-accent disabled:opacity-50"
                >
                  <Zap className={`w-4 h-4 ${runningIds.has(c.id) ? 'animate-pulse text-port-accent' : ''}`} />
                </button>
                <button
                  onClick={() => toggleEnabled(c)}
                  title={c.enabled ? commissionStopCopy(c).pauseTitle : commissionStopCopy(c).resumeTitle}
                  aria-label={c.enabled ? 'Pause' : 'Resume'}
                  className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-2 text-port-text-muted hover:text-port-text"
                >
                  {c.enabled ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
                </button>
                {isConfirming(c.id) ? (
                  <ConfirmButtonPair
                    prompt="Delete?"
                    ariaLabel={`Confirm delete commission ${c.name}`}
                    onConfirm={() => confirmDelete(() => handleDelete(c))}
                    onCancel={cancelDelete}
                  />
                ) : (
                  <button
                    type="button"
                    onClick={() => requestDelete(c.id)}
                    title={commissionStopCopy(c).deleteTitle}
                    aria-label={`Delete commission ${c.name}`}
                    className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-2 text-port-text-muted hover:text-port-error"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                )}
                {/* Its own row, outside the button: the reason is a sentence that can hold a link. */}
                {c.runs?.length > 0 && <p className="basis-full break-words text-xs text-port-text-muted"><LastOutcome commission={c} /></p>}
                <NextRunProblem commission={c} className="basis-full text-xs" />
              </div>
            ))}
          </div>
        )}

        <Drawer
          open={creating}
          onClose={closeDrawer}
          title="New Commission"
          subtitle={starter && starter.id !== 'blank' ? starter.label : undefined}
          closeLabel="Close new commission"
          size="md"
          closeOnEsc={!starter}
          closeOnBackdrop={!starter}
        >
          {starter ? (
            <CreateCommissionForm
              key={starter.id}
              makeForm={starter.makeForm}
              onCreated={onCreated}
              onCancel={closeDrawer}
            />
          ) : <CommissionPresetPicker />}
        </Drawer>
      </div>
    </div>
  );
}
