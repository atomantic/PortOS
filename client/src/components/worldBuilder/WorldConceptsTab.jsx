import { useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { Bone, Box, Plus, Search, Trash2 } from '../icons';
import IngredientPicker from '../IngredientPicker';
import RoleProblem from './RoleProblem';
import WorldConceptDesign from './WorldConceptDesign';
import FormField from '../ui/FormField';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import useAsyncAction from '../../hooks/useAsyncAction';
import { useSocketResource } from '../../hooks/useSocketResource';
import { detailTabPath, libraryForType } from '../../lib/creativeLibraries';
import { runRoleProblem } from '../../lib/worldBuilder.js';
import { createCatalogIngredient } from '../../services/apiCatalog';
import { listBlenderModelSummaries } from '../../services/apiBlenderModels.js';
import { addWorldConcept, buildAllWorldConcepts, removeWorldConcept, setWorldConceptModel, startWorldRun, updateWorldConcept } from '../../services/apiWorldBuilder.js';

const TYPES = ['character', 'object', 'place'];
const MAP_LABELS = { depth: 'depth', normals: 'normals', mask: 'mask' };
const BLENDER_EVENTS = ['blender-model:changed'];

// What the item's 3D tab holds so far, in a few words.
function readiness(item) {
  const parts = [item.views.length ? `${item.views.join(', ')} view${item.views.length > 1 ? 's' : ''}` : 'no pictures yet'];
  const maps = Object.entries(item.passingMaps).filter(([, n]) => n > 0).map(([type, n]) => `${n} ${MAP_LABELS[type]}`);
  if (maps.length) parts.push(`maps: ${maps.join(', ')}`);
  if (item.models) parts.push(`${item.models} model${item.models > 1 ? 's' : ''}${item.staleModels ? ` (${item.staleModels} out of date)` : ''}`);
  parts.push(item.dimensions ? 'size set' : 'no measured size');
  return parts.join(' · ');
}

// Stacked, the actions share the full width under the item; beside it once the list is wide enough.
const ACTION = 'grow px-2 text-xs @3xl:grow-0 @3xl:px-3';
// Phones drop the action icons so every action fits on one line.
const ACTION_ICON = 'hidden @md:block';

function ConceptRow({ concept, busy, building, buildBlocker, rigBlocker, published, onLeaveOut, onBuild, onRig, onUseModel, onRemove }) {
  // `building` is null or the build or rig run on it: `{ kind, status }`, status 'queued' or 'running'.
  const [confirming, setConfirming] = useState(false);
  const { item } = concept;
  const library = libraryForType(concept.type);
  if (!item) {
    return (
      <li className="flex flex-wrap items-center justify-between gap-2 rounded border border-port-border p-2">
        <p className="text-sm text-port-warning">This {library?.singular || 'item'} was deleted from the catalog.</p>
        <button type="button" className="port-btn port-btn-secondary text-xs" disabled={busy} onClick={onRemove}>Remove from world</button>
      </li>
    );
  }
  const itemPath = detailTabPath(library, item.id, '3d');
  const noPictures = item.views.length === 0;
  const held = busy || Boolean(building) || noPictures;
  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-3 rounded border border-port-border p-2 @3xl:flex @3xl:items-center">
      {item.imageKey
        ? <img src={`/data/images/${encodeURIComponent(item.imageKey)}`} alt="" className="h-14 w-14 shrink-0 rounded object-cover" loading="lazy" />
        : <div className="h-14 w-14 shrink-0 rounded bg-port-bg" aria-hidden="true" />}
      <div className="min-w-0 flex-1">
        <Link to={itemPath} className="break-words text-sm font-medium text-port-text hover:underline">{item.name}</Link>
        <p className="text-xs text-port-text-muted">{library?.singular} · {readiness(item)}{concept.rigActions?.length ? ` · rigged: ${concept.rigActions.join(', ')}` : ''}</p>
        {concept.blenderModelId && (
          <Link to={`/3d/blender/${encodeURIComponent(concept.blenderModelId)}`} className="text-xs text-port-accent hover:underline">Open its Blender model</Link>
        )}
        {published.length > 0 && (
          <select value="" disabled={busy || Boolean(building)} aria-label={`Use an existing 3D model for ${item.name}`}
            className="mt-1 block w-full rounded border border-port-border bg-port-bg px-2 py-1 text-xs pointer-coarse:min-h-11 @3xl:w-auto @3xl:max-w-full text-port-text"
            onChange={(event) => { if (event.target.value) onUseModel(event.target.value); }}>
            <option value="">Use an existing 3D model…</option>
            {published.filter((model) => model.id !== concept.blenderModelId).map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}
          </select>
        )}
      </div>
      <div className="col-span-2 flex flex-wrap items-center gap-1">
        {noPictures && <Link to={itemPath} className="w-full text-xs text-port-accent hover:underline @3xl:w-auto">Add a picture on its 3D tab first</Link>}
        <button type="button" disabled={held || Boolean(buildBlocker)} onClick={onBuild} title={buildBlocker || 'Makes a Blender model from the item\'s pictures and saves it on the item'}
          className={`port-btn port-btn-secondary ${ACTION}`}>
          <Box size={12} className={ACTION_ICON} aria-hidden="true" />{building?.kind === 'build' ? (building.status === 'queued' ? 'Queued' : 'Building') : item.models ? 'Rebuild model' : 'Build model'}
        </button>
        {concept.type !== 'place' && concept.blenderModelId && item.models > 0 && (
          <button type="button" disabled={held || Boolean(rigBlocker)} onClick={onRig}
            title={rigBlocker || 'Gives the model joints and the actions scenes use, then builds and checks it again'}
            className={`port-btn port-btn-secondary ${ACTION}`}>
            <Bone size={12} className={ACTION_ICON} aria-hidden="true" />{building?.kind === 'rig' ? (building.status === 'queued' ? 'Queued' : 'Rigging') : concept.rigActions?.length ? 'Rig again' : 'Rig'}
          </button>
        )}
        <label className="flex items-center gap-1.5 text-xs text-port-text-muted pointer-coarse:min-h-11">
          <input type="checkbox" className="accent-port-accent" checked={!concept.approved} disabled={busy} onChange={(event) => onLeaveOut(event.target.checked)} />
          Leave out of Build all
        </label>
        {confirming
          ? <InlineConfirmRow className="w-full @3xl:w-auto" question="Remove from this world?" confirmText="Remove" confirmDisabled={busy} onConfirm={onRemove} onCancel={() => setConfirming(false)} />
          : <button type="button" aria-label={`Remove ${item.name} from this world`} title="Remove from this world" disabled={busy} onClick={() => setConfirming(true)}
              className="port-btn port-btn-secondary ml-auto min-w-11 pointer-fine:sm:min-w-0 pointer-coarse:min-h-11 pointer-coarse:min-w-11 p-1.5"><Trash2 size={14} aria-hidden="true" /></button>}
      </div>
    </li>
  );
}

/**
 * The world's concepts (#25638): Casting, Objects and Environments items. Their
 * views, maps, size and model are made on each item's 3D tab; here they are
 * linked, designed by the concept agent (#25619), built into a Blender model by
 * the modeler (#25620), one at a time or all together, or unlinked.
 */
export default function WorldConceptsTab({ project, brief, setBrief, onSaved }) {
  const [type, setType] = useState('character');
  const [picking, setPicking] = useState(false);
  const [name, setName] = useState('');
  const items = Array.isArray(project.conceptItems) ? project.conceptItems : [];
  const buildState = new Map((project.runs || []).filter((r) => (r.kind === 'build' || r.kind === 'rig') && (r.status === 'running' || r.status === 'queued'))
    .map((r) => [r.target?.catalogId, { kind: r.kind, status: r.status }]));
  const [buildAllResult, setBuildAllResult] = useState(null);
  const toolBlocker = project.tool?.ready ? null : 'Blender cannot build models on this computer yet. The note at the top says why.';
  const roleBlockers = { build: runRoleProblem(project, 'build'), rig: runRoleProblem(project, 'rig') };
  const buildBlocker = toolBlocker || roleBlockers.build;
  const rigBlocker = toolBlocker || roleBlockers.rig;
  const canRig = items.some((c) => c.type !== 'place' && c.blenderModelId && c.item?.models > 0);
  const library = libraryForType(type);
  // Published Blender models (Create > 3D, other worlds) a concept can use instead of building one.
  const blenderModels = useSocketResource(({ signal }) => listBlenderModelSummaries({ silent: true, signal }), { events: BLENDER_EVENTS });
  const published = (blenderModels.data?.models || []).filter((model) => model.status === 'published');

  const [run, busy] = useAsyncAction(async (call) => onSaved(await call()), { errorMessage: 'Could not complete that' });
  const link = (catalogId) => run(() => addWorldConcept(project.id, catalogId, { silent: true }));
  const create = () => run(async () => {
    const created = await createCatalogIngredient({ type, name: name.trim(), tags: [], payload: {} }, { silent: true });
    setName('');
    return addWorldConcept(project.id, created.id, { silent: true });
  });

  return (
    <div className="max-w-4xl min-w-0 space-y-4">
      <div role="group" aria-label="Kind of item" className="flex flex-wrap gap-1">
        {TYPES.map((t) => (
          <button key={t} type="button" aria-pressed={type === t} onClick={() => setType(t)}
            className={`port-btn ${type === t ? 'port-btn-tint' : 'port-btn-secondary'} text-xs`}>{libraryForType(t).label}</button>
        ))}
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={() => setPicking(true)}>
          <Search size={14} aria-hidden="true" /> Add from {library.label}
        </button>
        <form className="flex min-w-0 grow items-end gap-2 sm:grow-0" onSubmit={(event) => { event.preventDefault(); if (name.trim() && !busy) create(); }}>
          <FormField label={`New ${library.singular}`} className="min-w-0 grow" labelClassName="block text-xs text-port-text-muted mb-1">
            <input value={name} maxLength={120} onChange={(event) => setName(event.target.value)} placeholder="Name"
              className="w-full rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm text-port-text pointer-coarse:min-h-11" />
          </FormField>
          <button type="submit" className="port-btn port-btn-primary" disabled={busy || !name.trim()}>
            <Plus size={14} aria-hidden="true" /> Create
          </button>
        </form>
      </div>
      <WorldConceptDesign project={project} brief={brief} setBrief={setBrief} onSaved={onSaved} />
      {items.length === 0
        ? <p className="text-sm text-port-text-muted">Nothing here yet. Add cast, objects and environments from the catalog, or create new ones. Each one gets its pictures, maps, size and 3D model on its own 3D tab.</p>
        : (
          <>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className="port-btn port-btn-primary" disabled={busy || Boolean(buildBlocker)}
              title={buildBlocker || 'Builds a model for every item that has no up-to-date one, except those left out'}
              onClick={() => run(async () => {
                const { buildAll, ...next } = await buildAllWorldConcepts(project.id, {}, { silent: true });
                setBuildAllResult(buildAll);
                return next;
              })}>
              <Box size={14} aria-hidden="true" /> Build all
            </button>
            {buildAllResult && (
              <p role="status" className="text-xs text-port-text-muted">
                {buildAllResult.started ? `Started ${buildAllResult.started}.` : 'Nothing to build.'}
                {buildAllResult.skipped.length > 0 && ` Skipped: ${buildAllResult.skipped.map((s) => `${s.name} (${s.reason})`).join(', ')}.`}
              </p>
            )}
          </div>
          <details className="text-xs text-port-text-muted">
            <summary className="cursor-pointer pointer-coarse:min-h-11 content-center">Builds run AI-written Python on this computer with your permissions. Build only items you trust.</summary>
            Build model has an AI write a Python script from the item's pictures, and Rig has it add joints and actions. PortOS then runs that script in Blender on this computer with your permissions. The AI is asked not to touch files or the network, but nothing stops it, so build only items whose pictures and text you trust.
          </details>
          {[...new Set([roleBlockers.build, canRig && roleBlockers.rig].filter(Boolean))].map((reason) => <RoleProblem key={reason} projectId={project.id} reason={reason} />)}
          <ul className="@container space-y-2" aria-label="Concepts">
            {items.map((concept) => (
              <ConceptRow key={concept.catalogId} concept={concept} busy={busy} building={buildState.get(concept.catalogId) || null} buildBlocker={buildBlocker} rigBlocker={rigBlocker}
                onLeaveOut={(leftOut) => run(() => updateWorldConcept(project.id, concept.catalogId, { approved: !leftOut }, { silent: true }))}
                onBuild={() => run(() => startWorldRun(project.id, { kind: 'build', target: { type: 'concept', catalogId: concept.catalogId } }, { silent: true }))}
                onRig={() => run(() => startWorldRun(project.id, { kind: 'rig', target: { type: 'concept', catalogId: concept.catalogId } }, { silent: true }))}
                published={published}
                onUseModel={(blenderModelId) => run(() => setWorldConceptModel(project.id, concept.catalogId, blenderModelId, { silent: true }))}
                onRemove={() => run(() => removeWorldConcept(project.id, concept.catalogId, { silent: true }))} />
            ))}
          </ul>
          </>
        )}
      <IngredientPicker open={picking} type={type} excludeIds={items.flatMap((c) => [c.catalogId, c.item?.id]).filter(Boolean)}
        onClose={() => setPicking(false)} onSelect={(ingredient) => { setPicking(false); link(ingredient.id); }} />
    </div>
  );
}
