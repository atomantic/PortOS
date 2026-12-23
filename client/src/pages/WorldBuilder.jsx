import { useState } from 'react';
import { Link, useNavigate } from '../lib/router/index.js';
import { Boxes, Plus } from '../components/icons';
import EmptyState from '../components/EmptyState';
import PageHeader from '../components/PageHeader';
import PageLayout from '../components/PageLayout';
import FormField from '../components/ui/FormField';
import ListLoadError from '../components/ui/ListLoadError';
import PageSkeleton from '../components/ui/PageSkeleton';
import { inputCls, labelCls } from '../components/musicVideo/blender/blenderStyles.js';
import useAsyncAction from '../hooks/useAsyncAction';
import { useSocketResource } from '../hooks/useSocketResource';
import { timeAgo } from '../lib/formatters';
import { WORLD_BUILDER_TABS, WORLD_PROJECT_EVENTS, worldProjectPath } from '../lib/worldBuilder.js';
import { createWorldProject, listWorldProjects } from '../services/apiWorldBuilder.js';

/** World Builder projects (`/world-builder`). `openTab` is the tab each project's link opens. */
export default function WorldBuilder({ openTab }) {
  const navigate = useNavigate();
  const { data: projects, error, loading, refetch } = useSocketResource(
    ({ signal }) => listWorldProjects({ silent: true, signal }), { events: WORLD_PROJECT_EVENTS });
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [create, creating] = useAsyncAction(async () => {
    const project = await createWorldProject({ name: name.trim(), description: description.trim() }, { silent: true });
    navigate(worldProjectPath(project.id, openTab));
  }, { errorMessage: 'Could not create the project' });
  const tabLabel = WORLD_BUILDER_TABS.find((tab) => tab.id === openTab)?.label;

  return (
    <PageLayout header={<PageHeader icon={Boxes} title="World Builder" subtitle="Projects for 3D environments, props and characters made in Blender." />}
      bodyClassName="@container space-y-5 overflow-auto p-4 md:p-6">
      <form aria-label="New World Project" className="grid min-w-0 grid-cols-1 gap-3 rounded-xl border border-port-border bg-port-card p-4 @2xl:grid-cols-[minmax(0,16rem)_minmax(0,1fr)_auto] @2xl:items-end"
        onSubmit={(event) => { event.preventDefault(); if (name.trim() && !creating) create(); }}>
        <FormField label="Name" className="min-w-0" labelClassName={labelCls}>
          <input value={name} maxLength={120} disabled={creating} onChange={(event) => setName(event.target.value)} className={inputCls} />
        </FormField>
        <FormField label="Description (optional)" className="min-w-0" labelClassName={labelCls}>
          <input value={description} maxLength={2000} disabled={creating} onChange={(event) => setDescription(event.target.value)} className={inputCls} />
        </FormField>
        <button type="submit" className="port-btn port-btn-primary" disabled={!name.trim() || creating}>
          <Plus size={16} aria-hidden="true" /> {creating ? 'Creating…' : 'Create project'}
        </button>
      </form>
      {tabLabel && projects?.length > 0 && <p className="text-sm text-port-text-muted">Choose a project to open its {tabLabel} tab.</p>}
      {error && <ListLoadError what={projects ? 'the latest projects. The list may be out of date' : 'your World Projects'} error={error} onRetry={refetch} />}
      {loading && !projects && <PageSkeleton header="none" label="Loading World Projects" cards={3} sidebar={false} />}
      {projects?.length === 0 && (
        <EmptyState icon={Boxes} title="No World Projects yet" message="Name a project above to start. You can then link a universe or mood board for its style." />
      )}
      {projects?.length > 0 && (
        <ul aria-label="World Projects" className="space-y-2">
          {projects.map((project) => (
            <li key={project.id}>
              <Link to={worldProjectPath(project.id, openTab)} className="block min-w-0 rounded-lg border border-port-border bg-port-card p-3 hover:border-port-accent">
                <span className="block break-words font-medium text-port-text">{project.name}</span>
                {project.description && <span className="mt-0.5 line-clamp-2 text-sm text-port-text-muted">{project.description}</span>}
                <span className="mt-1 block text-xs text-port-text-muted">Changed {timeAgo(project.updatedAt)}</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </PageLayout>
  );
}
