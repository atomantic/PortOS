/**
 * Creative Commission detail page (#2657) — the routed replacement for the old
 * edit Drawer.
 *
 *   /creative-commission/:id → this page (editable config + render history)
 *
 * Clicking a commission on the index no longer pops a sidebar edit form; it
 * navigates here, where the user sees EVERY render the commission has produced
 * (video/image thumbnails, newest first) alongside the editable brief/schedule/
 * generation config. The URL is the source of truth for what's open (the
 * ID-based deep-linking rule), so a render or its detail page is directly
 * shareable, bookmarkable, and reachable from ⌘K / voice / notification links.
 *
 * A run's render materializes ASYNCHRONOUSLY — the fire creates the Creative
 * Director project and returns, then the planner/render loop fills it in over
 * the following minutes. Project-change events refresh only the referenced batch.
 */

import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { useNavigate, useParams, useLocation, useSearchParams, Link } from '../lib/router/index.js';
import PageHeader from '../components/PageHeader';
import { ArrowLeft, Sparkles, Clock, Cpu, Zap, Pause, Play, Trash2 } from '../components/icons';
import PageSkeleton from '../components/ui/PageSkeleton';
import toast from '../components/ui/Toast';
import ConfirmButtonPair from '../components/ui/ConfirmButtonPair';
import ListLoadError from '../components/ui/ListLoadError';
import { useConfirmDelete } from '../hooks/useConfirmDelete';
import { useSocketResource } from '../hooks/useSocketResource';
import { timeAgo } from '../lib/formatters';
import CommissionConfigForm from '../components/creative-commission/CommissionConfigForm.jsx';
import RenderHistory from '../components/creative-commission/RenderHistory.jsx';
import { toastRunOutcome } from '../components/creative-commission/runOutcomeToast.jsx';
import { NextRunProblem } from '../components/creative-commission/RunReason.jsx';
import {
  toForm, toPayload, patchFormState, validateForm, describeOutput, describeSchedule, describeWriter,
  commissionStopCopy,
} from '../components/creative-commission/commissionForm.js';
import {
  getCommission,
  updateCommission,
  deleteCommission,
  submitCommissionFeedback,
  runCommissionNow,
  removeCommissionRun,
} from '../services/apiCreativeCommission.js';
import { getCreativeDirectorProjectsByIds } from '../services/apiCreativeDirector.js';
import { listSketches, rateSketch } from '../services/apiCreativeSketches.js';
import useRecordTitle from '../hooks/useRecordTitle.js';
import useUnsavedChangesGuard from '../hooks/useUnsavedChangesGuard';
import UnsavedChangesConfirm from '../components/ui/UnsavedChangesConfirm';
import RenderPracticeOffer from '../components/meatspace/post/RenderPracticeOffer.jsx';

const PROJECT_EVENTS = ['creative-director:project:changed'];
const COMMISSION_EVENTS = ['commission:changed'];
const SKETCH_EVENTS = ['creative-sketch:changed'];

// Once an explicit deletion is observed, an older page or delayed request must
// never reintroduce the erased sketch in this mounted history.
function mergeSketchRows(earlier, latest) {
  const byId = new Map(earlier.map(row => [row.id, row]));
  for (const row of latest) {
    if (byId.get(row.id)?.status !== 'deleted') byId.set(row.id, row);
  }
  return [...byId.values()];
}
const ACTIVE_PROJECT_STATUSES = new Set(['planning', 'rendering', 'stitching']);

// These updates change a part of the record. A read under way can hold another change, such as a used note, so read again.
const REREAD = { reconcilePending: true };

// What Save sends. Pause and Resume own `enabled`, so a save never carries it.
const editedFields = (form) => {
  const { enabled: _enabled, ...fields } = toPayload(form);
  return fields;
};
const snapshotForm = (form) => JSON.stringify(editedFields(form));

export default function CreativeCommissionDetail() {
  const { id } = useParams();
  return <CommissionDetail key={id} id={id} />;
}

function CommissionDetail({ id }) {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  // The run this page was deep-linked to (a Review Hub row carries
  // `?run=<runId>`), so the gallery can focus that render rather than whatever is
  // newest by the time the user opens it.
  const focusRunId = searchParams.get('run');
  const { data: commission, loading, error: loadError, refetch: reloadCommission, updateData: setCommission } = useSocketResource(
    () => getCommission(id, { silent: true }),
    { events: COMMISSION_EVENTS, resourceKey: `${id}:${location.key}`, matchesEvent: event => !event?.id || event.id === id },
  );
  const notFound = loadError?.status === 404;
  useRecordTitle(commission && commission.id === id ? commission.name : null);
  const [form, setForm] = useState(() => toForm({}));
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(null);
  const [running, setRunning] = useState(false);
  const configRef = useRef(null);
  const configSaveRef = useRef(null);
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();

  // Last form state the server is known to hold; a differing form is unsaved.
  const [savedSnapshot, setSavedSnapshot] = useState(null);
  const isDirty = savedSnapshot !== null && snapshotForm(form) !== savedSnapshot;

  // The set of CD projects referenced by this commission's runs. Fetch ONLY
  // those (#4148) — the batch `?ids=` filter costs one round trip sized to this
  // commission's ≤50 persisted runs rather than to the install's total project
  // count, and still returns the full non-slim payload previews compute from.
  // Re-runs when the projectId set changes (e.g. a Run Now appends a render).
  const projectIdsKey = useMemo(() => {
    const ids = (commission?.runs || []).map((r) => r.projectId).filter(Boolean);
    return [...new Set(ids)].sort().join(',');
  }, [commission]);

  const latestRunId = commission?.runs?.at(-1)?.id || '';
  const {
    data: projects,
    loading: projectsLoading,
    error: projectsError,
    refetch: refetchProjects,
  } = useSocketResource(
    () => projectIdsKey ? getCreativeDirectorProjectsByIds(projectIdsKey.split(','), { silent: true }) : [],
    {
      events: PROJECT_EVENTS,
      resourceKey: `${id}:${projectIdsKey}:${latestRunId}`,
      matchesEvent: event => projectIdsKey.split(',').includes(event?.id),
    },
  );
  const projectsById = useMemo(() => new Map((projects || []).map(project => [project.id, project])), [projects]);
  const hasActiveProject = useMemo(
    () => Array.from(projectsById.values()).some((project) => ACTIVE_PROJECT_STATUSES.has(project?.status)),
    [projectsById],
  );

  // The newest sketches of this commission in one read; an older sketch set loads its own on request.
  // A finished render is a sketch too, so rating it here and in the Ideas feed is one reaction.
  const {
    data: sketches,
    loading: sketchesLoading,
    error: sketchesError,
    refetch: refetchSketches,
    updateData: setSketches,
  } = useSocketResource(
    () => listSketches({ source: 'commission', sourceId: id, status: 'queued,running,ready,failed,kept,parked,superseded,deleted', limit: 100 }, { silent: true }),
    {
      events: SKETCH_EVENTS,
      resourceKey: `${id}:${latestRunId}`,
      enabled: !!commission?.runs?.length,
    },
  );
  const [retryingProjects, setRetryingProjects] = useState(false);
  const [retryingSketches, setRetryingSketches] = useState(false);
  const projectsReady = Array.isArray(projects) && !projectsLoading && !retryingProjects && !projectsError;
  const sketchesReady = Array.isArray(sketches) && !sketchesLoading && !retryingSketches && !sketchesError;
  const handleRetryProjects = useCallback(async () => {
    if (retryingProjects) return;
    setRetryingProjects(true);
    try {
      await refetchProjects();
    } finally {
      setRetryingProjects(false);
    }
  }, [retryingProjects, refetchProjects]);
  const handleRetrySketches = useCallback(async () => {
    if (retryingSketches) return;
    setRetryingSketches(true);
    try {
      await refetchSketches();
    } finally {
      setRetryingSketches(false);
    }
  }, [retryingSketches, refetchSketches]);

  const [olderSketches, setOlderSketches] = useState([]);
  useEffect(() => {
    const deleted = (sketches || []).filter(row => row.status === 'deleted');
    if (deleted.length) setOlderSketches(prev => mergeSketchRows(prev, deleted));
  }, [sketches]);
  const sketchesByRun = useMemo(() => {
    if (!sketches && olderSketches.length === 0) return null;
    return Map.groupBy(mergeSketchRows(olderSketches, sketches || []), (sketch) => sketch.run_id);
  }, [sketches, olderSketches]);
  const handleRateSketch = useCallback(async (sketchId, rating, note, tags) => {
    try {
      const { rating: saved, note: savedNote, rated_at, run_id: runId } = await rateSketch(sketchId, { rating: rating && (rating === 'up' ? 'good' : 'bad'), note, tags }, { silent: true });
      const apply = (rows) => (rows || []).map((row) => (row.id === sketchId ? { ...row, rating: saved, note: savedNote, rated_at } : row));
      setSketches(apply, REREAD);
      setOlderSketches(apply);
      // The steering choices are kept with the run's feedback. Taking the rating back takes them back too.
      if (tags) {
        const own = saved ? [{ runId, rating, note, tags }] : [];
        setCommission((prev) => prev && { ...prev, feedback: [...prev.feedback.filter((entry) => entry.runId !== runId), ...own] }, REREAD);
      }
      toast.success(saved ? 'Feedback saved. It steers the next run' : 'Saved');
    } catch (e) {
      toast.error(e?.message || 'Failed to save feedback');
    }
  }, [setCommission, setSketches]);

  const patchForm = useCallback((path, value) => setForm((prev) => patchFormState(prev, path, value)), []);

  // Follow the record while nothing is unsaved. Unsaved edits stay, except that a run uses up the first note:
  // take the used one out of the list the user is changing, so Save does not send it back.
  useEffect(() => {
    if (!commission || saving) return;
    const latest = toForm(commission);
    const latestSnapshot = snapshotForm(latest);
    if (latestSnapshot === savedSnapshot) return;
    if (!isDirty) {
      setForm(latest);
      setSavedSnapshot(latestSnapshot);
      return;
    }
    const latestNotes = commission.sketchSet?.notes;
    const saved = JSON.parse(savedSnapshot);
    const previousNotes = saved.sketchSet?.notes;
    if (!latestNotes || !previousNotes || latestNotes.join('\n') === previousNotes.join('\n')) return;
    const used = previousNotes.filter((note) => !latestNotes.includes(note));
    const displayedNotes = form.sketchSet.notes;
    const notes = displayedNotes === previousNotes.join('\n') ? latestNotes.join('\n')
      : displayedNotes.split('\n').filter((line) => !used.includes(line.trim())).join('\n');
    setForm((prev) => ({ ...prev, sketchSet: { ...prev.sketchSet, notes } }));
    setSavedSnapshot(JSON.stringify({ ...saved, sketchSet: { ...saved.sketchSet, notes: latestNotes } }));
  }, [commission, form, isDirty, savedSnapshot, saving]);

  const handleSave = async () => {
    const err = validateForm(form);
    if (err) { setSaveError(err); toast.error(err); return; }
    setSaveError(null);
    setSaving(true);
    const submitted = snapshotForm(form);
    try {
      const updated = await updateCommission(id, editedFields(form), { silent: true });
      setSavedSnapshot(submitted);
      setCommission((prev) => ({ ...updated, feedback: prev?.feedback ?? updated.feedback }));
      toast.success('Commission updated');
    } catch (e) {
      const message = e?.message || 'Save failed';
      setSaveError(message);
      toast.error(message);
    } finally {
      setSaving(false);
    }
  };

  const leaveGuard = useUnsavedChangesGuard(isDirty);
  useEffect(() => { if (leaveGuard.blocked) setSaveError(null); }, [leaveGuard.blocked]);
  const runBlockedReason = saving ? 'Saving changes…' : isDirty ? 'Save configuration changes before running' : null;

  const handleDelete = async () => {
    try {
      await deleteCommission(id, { silent: true });
      setSavedSnapshot(snapshotForm(form)); // Nothing is left to save.
      toast.success(commissionStopCopy(commission).deletedToast);
      navigate('/creative-commission');
    } catch (e) {
      toast.error(e?.message || 'Delete failed');
    }
  };

  // Rate/annotate a run's output — folds into the next scheduled run's directive.
  const handleRate = useCallback(async (runId, rating, note, tags = []) => {
    try {
      const updated = await submitCommissionFeedback(id, { runId, rating, note: note || '', tags }, { silent: true });
      setCommission((prev) => ({ ...updated, nextRunProblem: prev?.nextRunProblem }));
      toast.success(rating ? 'Feedback saved — it steers the next run' : 'Reaction taken back');
    } catch (e) {
      toast.error(e?.message || 'Failed to save feedback');
    }
  }, [id]);

  const handleRemoveRun = useCallback(async (runId) => {
    try {
      await removeCommissionRun(id, runId, { silent: true });
      setCommission(prev => prev ? { ...prev, runs: prev.runs.filter(run => run.id !== runId) } : prev, REREAD);
    } catch (error) {
      toast.error(error?.message || 'Could not remove run');
    }
  }, [id, setCommission]);

  // Fire immediately, outside the schedule — the "does this actually work" test.
  // Runs the same gated path as a cron tick, so a skip (autonomy off, over
  // budget) is itself the result and is toasted with its reason.
  const handleRunNow = async () => {
    if (running || runBlockedReason) return;
    setRunning(true);
    try {
      const result = await runCommissionNow(id, { silent: true });
      // Merge only the run-history fields the response is authoritative for, so a
      // concurrent optimistic local change (e.g. a Pause toggle) isn't clobbered.
      if (result?.commission?.id) {
        const fresh = result.commission;
        setCommission((prev) => (prev ? { ...prev, runs: fresh.runs, feedback: fresh.feedback } : fresh), REREAD);
      }
      toastRunOutcome(result, 'Run started — its render appears below once generation finishes');
    } catch (e) {
      toast.error(e?.message || 'Run failed');
    } finally {
      setRunning(false);
    }
  };

  const toggleEnabled = async () => {
    if (!commission) return;
    const next = !commission.enabled;
    setCommission((prev) => ({ ...prev, enabled: next }));
    try {
      await updateCommission(id, { enabled: next }, { silent: true });
      toast.success(next ? commissionStopCopy(commission).resumedToast : commissionStopCopy(commission).pausedToast);
    } catch (e) {
      setCommission((prev) => ({ ...prev, enabled: !next }));
      toast.error(e?.message || 'Update failed');
    }
  };

  if (loading && !commission) {
    return (
      <div className="max-w-6xl mx-auto">
        <PageSkeleton label="Loading commission" titleWidthClass="w-56" cards={2} sidebar={false} />
      </div>
    );
  }

  if (notFound) {
    return (
      <div className="max-w-6xl mx-auto text-center py-16">
        <p className="text-port-text mb-3">That commission no longer exists.</p>
        <Link to="/creative-commission" className="port-btn port-btn-primary gap-2">
          <ArrowLeft className="w-4 h-4" /> Back to commissions
        </Link>
      </div>
    );
  }

  // A transient load failure (network / 5xx / auth) with no cached record — offer
  // a retry rather than claiming the commission was deleted.
  if (!commission) {
    return (
      <div className="max-w-6xl mx-auto text-center py-16">
        <p className="text-port-text mb-1">Couldn’t load this commission.</p>
        <p className="text-port-text-muted text-sm mb-4">{loadError?.message || 'Please try again.'}</p>
        <div className="flex items-center justify-center gap-2">
          <button
            onClick={() => reloadCommission()}
            className="port-btn port-btn-primary gap-2"
          >
            Retry
          </button>
          <Link to="/creative-commission" className="inline-flex items-center gap-2 text-port-text-muted hover:text-port-text px-3 py-1.5 text-sm">
            <ArrowLeft className="w-4 h-4" /> Back to commissions
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="@container/commission max-w-7xl mx-auto space-y-5">
      {/* Header */}
      <div>
        <Link to="/creative-commission" className="inline-flex items-center gap-1.5 text-xs text-port-text-muted hover:text-port-accent py-1">
          <ArrowLeft className="w-3.5 h-3.5" /> Commissions
        </Link>
        <PageHeader
          className="px-0! pb-3"
          titleBlockClassName="min-w-0 wrap-anywhere"
          icon={Sparkles}
          title={commission.name}
          subtitleOnMobile
          subtitle={
            <span className="inline-flex items-center gap-2.5 flex-wrap">
              <span className={`text-[10px] uppercase px-1.5 py-0.5 rounded font-normal ${commission.enabled ? 'bg-port-success/20 text-port-success' : 'bg-port-bg text-port-text-muted'}`}>
                {commission.enabled ? 'Active' : 'Paused'}
              </span>
              <span className="text-[10px] uppercase px-1.5 py-0.5 rounded font-normal bg-port-accent/20 text-port-accent">{describeOutput(commission)}</span>
              <span className="inline-flex items-center gap-1"><Clock className="w-3 h-3" /> {describeSchedule(commission.schedule)}</span>
              <span className="inline-flex items-center gap-1" title={describeWriter(commission).title}>
                <Cpu className="w-3 h-3" /> {describeWriter(commission).label}
              </span>
              {Array.isArray(commission.runs) && commission.runs.length > 0 && (
                <span>Last run {timeAgo(commission.runs[commission.runs.length - 1].ranAt)}</span>
              )}
            </span>
          }
          actions={
            <div className="flex flex-wrap items-center gap-1">
              {(running || hasActiveProject) && <RenderPracticeOffer />}
              {/* Jump directly to the configuration even when history is much longer. */}
              <button type="button" onClick={() => configRef.current.scrollIntoView()} className="port-btn port-btn-secondary">Configure</button>
              <button
                onClick={handleRunNow}
                disabled={running || !!runBlockedReason}
                title={runBlockedReason || 'Run now (ignores schedule)'}
                aria-label={`Run commission ${commission.name} now`}
                className="port-btn port-btn-primary flex gap-1.5"
              >
                <Zap className={`w-4 h-4 ${running ? 'animate-pulse' : ''}`} /> Run now
              </button>
              <button
                onClick={toggleEnabled}
                title={commission.enabled ? commissionStopCopy(commission).pauseTitle : commissionStopCopy(commission).resumeTitle}
                aria-label={commission.enabled ? 'Pause commission' : 'Resume commission'}
                className="size-11 inline-flex items-center justify-center text-port-text-muted hover:text-port-text"
              >
                {commission.enabled ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
              </button>
              {isConfirming(commission.id) ? (
                <ConfirmButtonPair
                  prompt="Delete?"
                  ariaLabel={`Confirm delete commission ${commission.name}`}
                  onConfirm={() => confirmDelete(handleDelete)}
                  onCancel={cancelDelete}
                />
              ) : (
                <button
                  type="button"
                  onClick={() => requestDelete(commission.id)}
                  title={commissionStopCopy(commission).deleteTitle}
                  aria-label={`Delete commission ${commission.name}`}
                  className="size-11 inline-flex items-center justify-center text-port-text-muted hover:text-port-error"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
              )}
            </div>
          }
        />
        <NextRunProblem commission={commission} className="mb-2 text-sm" />
        {runBlockedReason && (
          <p role="status" className="mt-2 text-xs text-port-warning text-right">{runBlockedReason}</p>
        )}
        <UnsavedChangesConfirm
          guard={leaveGuard}
          presentation="dialog"
          label="Unsaved commission changes"
          question="You have unsaved changes to this commission."
          description={saving ? 'Saving your changes…' : saveError ? `Changes were not saved: ${saveError}` : 'Save your edits before leaving, discard them, or keep editing.'}
          confirmText="Discard and leave"
          confirmDisabled={saving}
          onDiscard={leaveGuard.proceed}
          alternateAction={<button type="button" onClick={() => configSaveRef.current?.save()} disabled={saving} className="port-btn port-btn-primary min-w-0 justify-center text-xs">Save and leave</button>}
        />
      </div>

      {/* Renders + Config — side-by-side on desktop, stacked on mobile. */}
      <div className="flex flex-col @min-[62rem]/commission:flex-row gap-6">
        {/* Renders — the headline: what this commission has actually produced. */}
        <section className="flex-1 space-y-3 min-w-0">
          <h2 className="text-base font-semibold text-port-text">{commission.sketchSet ? 'Sketches' : 'Renders'}</h2>
          {projectsError && (
            <ListLoadError
              what="render details"
              verb={projects ? 'refresh' : 'load'}
              error={projectsError}
              onRetry={handleRetryProjects}
              retrying={retryingProjects}
            />
          )}
          {sketchesError && (
            <ListLoadError
              what="sketches"
              verb={sketches ? 'refresh' : 'load'}
              error={sketchesError}
              onRetry={handleRetrySketches}
              retrying={retryingSketches}
            />
          )}
          <RenderHistory
            runs={commission.runs}
            feedback={commission.feedback}
            projectsById={projectsById}
            projectsLoading={projectsLoading || retryingProjects}
            projectsError={projectsError}
            projectsReady={projectsReady}
            focusRunId={focusRunId}
            onRate={handleRate}
            onRemoveRun={handleRemoveRun}
            sketchesByRun={sketchesByRun}
            sketchesLoading={sketchesLoading || retryingSketches}
            sketchesError={sketchesError}
            sketchesReady={sketchesReady}
            onRateSketch={handleRateSketch}
            onSketchesLoaded={(rows) => setOlderSketches((prev) => mergeSketchRows(prev, rows))}
          />
        </section>

        {/* Configuration — the editable brief/schedule/generation. */}
        <aside ref={configRef} className="scroll-mt-4 w-full @min-[62rem]/commission:w-[360px] shrink-0 space-y-3">
          <h2 className="text-base font-semibold text-port-text">Configuration</h2>
          <div className="bg-port-card border border-port-border rounded-lg p-4 max-w-none">
            <CommissionConfigForm
              form={form}
              patchForm={patchForm}
              saving={saving}
              onSave={handleSave}
              saveRef={configSaveRef}
              onValidationError={setSaveError}
              saveLabel="Save changes"
            />
          </div>
        </aside>
      </div>
    </div>
  );
}
