// Prepare a portrait-local Catalog modeling task and explicitly select an attached GLB on completion.

import { useRef, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { ingredientPath } from '../../lib/ingredientPath.js';
import { useSocketResource } from '../../hooks/useSocketResource.js';
import useProviderModels from '../../hooks/useProviderModels.js';
import { enabledProcessProviderFilter } from '../../lib/providers/providerTypes.js';
import { providerModeSelectionPolicy } from '../../lib/providers/providerSelection.js';
import { addCosTask } from '../../services/apiAgents.js';
import {
  attachCatalogIngredientGeneratedImage, attachCatalogExistingSurfaceMap, createCatalogIngredient, generateCatalogSurfaceMap,
  getCatalogImageHolders, getCatalogIngredientDetails,
} from '../../services/apiCatalog.js';
import { isRigMediaKey } from '../../../../server/lib/voice/riggedAvatar.js';
import { LOCAL_SURFACE_MAP_MODE, modelMedia } from '../../../../server/lib/catalog/catalogSurfaceMaps.js';
import CatalogPickerPane from '../media/CatalogPickerPane.jsx';
import ProviderModelSelector from '../ProviderModelSelector.jsx';
import toast from '../ui/Toast';
import { uploadGalleryImage } from '../../services/apiImageVideo.js';
import { makeApproximateNormalsFile } from './riggedAvatarNormals.js';
import { buildRiggedAvatarTask } from './riggedAvatarAuthoring.js';

const CATALOG_EVENTS = ['catalog:primitive-changed', 'media-jobs:changed'];
const AGENT_POLICY = providerModeSelectionPolicy('agent-harness');
const field = 'w-full min-w-0 rounded border border-port-border bg-port-bg px-2 py-2 text-sm text-port-text';
const label = 'block text-xs text-port-text-muted mb-1';
const btn = 'port-btn port-btn-secondary text-xs';
const imageUrl = (key) => `/data/images/${encodeURIComponent(key)}`;

function MapChoice({ maps, value, onChange, type, disabled, allowEmpty = false }) {
  const candidates = maps.filter((m) => m.type === type && m.check?.ok === true);
  const name = type === 'depth' ? 'Depth candidate' : 'Normal candidate';
  return (
    <div className="min-w-0 flex-1">
      <label className={label}>
        {name}
        <select className={field} value={value} onChange={(e) => onChange(e.target.value)} disabled={disabled}>
          <option value="">{allowEmpty ? 'Derive approximate normals locally in agent job' : 'Choose passing depth map'}</option>
          {candidates.map((m) => <option key={m.mediaKey} value={m.mediaKey}>{m.source?.model || m.source?.mode || 'Existing'} · {m.mediaKey}</option>)}
        </select>
      </label>
      {candidates.some((m) => m.mediaKey === value) &&
        <img loading="lazy" src={imageUrl(value)} alt={name} className="w-20 aspect-square object-contain rounded border border-port-border" />}
      {maps.some((m) => m.type === type && m.check?.ok === false) &&
        <p className="text-xs text-port-warning">Failed map checks excluded. Review candidates from the Catalog 3D tab.</p>}
    </div>
  );
}

function Authoring({ avatarFilename, disabled, onSelectRig }) {
  const [opened, setOpened] = useState(false);
  const [recordId, setRecordId] = useState('');
  const [adding, setAdding] = useState(false);
  const [newName, setNewName] = useState('');
  const [depthKey, setDepthKey] = useState('');
  const [normalKey, setNormalKey] = useState('');
  const [selectedModel, setSelectedModel] = useState('');
  const [effort, setEffort] = useState('');
  const [executionOptions, setExecutionOptions] = useState(undefined);
  const [taskId, setTaskId] = useState(null);
  const [busy, setBusy] = useState(null);
  const pending = useRef(false);
  const holders = useSocketResource(({ signal }) => getCatalogImageHolders(avatarFilename, { signal, silent: true }),
    { events: CATALOG_EVENTS, enabled: opened && Boolean(avatarFilename), resourceKey: avatarFilename });
  const records = (holders.data?.records || []).filter((r) => r.type === 'character');
  const character = records.find((r) => r.ingredientId === recordId) || records[0] || null;
  const media = useSocketResource(({ signal }) => getCatalogIngredientDetails(character?.ingredientId, { view: 'media', signal, silent: true }),
    { events: CATALOG_EVENTS, enabled: opened && Boolean(character), resourceKey: character?.ingredientId });
  const providers = useProviderModels({ filter: enabledProcessProviderFilter, allowDefault: true, withEffort: true, enabled: opened });
  const run = async (key, action) => {
    if (disabled || pending.current) return;
    pending.current = true;
    setBusy(key);
    try { await action(); }
    catch (error) { toast.error(error.message || 'Rig authoring step failed'); }
    finally { pending.current = false; setBusy(null); }
  };
  const clearSelection = (id) => {
    setRecordId(id); setDepthKey(''); setNormalKey(''); setSelectedModel(''); setTaskId(null);
  };
  const attach = async (item) => {
    if (item.type !== 'character') throw new Error('Choose a Catalog character, not another item type.');
    await attachCatalogIngredientGeneratedImage(item.id, { mediaKey: avatarFilename }, { silent: true });
    clearSelection(item.id); setAdding(false); await holders.refetch();
  };
  const selectedDepth = character?.maps?.find((m) => m.mediaKey === depthKey && m.type === 'depth' && m.check?.ok === true);
  const selectedNormal = character?.maps?.find((m) => m.mediaKey === normalKey && m.type === 'normals' && m.check?.ok === true);
  const missing = new Set((media.data?.missingMedia || []).map((m) => m.mediaKey));
  const models = modelMedia(Array.isArray(media.data?.media) ? media.data.media : [])
    .filter((m) => !missing.has(m.mediaKey) && isRigMediaKey(m.mediaKey));
  const task = character && !holders.loading && !holders.error && selectedDepth && (!normalKey || selectedNormal) && !providers.loading && !providers.error && providers.providers.some((p) => p.id === providers.selectedProviderId && p.enabled)
    ? buildRiggedAvatarTask({
      characterId: character.ingredientId, avatarFilename, depthKey, normalKey,
      provider: providers.selectedProviderId, model: providers.selectedModel, effort, executionOptions,
    }) : null;
  const blocked = disabled || Boolean(busy);
  if (!avatarFilename) return <p className="text-xs text-port-text-muted">Choose or generate a gallery portrait first to prepare a custom rig.</p>;
  return (
    <section className="space-y-3 border-t border-port-border pt-3" aria-label="Rigged avatar authoring">
      <button type="button" className={btn} disabled={blocked} onClick={() => setOpened(!opened)} aria-expanded={opened}>
        {opened ? 'Close rig authoring' : 'Make or select a rigged avatar'}
      </button>
      {opened && <>
        <p className="text-xs text-port-text-muted">Reuse your portrait, maps and 3D models from the Creative Catalog. The selected modeling agent can read these references. No image-generation service is invoked by this workflow.</p>
        {holders.loading ? <p className="text-xs text-port-text-muted">Loading linked characters…</p>
          : holders.error ? <div className="space-y-1"><p role="alert">Could not read linked characters.</p><button type="button" className={btn} onClick={holders.refetch}>Retry</button></div>
          : <>
            <label className={label}>Linked character
              <select className={field} value={character?.ingredientId || ''} disabled={blocked || !records.length} onChange={(e) => clearSelection(e.target.value)}>
                {!records.length && <option value="">No linked character</option>}
                {records.map((r) => <option key={r.ingredientId} value={r.ingredientId}>{r.name}</option>)}
              </select>
            </label>
            <button type="button" className={btn} disabled={blocked} onClick={() => setAdding(!adding)}>{adding ? 'Cancel' : 'Link or create character'}</button>
            {adding && <div className="space-y-2 rounded border border-port-border p-2">
              <label className={label}>New character name<input className={field} value={newName} onChange={(e) => setNewName(e.target.value)} disabled={blocked} /></label>
              <button type="button" className={btn} disabled={blocked || !newName.trim()} onClick={() => run('link', async () => attach(await createCatalogIngredient({ name: newName.trim(), type: 'character' }, { silent: true })))}>Create and link portrait</button>
              {!blocked && <CatalogPickerPane onPickIngredient={(item) => run('link', () => attach(item))} excludedIngredients={records.map((r) => r.ingredientId)} />}
            </div>}
          </>}
        {character && <>
          <Link to={ingredientPath({ id: character.ingredientId, type: 'character' })} className="text-xs text-port-accent underline">Open {character.name} in Catalog (3D tab)</Link>
          <div className="flex flex-wrap gap-2">
            <MapChoice maps={character.maps || []} value={selectedDepth?.mediaKey || ''} onChange={setDepthKey} type="depth" disabled={blocked} />
            <MapChoice maps={character.maps || []} value={selectedNormal?.mediaKey || ''} onChange={setNormalKey} type="normals" allowEmpty disabled={blocked} />
          </div>
          <button type="button" className={btn} disabled={blocked} onClick={() => run('depth', async () => {
            await generateCatalogSurfaceMap(character.ingredientId, { mediaKey: avatarFilename, kind: character.kind, type: 'depth', mode: LOCAL_SURFACE_MAP_MODE }, { silent: true });
            toast.success('Local depth requested. Select the passing map when it appears.');
            await holders.refetch();
          })}>{busy === 'depth' ? 'Requesting…' : 'Estimate depth locally'}</button>
          <button type="button" className={btn} disabled={blocked || !selectedDepth || selectedDepth.source?.mode !== LOCAL_SURFACE_MAP_MODE} onClick={() => run('normals', async () => {
            const file = await makeApproximateNormalsFile(depthKey);
            const saved = await uploadGalleryImage(file, { silent: true });
            const result = await attachCatalogExistingSurfaceMap(character.ingredientId, {
              mediaKey: avatarFilename, kind: character.kind, type: 'normals', mapKey: saved.filename,
            }, { silent: true });
            if (result.check?.ok === true) {
              setNormalKey(saved.filename);
              toast.success('Approximate normals attached to the portrait.');
            } else toast.error('Normals attached but the format check did not pass. Inspect the candidate in Catalog.');
            await holders.refetch();
          })}>{busy === 'normals' ? 'Deriving…' : 'Derive approximate normals from local depth'}</button>
          <p className="text-xs text-port-text-muted">Use a passing depth map; select an existing checked normals candidate or let the agent derive approximate normals from depth. The browser-derived map uses relative inverse-depth gradients (8-bit samples), not calibrated surface normals. Map format checks do not prove alignment.</p>
          <ProviderModelSelector providers={providers.providers} selectedProviderId={providers.selectedProviderId} selectedModel={providers.selectedModel}
            availableModels={providers.availableModels} label="Modeling agent provider" modelLabel="Modeling agent model" emptyProviderOption="Choose an agent" emptyModelOption="Provider default"
            onProviderChange={(id) => { providers.setSelectedProviderId(id); setEffort(''); setExecutionOptions(undefined); }}
            onModelChange={(id) => { providers.setSelectedModel(id); setEffort(''); }}
            effort={effort} onEffortChange={setEffort} executionOptions={executionOptions} onExecutionOptionsChange={setExecutionOptions}
            selectionPolicy={AGENT_POLICY} loading={providers.loading} disabled={blocked} highlightToolUse />
          {providers.error && <p role="alert" className="text-xs text-port-error">Could not load agent providers.</p>}
          {task && <details className="text-xs"><summary className="cursor-pointer text-port-accent">Review exact modeling instructions</summary><pre className="whitespace-pre-wrap break-words text-port-text-muted">{task.prompt}</pre></details>}
          <button type="button" className="port-btn port-btn-primary text-xs" disabled={blocked || !task || Boolean(taskId)} onClick={() => run('queue', async () => {
            const result = await addCosTask(task, { silent: true });
            const id = result?.task?.id || result?.id;
            if (!id) throw new Error('Agent queue did not return a task ID.');
            setTaskId(id); toast.success('Modeling task queued. No rig is activated yet.');
          })}>{busy === 'queue' ? 'Queueing…' : taskId ? 'Modeling task queued' : 'Queue modeling task'}</button>
          {taskId && <Link className="block text-xs text-port-accent underline" to={`/cos/tasks?task=${encodeURIComponent(taskId)}&source=user`}>Track the modeling task</Link>}
          <div className="space-y-2 border-t border-port-border pt-2">
            <label className={label}>Choose a finished model from {character.name}
              <select className={field} disabled={blocked || media.loading || Boolean(media.error)} value={models.some((m) => m.mediaKey === selectedModel) ? selectedModel : ''} onChange={(e) => setSelectedModel(e.target.value)}>
                <option value="">Select a Catalog GLB</option>
                {models.map((m) => <option key={m.mediaKey} value={m.mediaKey}>{m.caption || m.mediaKey}</option>)}
              </select>
            </label>
            {media.error ? <p role="alert" className="text-xs text-port-error">Could not load models.</p>
              : !media.loading && !models.length && <p className="text-xs text-port-text-muted">No local model media yet. Agent results appear after attachment to the character, or upload a GLB via Catalog.</p>}
            <button type="button" className={btn} disabled={blocked || media.loading} onClick={media.refetch}>Refresh models</button>
            <button type="button" className={btn} disabled={blocked || media.loading || Boolean(media.error) || !models.some((m) => m.mediaKey === selectedModel)} onClick={() => run('select', () => onSelectRig({ mediaKey: selectedModel }))}>
              {busy === 'select' ? 'Checking model…' : 'Validate and select model'}
            </button>
            <p className="text-xs text-port-text-muted">Selection is checked against the voice rig contract before use. Preview the validated rig in the call interface; the original portrait remains its fallback.</p>
          </div>
        </>}
      </>}
    </section>
  );
}

export default function RiggedAvatarAuthoring(props) {
  return <Authoring key={props.avatarFilename || 'default'} {...props} />;
}
