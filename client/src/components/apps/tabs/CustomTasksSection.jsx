import { useState, useEffect, useMemo } from 'react';
import { Plus } from '../../icons';
import toast from '../../ui/Toast';
import ListLoadError from '../../ui/ListLoadError';
import { StackedCardsSkeleton } from '../../ui/TabSkeleton';
import UnsavedChangesConfirm from '../../ui/UnsavedChangesConfirm';
import useUnsavedEditors from '../../../hooks/useUnsavedEditors';
import useUserTimezone from '../../../hooks/useUserTimezone.js';
import { createCosJob } from '../../../services/apiAgents.js';
import { getProviders } from '../../../services/apiProviders.js';
import JobCard from '../../cos/JobCard';
import JobEditForm from '../../cos/JobEditForm';
import { useJobActions } from '../../cos/useJobActions';
import { useCosJobsResource } from '../../cos/useCosJobsResource';
import { ownWrite } from '../../../services/socketWriteOrigin.js';
import { filterRunnableProviders } from '../../../lib/providers/providerSelection';

// What an app task fixes: it is always an agent job scoped to this app, and starts with worktree + PR options on.
const APP_TASK_LOCKED_FIELDS = ['appId', 'type'];
const appTaskDefaults = (appId) => ({
  appId,
  type: 'agent',
  interval: 'weekly',
  taskMetadata: { useWorktree: true, openPR: true, simplify: true }
});

export default function CustomTasksSection({ appId, appName, providerCatalog, activeProviderId: inheritedActiveProviderId = '' }) {
  const timezone = useUserTimezone();
  const { jobs: tasks, dataInputCatalog, loading, error: loadError, refetch: fetchTasks, applyMutation } = useCosJobsResource(appId);
  const [showCreate, setShowCreate] = useState(false);
  // Held here so closing and reopening the create form keeps a half-written draft; cleared after a create.
  const [draft, setDraft] = useState(null);
  const { guard, report } = useUnsavedEditors();
  const [rawProviders, setRawProviders] = useState(providerCatalog || []);
  const [activeProviderId, setActiveProviderId] = useState(inheritedActiveProviderId);

  const providers = useMemo(
    () => filterRunnableProviders(rawProviders, tasks.map(job => job.providerId)),
    [rawProviders, tasks]
  );

  useEffect(() => {
    if (providerCatalog) {
      setRawProviders(providerCatalog);
      setActiveProviderId(inheritedActiveProviderId || '');
      return undefined;
    }
    let active = true;
    getProviders({ silent: true }).then(data => {
      if (!active) return;
      setRawProviders(data?.providers || []);
      setActiveProviderId(data?.activeProvider || '');
    }).catch(() => {});
    return () => { active = false; };
  }, [providerCatalog, inheritedActiveProviderId]);

  const { toggle, trigger, remove, triggering } = useJobActions({
    applyMutation, refresh: fetchTasks, noun: 'Custom task'
  });

  const handleCreate = async (payload) => {
    const created = await createCosJob(payload, ownWrite());
    if (created) toast.success('Custom task created');
    return created;
  };

  return (
    <div className="space-y-3">
      <UnsavedChangesConfirm guard={guard} question="Discard your unsaved custom task?" label="Discard unsaved custom task" onDiscard={guard.proceed} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-lg font-semibold text-white">Custom Tasks</h2>
          <p className="text-sm text-gray-500">Your own prompt + schedule, run by an agent against this app</p>
        </div>
        <button
          onClick={() => setShowCreate(v => !v)}
          className="pointer-coarse:min-h-11 flex items-center gap-1 text-sm text-port-accent hover:text-port-accent/80 transition-colors"
        >
          <Plus size={16} /> New Custom Task
        </button>
      </div>

      {showCreate && (
        <div className="bg-port-card border border-port-accent/50 rounded-lg p-4 max-w-4xl">
          <JobEditForm
            key={appId}
            mode="create"
            onDraftChange={setDraft}
            showTaskMetadata
            initialValues={appTaskDefaults(appId)}
            draft={draft?.appId === appId ? draft : null}
            onDirtyChange={dirty => report('new', dirty)}
            lockedFields={APP_TASK_LOCKED_FIELDS}
            providers={providers}
            activeProviderId={activeProviderId}
            timezone={timezone}
            dataInputCatalog={dataInputCatalog}
            onSubmit={handleCreate}
            onSaved={() => { setShowCreate(false); setDraft(null); fetchTasks(); }}
            onCancel={() => setShowCreate(false)}
          />
        </div>
      )}

      {loadError && (
        <ListLoadError what="custom tasks" error={loadError} onRetry={fetchTasks} />
      )}

      {loading ? (
        <StackedCardsSkeleton label="Loading custom tasks" cards={2} />
      ) : tasks.length === 0 ? (
        !showCreate && !loadError && (
          <div className="bg-port-card border border-port-border rounded-lg p-6 text-center text-gray-500 text-sm">
            No custom tasks yet. Create one to run a prompt on a schedule for {appName}.
          </div>
        )
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-3 items-start">
          {tasks.map(job => (
            <JobCard
              key={job.id}
              job={job}
              providers={providers}
              activeProviderId={activeProviderId}
              timezone={timezone}
              dataInputCatalog={dataInputCatalog}
              onToggle={toggle}
              onTrigger={trigger}
              onDelete={remove}
              onUpdate={fetchTasks}
              onDirtyChange={report}
              fixedAppId={appId}
              fixedType="agent"
              showTaskMetadata
              triggering={triggering.has(job.id)}
            />
          ))}
        </div>
      )}
    </div>
  );
}
