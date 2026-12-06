import { cardRecordLabels } from '../cardRecordLabels';
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Plus, RefreshCw } from '../../icons';
import toast from '../../ui/Toast';
import { getApps } from '../../../services/apiApps.js';
import { getCosJobs, createCosJob } from '../../../services/apiAgents.js';
import { getProviders } from '../../../services/apiProviders.js';
import { formatCount, formatDateTime } from '../../../lib/formatters';
import { filterRunnableProviders } from '../../../lib/providers/providerSelection';
import JobCard from '../JobCard';
import JobEditForm from '../JobEditForm';
import { useJobActions } from '../useJobActions';
import useUserTimezone from '../../../hooks/useUserTimezone.js';
import ListLoadError from '../../ui/ListLoadError';
import useListResource from '../../../hooks/useListResource';
import { useSocketSubscription } from '../../../hooks/useSocketSubscription';
import { useSocketEvent } from '../../../hooks/useSocketEvent';

const fetchApps = () => getApps({ silent: true }).then(data => data?.apps || data || []);

export default function JobsTab() {
  const timezone = useUserTimezone();
  const [jobs, setJobs] = useState([]);
  const { items: apps, state: appsState, error: appsError, retry: retryApps } = useListResource(fetchApps);
  const [rawProviders, setRawProviders] = useState([]);
  const [activeProviderId, setActiveProviderId] = useState('');
  const [stats, setStats] = useState(null);
  const [loading, setLoading] = useState(true);
  const [jobsError, setJobsError] = useState(null);
  const jobsRequest = useRef(0);
  const [showCreate, setShowCreate] = useState(false);
  // Held here so closing and reopening the create form keeps a half-written draft; cleared after a create.
  const [draft, setDraft] = useState(null);
  const [dataInputCatalog, setDataInputCatalog] = useState([]);

  const fetchJobs = useCallback(async () => {
    const request = ++jobsRequest.current;
    await getCosJobs({ silent: true })
      .then((data) => {
        if (request !== jobsRequest.current) return;
        setJobs(data.jobs || []);
        setStats(data.stats || null);
        setDataInputCatalog(data.dataInputCatalog || []);
        setJobsError(null);
      })
      .catch((error) => { if (request === jobsRequest.current) setJobsError(error); })
      .finally(() => { if (request === jobsRequest.current) setLoading(false); });
  }, []);

  useEffect(() => { fetchJobs(); }, [fetchJobs]);

  // Incidents open, resolve and acknowledge server-side; refetch so the card badges stay live.
  useSocketSubscription('cos', { onResubscribe: fetchJobs });
  useSocketEvent('cos:jobs:incidents-changed', fetchJobs);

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

  const adjustStats = useCallback(({ total, enabled }) => {
    setStats(prev => prev && {
      ...prev,
      total: Math.max(0, (prev.total || 0) + total),
      enabled: Math.max(0, (prev.enabled || 0) + enabled)
    });
  }, []);
  const { toggle, trigger, remove, triggering } = useJobActions({
    jobs, setJobs, refresh: fetchJobs, onStats: adjustStats
  });

  const handleCreate = async (payload) => {
    const created = await createCosJob(payload, { silent: true });
    if (created) toast.success('Job created');
    return created;
  };

  const jobLabels = cardRecordLabels(jobs.map(job => [job.id, job.name?.trim() || job.id]));

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12 text-gray-500">
        Loading system tasks...
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-lg font-semibold text-white">System Tasks</h2>
          <p className="text-sm text-gray-500 mt-1">
            Recurring system-level jobs — AI agents and shell commands
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => setShowCreate(!showCreate)}
            className="flex items-center gap-1 text-sm text-port-accent hover:text-port-accent/80 transition-colors"
          >
            <Plus size={16} />
            New Job
          </button>
          <button
            onClick={fetchJobs}
            aria-label="Refresh jobs"
            className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 text-gray-500 hover:text-white transition-colors"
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
            initialValues={draft || undefined}
            onDraftChange={setDraft}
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
        <div className="bg-port-card border border-port-border rounded-lg p-8 text-center">
          <div className="text-gray-500 mb-3">No system tasks configured.</div>
          <p className="text-xs text-gray-600 max-w-md mx-auto">
            System tasks let the Chief of Staff act proactively on your behalf — maintaining repositories, running health checks, processing brain ideas, and more.
          </p>
        </div>
      ) : (
        <div className="space-y-2">
          {jobs.map(job => (
            <JobCard
              fixedAppId={job.portosOnly ? job.appId : undefined}
              fixedType={job.portosOnly ? 'agent' : undefined}
              key={job.id}
              job={job}
              recordLabel={jobLabels.get(job.id)}
              apps={apps}
              providers={providers}
              activeProviderId={activeProviderId}
              timezone={timezone}
              dataInputCatalog={dataInputCatalog}
              onToggle={toggle}
              onTrigger={trigger}
              triggering={triggering.has(job.id)}
              onDelete={remove}
              onUpdate={fetchJobs}
            />
          ))}
        </div>
      )}
    </div>
  );
}
