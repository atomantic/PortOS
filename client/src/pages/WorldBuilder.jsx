import { useState } from 'react';
import { Link, useNavigate } from '../lib/router/index.js';
import { Boxes, Plus } from '../components/icons';
import EmptyState from '../components/EmptyState';
import MediaImage from '../components/MediaImage';
import PageHeader from '../components/PageHeader';
import PageLayout from '../components/PageLayout';
import FormField from '../components/ui/FormField';
import ListLoadError from '../components/ui/ListLoadError';
import PageSkeleton from '../components/ui/PageSkeleton';
import { inputCls, labelCls } from '../components/musicVideo/blender/blenderStyles.js';
import useAsyncAction from '../hooks/useAsyncAction';
import { useSocketResource } from '../hooks/useSocketResource';
import { formatCount, plural, timeAgo } from '../lib/formatters';
import { WORLD_BUILDER_TABS, WORLD_PROJECT_EVENTS, pictureUrl, worldProjectPath } from '../lib/worldBuilder.js';
import { createWorldProject, listWorldProjects } from '../services/apiWorldBuilder.js';

const listEvents = [...WORLD_PROJECT_EVENTS, 'catalog:assets-changed', 'blender-model:changed'];

function countsText({ character, object, place, models }) {
  if (!character && !object && !place) return 'Add your first item';
  return `${formatCount(character)} cast, ${plural(object, 'object')}, ${plural(place, 'place')}, ${plural(models, 'model')} ready`;
}

/** World Builder projects (`/world-builder`). `openTab` is the tab each project's link opens. */
export default function WorldBuilder({ openTab }) {
  const navigate = useNavigate();
  const { data: projects, error, loading, refetch } = useSocketResource(
    ({ signal }) => listWorldProjects({ silent: true, signal }), { events: listEvents, coalesceMs: 150 });
  const [name, setName] = useState('');
  const [create, creating] = useAsyncAction(async () => {
    const project = await createWorldProject({ name: name.trim() }, { silent: true });
    navigate(worldProjectPath(project.id, 'assets'));
  }, { errorMessage: 'Could not create the world' });
  const tabLabel = WORLD_BUILDER_TABS.find((tab) => tab.id === openTab)?.label;

  return (
    <PageLayout header={<PageHeader icon={Boxes} title="World Builder" subtitle="Turn cast, objects and places into a 3D scene." />}
      bodyClassName="@container space-y-5 overflow-auto p-4 md:p-6">
      <form aria-label="New world" className="grid min-w-0 grid-cols-1 gap-3 rounded-xl border border-port-border bg-port-card p-4 @md:grid-cols-[minmax(0,26rem)_auto] @md:items-end @md:justify-start"
        onSubmit={(event) => { event.preventDefault(); if (name.trim() && !creating) create(); }}>
        <FormField label="Name" className="min-w-0" labelClassName={labelCls}>
          <input value={name} maxLength={120} disabled={creating} onChange={(event) => setName(event.target.value)} className={`${inputCls} pointer-coarse:text-base`} />
        </FormField>
        <button type="submit" className="port-btn port-btn-primary" disabled={!name.trim() || creating}>
          <Plus size={16} aria-hidden="true" /> {creating ? 'Creating…' : 'New world'}
        </button>
      </form>
      {tabLabel && projects?.length > 0 && <p className="text-sm text-port-text-muted">Choose a world to open its {tabLabel} tab.</p>}
      {error && <ListLoadError what={projects ? 'the latest worlds. The list may be out of date' : 'your worlds'} error={error} onRetry={refetch} />}
      {loading && !projects && <PageSkeleton header="none" label="Loading World Projects" cards={3} sidebar={false} />}
      {projects?.length === 0 && (
        <EmptyState icon={Boxes} title="No worlds yet" message="Name a world above. Then add your first item." />
      )}
      {projects?.length > 0 && (
        <ul aria-label="Worlds" className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,19rem),1fr))] gap-4">
          {projects.map((project) => (
            <li key={project.id}>
              <Link to={worldProjectPath(project.id, openTab || 'assets')} className="block h-full min-w-0 overflow-hidden rounded-xl border border-port-border bg-port-card hover:border-port-accent">
                <div className={`grid aspect-[2/1] gap-0.5 bg-port-bg ${project.pictures?.length > 1 ? 'grid-cols-2' : ''} ${project.pictures?.length > 2 ? 'grid-rows-2' : ''}`}>
                  {project.pictures?.length ? project.pictures.map((key, index) => (
                    <MediaImage thumbnail key={key} src={pictureUrl(key)} alt="" loading="lazy" className={`h-full min-h-0 min-w-0 w-full object-cover ${index === 0 && project.pictures.length === 3 ? 'row-span-2' : ''}`} />
                  )) : <Boxes size={40} aria-hidden="true" className="m-auto text-port-text-muted" />}
                </div>
                <div className="space-y-1 p-4">
                  <h2 className="break-words text-lg font-semibold text-port-text">{project.name}</h2>
                  {project.counts && <p className="text-sm text-port-text">{countsText(project.counts)}</p>}
                  <p className="text-xs text-port-text-muted">Changed {timeAgo(project.updatedAt)}</p>
                </div>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </PageLayout>
  );
}
