import ScoreLink from '../music/studio/ScoreLink';
import { animationCues } from '../music/studio/scoreStarters';
import { parseJsonText } from '../../lib/parseJsonText';
import { Suspense, useCallback, useEffect, useState } from 'react';
import BrailleSpinner from '../BrailleSpinner';
import { lazyWithReload } from '../../lib/lazyWithReload';
import { Link, Navigate, useNavigate, useParams, useSearchParams } from '../../lib/router/index.js';
import { useAsyncAction } from '../../hooks/useAsyncAction';
import { useSocketResource } from '../../hooks/useSocketResource';
import { useSocketSubscription } from '../../hooks/useSocketSubscription';
import { usePagedCollection } from '../../hooks/usePagedCollection';
import { subscribeSocketEvent } from '../../hooks/useSocketEvent';
import {
  createCodeAnimationProject, getCodeAnimationProject, updateCodeAnimationProject, importCodeAnimationPackage,
  acceptCodeAnimationSource, getCodeAnimationProjectBrief, getCodeAnimationRevisionPackage, listCodeAnimationProjectHistory,
} from '../../services/apiCodeAnimation';
import { downloadBlob } from '../../lib/downloadBlob';
import { formatCount, formatBytes, timeAgo } from '../../lib/formatters';
import { ArrowLeft, Trash2, Upload } from '../icons';
import FilePickerButton from '../ui/FilePickerButton';
import Pill from '../ui/Pill';
import InfiniteScrollFooter from '../ui/InfiniteScrollFooter';
import DeleteProductionConfirm from './DeleteProductionConfirm.jsx';
import ProductionHome from './ProductionHome';
import ProductionProjectForm from './ProductionProjectForm';
import ProductionPreflight from './ProductionPreflight';
import ProductionContainment from './ProductionContainment';
import ProductionAcceptance from './ProductionAcceptance';
import ProductionStageRuns, { isStageRun } from './ProductionStageRuns';

const ProductionFilm = lazyWithReload(() => import('./ProductionFilm.jsx'));

const EVENTS = ['code-animation:changed'];
const buttonClass = 'inline-flex min-h-[44px] items-center gap-1.5 rounded border border-port-border px-3 py-2 text-sm hover:border-port-accent disabled:opacity-50';

export default function ProductionProjects() {
  const { filmId, projectId } = useParams();
  const [searchParams] = useSearchParams();
  if (filmId) return <Suspense fallback={<BrailleSpinner text="Loading film workspace" />}><ProductionFilm key={filmId} /></Suspense>;
  if (projectId || searchParams.get('new') === 'package') return <PackageProject key={projectId || 'new'} />;
  return <ProductionHome />;
}

/** One package project (a portable browser or Blender short), or the form that creates one. */
function PackageProject() {
  const { projectId = '' } = useParams();
  const navigate = useNavigate();
  const [dirty, setDirty] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const resource = useSocketResource(({ signal }) => getCodeAnimationProject(projectId, { signal, silent: true }), {
    namespace: 'code-animation', events: EVENTS, resourceKey: projectId, enabled: !!projectId,
    matchesEvent: payload => payload?.id === projectId,
  });
  const loadHistory = useCallback(({ cursor, signal }) => listCodeAnimationProjectHistory(projectId, { cursor, signal }), [projectId]);
  const history = usePagedCollection(loadHistory, { enabled: !!projectId });
  useSocketSubscription('code-animation', { onResubscribe: () => { if (projectId) history.refreshFirst(); } });
  useEffect(() => subscribeSocketEvent('code-animation:changed', payload => {
    if (projectId && payload?.id === projectId) history.refreshFirst();
  }), [projectId, history.refreshFirst]);

  const [act, busy] = useAsyncAction(async operation => operation());
  const applyProject = project => resource.updateData(project);
  const save = input => act(async () => {
    const project = projectId
      ? await updateCodeAnimationProject(projectId, input, { silent: true })
      : await createCodeAnimationProject(input, { silent: true });
    applyProject(project);
    if (!projectId) navigate(`/code-animation/production/${project.id}`);
    return project;
  });
  const importFile = event => {
    const file = event.target.files?.[0];
    if (!file) return;
    return act(async () => {
      if (file.size > 55 * 1024 * 1024) throw new Error('Package file exceeds the import size limit');
      const result = await importCodeAnimationPackage(projectId, parseJsonText(await file.text()), { silent: true });
      applyProject(result.project);
      history.setItems(previous => [{
        id: result.runId, status: 'completed', revisionId: result.revision.id,
        createdAt: result.revision.createdAt,
        data: { kind: 'package-import', executed: false, packageHash: result.revision.packageHash, totalBytes: result.revision.totalBytes },
      }, ...previous]);
    });
  };
  const download = (revisionId = null) => act(async () => {
    const data = revisionId
      ? await getCodeAnimationRevisionPackage(projectId, revisionId, { silent: true })
      : await getCodeAnimationProjectBrief(projectId, { silent: true });
    downloadBlob(JSON.stringify(data, null, 2), revisionId ? `source-${revisionId}.json` : 'animation-brief.json', 'application/json');
  });
  const project = resource.data;
  if (project?.kind === 'film') return <Navigate to={`/code-animation/production/films/${project.id}/shots`} replace />;
  const importRuns = history.items.filter(run => !isStageRun(run));
  return <div className="min-w-0 space-y-4">
    <div className="space-y-1">
      <Link to="/code-animation/production" className="inline-flex items-center gap-1 text-sm text-port-accent"><ArrowLeft size={14} aria-hidden="true" /> Productions</Link>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h2 className="min-w-0 truncate text-lg font-semibold">{projectId ? project?.title || 'Untitled package' : 'New package project'}</h2>
        <Pill size="sm" tone="muted">Package</Pill>
        {project && <span className="text-xs text-port-text-muted">{project.acceptedRevisionId ? 'Accepted source' : 'No accepted source yet'}</span>}
        {project && <button type="button" className="port-btn port-btn-danger ml-auto min-h-[44px]" disabled={busy || deleting} onClick={() => setDeleting(true)}>
          <Trash2 size={14} aria-hidden="true" /> Delete production
        </button>}
      </div>
      {project && deleting && <DeleteProductionConfirm id={projectId} title={project.title || 'Untitled package'} onCancel={() => setDeleting(false)} />}
      {!projectId && <p className="text-sm text-port-text-muted">A portable short, up to 180 seconds, rendered in the browser or Blender with contained execution.</p>}
    </div>

    {projectId && resource.loading && <p role="status">Loading production project…</p>}
    {resource.error && <div role="alert" className="space-y-2 rounded border border-port-error p-3">
      <p>{resource.error.status === 404 ? 'Production project not found' : resource.error.message}</p>
      {resource.error.status !== 404 && <button className={buttonClass} onClick={resource.refetch}>Retry project</button>}
    </div>}
    {(!projectId || project) && <div className="grid grid-cols-1 items-start gap-4 xl:grid-cols-2">
      <section aria-label="Project settings" className="min-w-0 space-y-3 rounded-xl border border-port-border bg-port-card p-4">
        <h3 className="text-base font-semibold">Settings</h3>
        <ProductionProjectForm key={projectId || 'new'} project={project} onSave={save} busy={busy} onDirtyChange={setDirty} />
      </section>
      {project && <div className="min-w-0 space-y-4">
        <section aria-label="Source" className="min-w-0 space-y-3 rounded-xl border border-port-border bg-port-card p-4">
          <h3 className="text-base font-semibold">Source</h3>
          {dirty && <p role="status" className="text-xs text-port-warning">Save settings before importing source or exporting the brief.</p>}
          <div className="flex flex-wrap gap-2">
            {project.candidateRevisionId && <button className="port-btn port-btn-primary min-h-[44px]" disabled={busy} onClick={() => act(async () => applyProject(await acceptCodeAnimationSource(projectId, project.candidateRevisionId, { silent: true })))}>Accept candidate source</button>}
            <FilePickerButton id="cap-import" accept=".json,application/json" disabled={busy || dirty} onChange={importFile} ariaLabel="Import source package as a new candidate" className={buttonClass}>
              <Upload size={14} aria-hidden="true" /> Import source package
            </FilePickerButton>
            <button className={buttonClass} disabled={busy || dirty} onClick={() => download()}>Export brief</button>
            {project.acceptedRevisionId && <button className={buttonClass} disabled={busy} onClick={() => download(project.acceptedRevisionId)}>Export accepted package</button>}
            {project.candidateRevisionId && <button className={buttonClass} disabled={busy} onClick={() => download(project.candidateRevisionId)}>Export candidate package</button>}
            {!dirty && !busy && <ScoreLink input={animationCues(project.manifest)} />}
          </div>
          <p className="text-xs text-port-text-muted">Imports never run source or install dependencies. Accepting source records your pick; it does not verify rendering, motion or sound.</p>
          <ProductionPreflight key={JSON.stringify([project.id, project.localSettings, dirty])} project={project} disabled={busy || dirty} />
        </section>
        <section aria-label="Production runs" className="min-w-0 space-y-3 rounded-xl border border-port-border bg-port-card p-4">
          <h3 className="text-base font-semibold">Runs</h3>
          <ProductionStageRuns project={project} runs={history.items.filter(isStageRun)} disabled={busy || dirty}
            onRunStarted={run => history.setItems(previous => [{ id: run.id, status: run.status, data: run, createdAt: new Date().toISOString() }, ...previous.filter(item => item.id !== run.id)])} />
          <ProductionAcceptance key={project.id} projectId={project.id} disabled={busy || dirty} onProject={applyProject} onDownloadSource={download} />
        </section>
        {importRuns.length > 0 && <details className="min-w-0 rounded-xl border border-port-border bg-port-card p-4">
          <summary className="cursor-pointer text-sm font-medium">Source imports ({formatCount(importRuns.length)})</summary>
          <ul className="mt-3 space-y-2">
            {importRuns.map(run => <li key={run.id} className="min-w-0 space-y-1 rounded border border-port-border p-3">
              <div className="flex flex-wrap justify-between gap-2 text-sm"><span>Package import · {run.status}</span><span>{timeAgo(run.createdAt)}</span></div>
              <p className="break-all text-xs text-port-text-muted">{run.data.packageHash}</p>
              <p className="text-xs text-port-text-muted">{formatBytes(run.data.totalBytes || 0)} · Source execution: {run.data.executed ? 'Recorded' : 'None'}</p>
              {run.data.error && <p role="status" className="text-xs text-port-error">{run.data.error}</p>}
              {run.revisionId && <button className={buttonClass} disabled={busy} onClick={() => download(run.revisionId)}>Export this revision</button>}
            </li>)}
          </ul>
        </details>}
        <InfiniteScrollFooter hasMore={history.hasMore} loading={history.loading} error={history.error} onLoadMore={history.loadMore} autoLoad={false} label="Load older runs" />
      </div>}
    </div>}
    {project?.manifest?.renderer?.kind === 'blender' && <ProductionContainment rendererKind="blender" />}
  </div>;
}
