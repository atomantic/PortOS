import { useCallback, useEffect, useId, useState } from 'react';
import { Box, RefreshCw } from '../../icons';
import toast from '../../ui/Toast';
import ListLoadError from '../../ui/ListLoadError.jsx';
import MediaImage from '../../MediaImage.jsx';
import useListResource from '../../../hooks/useListResource.js';
import { Link } from '../../../lib/router/index.js';
import { listBlenderModelSummaries } from '../../../services/apiBlenderModels.js';
import { listImageTo3dModelSummaries } from '../../../services/apiImageTo3d.js';
import { listThreejsModelSummaries } from '../../../services/apiThreejsModels.js';
import { useFilmApi } from './FilmApiContext.jsx';
import { buttonCls, inputCls, labelCls } from './blenderStyles.js';

const sourceKey = item => JSON.stringify([item.kind, item.id, item.mediaKey || null]);
const asList = (answer) => (Array.isArray(answer) ? answer : Array.isArray(answer?.items) ? answer.items : []);

/**
 * 3D models the film holds under src/models/, plus the picker that copies one in from the
 * image-to-3D, Three.js, Blender and Cast/avatar libraries. A copy is a snapshot: a newer
 * library asset only offers "Update copy", and nothing updates by itself.
 */
export default function BlenderModelsPanel({ projectId, onChanged }) {
  const api = useFilmApi();
  const [picking, setPicking] = useState(false);
  const [library, setLibrary] = useState({ state: 'idle', items: [] });
  const [busy, setBusy] = useState(null);
  const [snippet, setSnippet] = useState(null);
  const [filter, setFilter] = useState('');
  const filterId = useId();

  const fetchModels = useCallback(
    () => api.listMusicVideoBlenderModels(projectId, { silent: true }).then((answer) => answer?.models || []),
    [api, projectId],
  );
  const { items: models, state: modelsState, error: modelsError, retry: refresh } = useListResource(fetchModels, { retainOnRetry: true });

  useEffect(() => {
    if (!picking) return undefined;
    let active = true;
    setLibrary({ state: 'loading', items: [] });
    setFilter('');
    Promise.allSettled([listImageTo3dModelSummaries({ silent: true }), listThreejsModelSummaries({ silent: true }),
      api.listMusicVideoBlenderCatalogModels(projectId, { silent: true }), listBlenderModelSummaries({ silent: true })])
      .then(([meshes, scenes, cast, blender]) => {
        if (!active) return;
        const items = [
          ...asList(meshes.value).filter((model) => model.status === 'ready').map((model) => ({ kind: 'image-to-3d', id: model.id, name: model.name, image: model.sourceImage?.path, detail: model.retarget?.status === 'ready' ? 'animated GLB' : model.rig?.status === 'ready' ? 'rigged GLB' : 'mesh GLB' })),
          ...asList(scenes.value).filter((model) => model.hasSpec).map((model) => ({ kind: 'threejs', id: model.id, name: model.name, image: model.sourceImage?.path, detail: 'Three.js module' })),
          ...asList(cast.value?.items),
          // A rebuild reports `building`, but the published build stays copyable.
          ...asList(blender.value?.models).map((model) => ({ kind: 'blender-model', id: model.id, name: model.name, detail: 'Blender model',
            ...(model.publishedBuildId ? {} : { available: false, publishPath: `/3d/blender/${encodeURIComponent(model.id)}` }) })),
        ];
        const errors = [
          ...(meshes.status === 'rejected' ? ['Image-to-3D models could not be loaded.'] : []),
          ...(scenes.status === 'rejected' ? ['Three.js models could not be loaded.'] : []),
          ...(cast.status === 'rejected' ? ['Cast and humanoid models could not be loaded.'] : cast.value?.errors || []),
          ...(blender.status === 'rejected' ? ['Blender models could not be loaded.'] : []),
        ];
        setLibrary({ state: 'ready', items, message: errors.join(' ') });
      })
      .catch((error) => { if (active) setLibrary({ state: 'error', items: [], message: error?.message }); });
    return () => { active = false; };
  }, [picking, api, projectId]);

  const run = async (key, call) => {
    setBusy(key);
    try {
      const answer = await call();
      setSnippet(answer.snippet);
      refresh();
      onChanged?.();
      return true;
    } catch (error) {
      toast.error(error?.message || 'Could not copy the model');
      return false;
    } finally {
      setBusy(null);
    }
  };
  const add = async (item) => {
    if (await run(sourceKey(item), () => api.addMusicVideoBlenderModel(projectId, {
      kind: item.kind, id: item.id,
      ...(item.mediaKey ? { mediaKey: item.mediaKey } : {}),
      ...(item.sha256 ? { expectedSha256: item.sha256 } : {}),
    }, { silent: true }))) setPicking(false);
  };

  const needle = filter.trim().toLowerCase();
  const shown = needle ? library.items.filter((item) => String(item.name || '').toLowerCase().includes(needle)) : library.items;

  return (
    <div className="min-w-0 space-y-1.5" aria-label="3D models">
      <div className="flex min-w-0 items-center gap-1.5">
        <span className="min-w-0 flex-1 text-xs font-medium">3D models</span>
        <button type="button" className={buttonCls} aria-expanded={picking} onClick={() => setPicking((open) => !open)}>
          <Box size={14} aria-hidden="true" /> Add 3D model
        </button>
      </div>
      {modelsState === 'error' && <ListLoadError what="the film's 3D models" error={modelsError} onRetry={refresh} />}
      {picking && (
        <div className="min-w-0 rounded border border-port-border p-1.5">
          {library.state === 'loading' && <p role="status" className="text-xs text-port-text-muted">Loading the 3D library…</p>}
          {library.state === 'error' && <p role="alert" className="text-xs text-port-error">Could not load the library{library.message ? `: ${library.message}` : ''}</p>}
          {library.state === 'ready' && library.message && <p role="status" className="text-xs text-port-warning">{library.message}</p>}
          {library.state === 'ready' && library.items.length === 0 && <p className="text-xs text-port-text-muted">No finished library models yet.</p>}
          {library.state === 'ready' && library.items.length > 0 && (
            <div className="mb-1">
              <label htmlFor={filterId} className={labelCls}>Filter by name</label>
              <input id={filterId} type="search" className={inputCls} value={filter} onChange={(event) => setFilter(event.target.value)} />
            </div>
          )}
          {library.items.length > 0 && shown.length === 0 && <p role="status" className="text-xs text-port-text-muted">No models match that name.</p>}
          <ul aria-label="Library models" className="max-h-72 divide-y divide-port-border overflow-y-auto">
            {shown.map((item) => (
              <li key={sourceKey(item)} className="flex min-w-0 items-center gap-2 py-1">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded border border-port-border bg-port-bg text-port-text-muted">
                  {item.image
                    ? <MediaImage thumbnail src={item.image} alt="" loading="lazy" className="h-full w-full object-cover" />
                    : <Box size={18} aria-hidden="true" />}
                </span>
                <span className="min-w-0 flex-1 break-words text-xs">{item.name} <span className="text-port-text-muted">· {item.detail}</span>
                  {item.unavailableReason && <span className="block text-port-warning">{item.unavailableReason}</span>}
                  {item.publishPath &&<Link to={item.publishPath} className="block w-fit py-1 text-port-accent hover:underline">Publish it first</Link>}
                </span>
                <button type="button" className={`${buttonCls} shrink-0`} disabled={busy !== null || item.available === false} onClick={() => add(item)}>
                  {busy === sourceKey(item) ? 'Copying…' : item.available === false ? 'Unavailable' : 'Add'}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {models.length > 0 && (
        <ul aria-label="Models in this film" className="min-w-0 divide-y divide-port-border rounded border border-port-border">
          {models.map((model) => (
            <li key={model.slug} className="flex min-w-0 items-center gap-2 px-2 py-1.5">
              <span className="min-w-0 flex-1 break-all font-mono text-xs">{model.slug}
                {model.sourceProblem && (
                  <span className="block break-words font-sans text-[11px] text-port-warning">
                    {model.sourceProblem === 'missing' ? 'source missing' : 'source cannot be used'}: {model.sourceProblemMessage}
                  </span>
                )}
              </span>
              {model.updateAvailable && (
                <button type="button" className={`${buttonCls} shrink-0`} disabled={busy !== null} onClick={() => run(`update:${model.slug}`, () => api.updateMusicVideoBlenderModel(projectId, model.slug, { silent: true }))}>
                  <RefreshCw size={14} aria-hidden="true" /> {busy === `update:${model.slug}` ? 'Updating…' : 'Update copy'}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {snippet && <pre aria-label="Snippet to load the model" className="min-w-0 overflow-x-auto rounded border border-port-border bg-port-bg p-2 font-mono text-[11px]">{snippet}</pre>}
    </div>
  );
}
