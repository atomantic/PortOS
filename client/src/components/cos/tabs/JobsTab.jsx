import { cardRecordLabels } from '../cardRecordLabels';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Plus, RefreshCw } from '../../icons';
import CollapsibleSection from '../../ui/CollapsibleSection';
import toast from '../../ui/Toast';
import { getApps } from '../../../services/apiApps.js';
import { createCosJob } from '../../../services/apiAgents.js';
import { getProviders } from '../../../services/apiProviders.js';
import { formatCount, formatDateTime } from '../../../lib/formatters';
import { filterRunnableProviders } from '../../../lib/providers/providerSelection';
import JobCard from '../JobCard';
import JobEditForm from '../JobEditForm';
import { useJobActions } from '../useJobActions';
import useUserTimezone from '../../../hooks/useUserTimezone.js';
import ListLoadError from '../../ui/ListLoadError';
import EmptyState from '../../EmptyState';
import { StackedCardsSkeleton } from '../../ui/TabSkeleton';
import UnsavedChangesConfirm from '../../ui/UnsavedChangesConfirm';
import useUnsavedEditors from '../../../hooks/useUnsavedEditors';
import useListResource from '../../../hooks/useListResource';
import { ownWrite } from '../../../services/socketWriteOrigin.js';
import { useCosJobsResource } from '../useCosJobsResource';

const fetchApps = () => getApps({ silent: true, view: 'nav' }).then(data => data?.apps || data || []);

export default function JobsTab() {
  const timezone = useUserTimezone();
  const { jobs, stats, dataInputCatalog, loading, error: jobsError, refetch: fetchJobs, applyMutation } = useCosJobsResource();
  const { items: apps, state: appsState, error: appsError, retry: retryApps } = useListResource(fetchApps);
  const [rawProviders, setRawProviders] = useState([]);
  const [activeProviderId, setActiveProviderId] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  // Held here so closing and reopening the create form keeps a half-written draft; cleared after a create.
  const [draft, setDraft] = useState(null);
  const { guard, report } = useUnsavedEditors();

  // A failed read would otherwise hide every provider picker, leaving new and
  // edited agent jobs on the default provider with no sign anything went wrong.
  const [providersError, setProvidersError] = useState(null);
  // Retry stays clickable during a read; only the newest one may write.
  const providersRequestRef = useRef(0);
  const loadProviders = useCallback(() => {
    const request = ++providersRequestRef.current;
    const current = () => request === providersRequestRef.current;
    return getProviders({ silent: true }).then(data => {
      if (!current()) return;
      setRawProviders(data?.providers || []);
      setActiveProviderId(data?.activeProvider || '');
      setProvidersError(null);
    }).catch(err => { if (current()) setProvidersError(err); });
  }, []);
  useEffect(() => { loadProviders(); }, [loadProviders]);

  const providers = useMemo(
    () => filterRunnableProviders(rawProviders, jobs.map(job => job.providerId)),
    [rawProviders, jobs]
  );

  const { toggle, trigger, remove, triggering } = useJobActions({
    applyMutation, refresh: fetchJobs
  });

  const handleCreate = async (payload) => {
    const created = await createCosJob(payload, ownWrite());
    if (created) toast.success('Job created');
    return created;
  };

  const jobLabels = cardRecordLabels(jobs.map(job => [job.id, job.name?.trim() || job.id]));

  const { enabledJobs, disabledJobs } = useMemo(() => ({
    enabledJobs: jobs.filter(job => job.enabled),
    disabledJobs: jobs.filter(job => !job.enabled),
  }), [jobs]);
  // Disabled jobs collapse under their header while any job is enabled. null means the user has not chosen.
  const [disabledOpenChoice, setDisabledOpenChoice] = useState(null);
  const disabledOpen = disabledOpenChoice ?? enabledJobs.length === 0;
  const rootRef = useRef(null);
  const disabledSectionRef = useRef(null);
  // Moving a card between groups unmounts it and drops focus, so restore focus once the move lands.
  const focusAfterMoveRef = useRef(null);
  useEffect(() => {
    const pending = focusAfterMoveRef.current;
    if (!pending) return;
    const job = jobs.find(j => j.id === pending.id);
    if (!job) { focusAfterMoveRef.current = null; return; }
    if (Boolean(job.enabled) === pending.wasEnabled) return;
    focusAfterMoveRef.current = null;
    const card = [...(rootRef.current?.querySelectorAll('[data-job-id]') || [])].find(el => el.dataset.jobId === pending.id);
    const target = card?.querySelector('button[aria-pressed]') ?? disabledSectionRef.current?.querySelector('button');
    target?.focus();
  }, [jobs]);

  const handleToggle = (jobId) => {
    const job = jobs.find(j => j.id === jobId);
    if (job) focusAfterMoveRef.current = { id: jobId, wasEnabled: Boolean(job.enabled) };
    return toggle(jobId);
  };

  const renderJobCard = (job) => (
    <div key={job.id} data-job-id={job.id}>
      <JobCard
        fixedAppId={job.lockedFields?.includes('appId') ? job.appId : undefined}
        fixedType={job.lockedFields?.includes('type') ? job.type : undefined}
        job={job}
        recordLabel={jobLabels.get(job.id)}
        apps={apps}
        providers={providers}
        activeProviderId={activeProviderId}
        timezone={timezone}
        dataInputCatalog={dataInputCatalog}
        onToggle={handleToggle}
        onTrigger={trigger}
        triggering={triggering.has(job.id)}
        onDelete={remove}
        onUpdate={fetchJobs}
        onDirtyChange={report}
      />
    </div>
  );

  if (loading) {
    return <StackedCardsSkeleton label="Loading system tasks" showHeader cards={3} />;
  }

  return (
    <div ref={rootRef} className="space-y-6">
      <UnsavedChangesConfirm guard={guard} question="Discard your unsaved job?" label="Discard unsaved job" onDiscard={guard.proceed} />
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-lg font-semibold text-white">System Tasks</h2>
          <p className="text-sm text-gray-500 mt-1">
            Recurring system-level jobs — AI agents and shell commands
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-expanded={showCreate}
            onClick={() => setShowCreate(!showCreate)}
            className="flex items-center gap-1 text-sm text-port-accent hover:text-port-accent/80 transition-colors"
          >
            <Plus size={16} />
            New Job
          </button>
          <button
            onClick={fetchJobs}
            aria-label="Refresh jobs"
            className="port-hit-target-24 pointer-coarse:min-h-11 pointer-coarse:min-w-11 text-gray-500 hover:text-white transition-colors"
          >
            <RefreshCw size={16} />
          </button>
        </div>
      </div>

      {stats && (
        <div className="flex gap-4 text-xs text-gray-500">
          <span>{formatCount(stats.enabled)} enabled / {formatCount(stats.total)} total</span>
          <span>{formatCount(stats.totalRuns)} total runs</span>
          {stats.nextDue && (
            <span className={stats.nextDue.isDue ? 'text-port-warning' : ''}>
              Next: {stats.nextDue.jobName} ({stats.nextDue.isDue ? 'due now' : formatDateTime(stats.nextDue.nextDueAt)})
            </span>
          )}
        </div>
      )}

      {appsState === 'error' && (
        <ListLoadError what="apps for the job scope pickers" error={appsError} onRetry={retryApps} />
      )}
      {providersError && (
        <ListLoadError what="AI providers for the job provider pickers" error={providersError} onRetry={loadProviders} />
      )}

      {showCreate && (
        <div className="bg-port-card border border-port-accent/50 rounded-lg p-4">
          <JobEditForm
            mode="create"
            draft={draft}
            onDraftChange={setDraft}
            onDirtyChange={dirty => report('new', dirty)}
            showCategory
            apps={apps}
            appPickerDisabled={appsState === 'error'}
            providers={providers}
            activeProviderId={activeProviderId}
            timezone={timezone}
            dataInputCatalog={dataInputCatalog}
            submitLabel="Create Job"
            onSubmit={handleCreate}
            onSaved={() => { setShowCreate(false); setDraft(null); fetchJobs(); }}
            onCancel={() => setShowCreate(false)}
          />
        </div>
      )}

      {jobsError && <ListLoadError what="system tasks" error={jobsError} onRetry={fetchJobs} />}
      {jobs.length === 0 ? !jobsError && (
        <div className="bg-port-card border border-port-border rounded-lg">
          <EmptyState
            icon={Plus}
            headingLevel={3}
            title="No system tasks configured."
            message="System tasks let the Chief of Staff act proactively on your behalf — maintaining repositories, running health checks, processing brain ideas, and more."
            messageClassName="max-w-md"
            actionLabel="New System Task"
            onAction={() => setShowCreate(true)}
          />
        </div>
      ) : (
        <div className="space-y-2">
          {enabledJobs.map(renderJobCard)}
          {disabledJobs.length > 0 && (
            <div ref={disabledSectionRef}>
              <CollapsibleSection
                id="system-tasks-disabled"
                label={`Disabled (${formatCount(disabledJobs.length)})`}
                size="bar"
                open={disabledOpen}
                onOpenChange={setDisabledOpenChoice}
                bodyClassName="space-y-2 pt-2"
              >
                {disabledJobs.map(renderJobCard)}
              </CollapsibleSection>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
