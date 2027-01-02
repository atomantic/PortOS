/**
 * Catalog links and 3D maps for one gallery image (#25731), from the media
 * card's menu: which catalog items hold the image (or add it to one, or make a
 * new one), the depth and normal maps made from it, and making another with
 * Depth Anything on this machine or any image model with the catalog's fixed
 * instruction (the exact prompt shown before sending). Maps live on the
 * catalog item as candidates beside the image they were made from, which is
 * what World Builder's modeler reads. An image that is already a map can be
 * filed as a map of an image on a catalog item.
 */
import { useCallback, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import Modal from '../ui/Modal';
import toast from '../ui/Toast';
import { Cpu, Loader2, X } from '../icons';
import BackendChipStrip from './BackendChipStrip';
import ModelInputPreview from './ModelInputPreview';
import CatalogPickerPane from './CatalogPickerPane';
import InlineStatus from '../ui/InlineStatus';
import useImageRenderSettings from '../../hooks/useImageRenderSettings';
import { useLocalDepthStatus } from '../../hooks/useLocalDepthStatus';
import { useModelInputPreview } from '../../hooks/useModelInputPreview';
import { useSocketResource } from '../../hooks/useSocketResource';
import { RENDER_TARGET } from '../../lib/imageGenModes';
import { UNRESOLVED_RENDER_CFG } from '../../lib/pipelineImageDefaults';
import { ingredientPath } from '../../lib/ingredientPath.js';
import { CATALOG_TYPES } from '../../lib/catalogTypes';
import {
  attachCatalogExistingSurfaceMap, attachCatalogIngredientGeneratedImage, createCatalogIngredient, generateCatalogSurfaceMap, getCatalogImageHolders,
} from '../../services/apiCatalog';
import { LOCAL_SURFACE_MAP_MODE, SURFACE_MAP_LABELS } from '../../../../server/lib/catalog/catalogSurfaceMaps.js';
import useSwapFocus from '../../hooks/useSwapFocus.js';

// The menu offers depth and normals; cutout masks stay on the catalog 3D tab.
const MENU_MAP_TYPES = Object.freeze(['depth', 'normals']);
const EVENTS = ['catalog:primitive-changed', 'media-jobs:changed'];
const imageUrl = (key) => `/data/images/${encodeURIComponent(key)}`;
const sourceLabel = (map) => map.source?.model || (map.source?.mode === LOCAL_SURFACE_MAP_MODE ? 'Depth Anything' : map.source?.mode) || 'unknown model';

function MapThumb({ map }) {
  const failed = map.check && !map.check.ok;
  return (
    <figure className="space-y-0.5">
      <img src={imageUrl(map.mediaKey)} alt={`${SURFACE_MAP_LABELS[map.type]} by ${sourceLabel(map)}`} loading="lazy"
        className={`w-full aspect-square object-contain rounded border bg-port-bg ${failed ? 'border-port-warning' : 'border-port-border'}`} />
      <figcaption className="text-[10px] text-port-text-muted break-words" title={failed ? map.check.reasons.join(' ') : undefined}>
        {sourceLabel(map)}{failed ? ' · failed check' : map.check?.ok ? ' · passed' : ''}{map.registration ? ` · alignment ${map.registration}${map.overridden ? ', used by your choice' : ''}` : ''}
      </figcaption>
    </figure>
  );
}

function NewCatalogItem({ busy, onCreate }) {
  const [name, setName] = useState('');
  const [type, setType] = useState('character');
  return (
    <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); if (name.trim()) onCreate({ name: name.trim(), type }); }}>
      <div className="flex-1 min-w-[10rem]">
        <label htmlFor="image-catalog-new-name" className="block text-[11px] text-port-text-muted">New catalog item</label>
        <input id="image-catalog-new-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Name"
          className="w-full bg-port-bg border border-port-border rounded px-2 py-1.5 text-xs text-port-text" />
      </div>
      <div>
        <label htmlFor="image-catalog-new-type" className="block text-[11px] text-port-text-muted">Type</label>
        <select id="image-catalog-new-type" value={type} onChange={(e) => setType(e.target.value)}
          className="bg-port-bg border border-port-border rounded px-2 py-1.5 text-xs text-port-text">
          {CATALOG_TYPES.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
        </select>
      </div>
      <button type="submit" className="port-btn port-btn-secondary text-xs" disabled={busy || !name.trim()}>Create and add</button>
    </form>
  );
}

/** `focus` is the menu entry that opened it: 'depth', 'normals' or 'catalog'. */
export default function ImageCatalogMapsDialog({ item, focus = 'catalog', onClose }) {
  const mediaKey = item?.filename;
  const { data, error, refetch } = useSocketResource(
    ({ signal }) => getCatalogImageHolders(mediaKey, { silent: true, signal }),
    { events: EVENTS, resourceKey: mediaKey, enabled: Boolean(mediaKey) },
  );
  const records = data?.records || [];
  const mapOf = data?.mapOf || [];
  const [busy, setBusy] = useState(null);
  const [adding, setAdding] = useState(false);
  const addRef = useSwapFocus(adding);
  const [usingAsMap, setUsingAsMap] = useState(null);
  const [recordId, setRecordId] = useState(null);
  const [type, setType] = useState(MENU_MAP_TYPES.includes(focus) ? focus : 'depth');
  const { backends, imageCfg } = useImageRenderSettings({ target: RENDER_TARGET.UNIVERSE_CHARACTER_SHEET, needsInputImages: true });
  const settingsLoaded = imageCfg !== UNRESOLVED_RENDER_CFG;
  const [pickedMode, setPickedMode] = useState(null);
  const enabledModes = new Set(backends.map((b) => b.id));
  const imageMode = settingsLoaded ? (enabledModes.has(pickedMode) ? pickedMode : enabledModes.has(imageCfg?.mode) ? imageCfg.mode : backends[0]?.id || null) : null;
  // Depth Anything is the default for depth (free, on this machine); normals need an image model.
  const [useLocal, setUseLocal] = useState(true);
  const local = type === 'depth' && useLocal;
  const record = records.find((r) => r.ingredientId === recordId) || records[0] || null;
  const localDepth = useLocalDepthStatus(record?.ingredientId, {
    enabled: Boolean(record?.ingredientId),
    onCompleted: (run) => {
      if (run?.mediaKey === mediaKey) refetch();
    },
  });
  const depthRun = record && mediaKey ? localDepth.getRun(mediaKey) : null;
  const depthRunning = depthRun?.status === 'running';
  const depthFailed = depthRun?.status === 'failed';
  const depthCheckFailed = depthRun?.status === 'completed' && depthRun.check?.ok === false;

  const body = record && (local || imageMode) ? { mediaKey, kind: record.kind, type, mode: local ? LOCAL_SURFACE_MAP_MODE : imageMode } : null;
  const fetchPreview = useCallback((input, options) => generateCatalogSurfaceMap(record.ingredientId, input, { preview: true, ...options }), [record?.ingredientId]);
  const preview = useModelInputPreview(fetchPreview, body, { enabled: Boolean(body) && !local });

  const addTo = async (ingredient) => {
    setBusy('add');
    // The add-once path: an image the item already holds, as a map or otherwise, keeps its role and lineage.
    const attached = await attachCatalogIngredientGeneratedImage(ingredient.id, { mediaKey }).catch(() => null);
    setBusy(null);
    if (!attached) return;
    setAdding(false);
    setRecordId(ingredient.id);
    toast.success(`Added to ${ingredient.name}`);
    refetch();
  };
  const createAndAdd = async ({ name, type: itemType }) => {
    setBusy('add');
    const created = await createCatalogIngredient({ name, type: itemType }).catch(() => null);
    setBusy(null);
    if (created?.id) await addTo(created);
  };
  const send = async (overrideBody = null) => {
    const requestBody = overrideBody || body;
    if (!record || !requestBody) return;
    const isLocalRequest = requestBody.mode === LOCAL_SURFACE_MAP_MODE;
    const attempt = isLocalRequest ? localDepth.beginRequest(requestBody.mediaKey) : null;
    setBusy('map');
    const result = await generateCatalogSurfaceMap(record.ingredientId, requestBody).catch(() => null);
    setBusy(null);
    if (!result) return;
    if (isLocalRequest && result.started && result.local) {
      localDepth.markRunning(requestBody.mediaKey, { ...result, attempt });
    }
    toast.success(isLocalRequest ? `Making the depth map on this machine. It appears on ${record.name} when done.`
      : `${SURFACE_MAP_LABELS[requestBody.type]} queued. It appears on ${record.name} when rendered.`);
  };
  const fileAsMap = async ({ filename, ingredient }) => {
    setBusy('use');
    const result = await attachCatalogExistingSurfaceMap(ingredient.id, { mediaKey: filename, type: usingAsMap, mapKey: mediaKey }).catch(() => null);
    setBusy(null);
    if (!result) return;
    setUsingAsMap(null);
    const verdict = result.check ? (result.check.ok ? 'It passed the check.' : `It failed the check: ${result.check.reasons.join(' ')}`) : '';
    const filed = result.attached ? 'Filed' : 'Already filed';
    toast.success(`${filed} as a ${SURFACE_MAP_LABELS[usingAsMap].toLowerCase()} on ${ingredient.name}. ${verdict}`.trim());
    refetch();
  };
  // Items that already hold the image, or hold it as a map, are not offered again.
  const linkedIds = [...records.map((r) => r.ingredientId), ...mapOf.map((m) => m.ingredientId)];

  return (
    <Modal open onClose={onClose} size="lg" ariaLabel="Catalog and 3D maps" panelClassName="bg-port-card border border-port-border rounded-xl shadow-2xl">
      <div className="p-4 space-y-4">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-3 min-w-0">
            {mediaKey && <img src={imageUrl(mediaKey)} alt="" className="w-14 h-14 object-cover rounded border border-port-border shrink-0" />}
            <div className="min-w-0">
              <h2 className="text-sm font-semibold text-port-text">Catalog and 3D maps</h2>
              <p className="text-xs text-port-text-muted break-all">{mediaKey}</p>
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="min-h-11 min-w-11 inline-flex items-center justify-center rounded hover:bg-port-border">
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        {error && !data && <p role="status" className="text-xs text-port-error">Could not read this image's catalog links. <button type="button" className="underline" onClick={refetch}>Retry</button></p>}
        {!data && !error && <InlineStatus as="p" iconClassName="w-3 h-3" className="text-xs text-port-text-muted inline-flex items-center gap-1">Looking it up…</InlineStatus>}

        {data && (
          <section className="space-y-2" aria-label="Catalog items">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-port-text-muted">Catalog</h3>
            {mapOf.map((entry) => (
              <p key={`${entry.ingredientId}:${entry.mapType}`} className="text-xs text-port-text">
                {SURFACE_MAP_LABELS[entry.mapType]} of an image on <Link className="underline text-port-accent" to={`${ingredientPath({ id: entry.ingredientId, type: entry.type })}/3d`}>{entry.name}</Link>
              </p>
            ))}
            {records.length === 0 && mapOf.length === 0 && <p className="text-xs text-port-text-muted">Not on any catalog item yet. Maps are kept on a catalog item beside the image they come from, so add it to one first.</p>}
            {records.map((r) => (
              <div key={r.ingredientId} className="rounded border border-port-border p-2 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Link className="text-sm text-port-accent underline" to={ingredientPath({ id: r.ingredientId, type: r.type })}>{r.name}</Link>
                  <span className="text-[11px] text-port-text-muted">{r.type} · {r.kind}</span>
                </div>
                {r.maps.length > 0 ? (
                  <div className="grid grid-cols-4 sm:grid-cols-6 gap-1">
                    {r.maps.map((m) => <MapThumb key={m.mediaKey} map={m} />)}
                  </div>
                ) : <p className="text-[11px] text-port-text-muted">No depth or normal maps from this image yet.</p>}
              </div>
            ))}
            {!adding ? (
              <button ref={addRef} type="button" className="port-btn port-btn-secondary text-xs" onClick={() => setAdding(true)}>
                {records.length ? 'Add to another catalog item' : 'Add to a catalog item'}
              </button>
            ) : (
              <div ref={addRef} role="group" aria-label="Add to a catalog item" className="rounded border border-port-border p-2 space-y-3">
                <NewCatalogItem busy={busy !== null} onCreate={createAndAdd} />
                <p className="text-[11px] text-port-text-muted">Or pick an existing item:</p>
                <CatalogPickerPane onPickIngredient={addTo} excludedIngredients={linkedIds} />
                <button type="button" className="port-btn port-btn-secondary text-xs" onClick={() => setAdding(false)}>Cancel</button>
              </div>
            )}
          </section>
        )}

        {records.length > 0 && (
          <section className="space-y-2" aria-label="Make a map">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-port-text-muted">Make a map from this image</h3>
            <div className="flex flex-wrap items-center gap-2">
              <div role="group" aria-label="Map type" className="inline-flex gap-1">
                {MENU_MAP_TYPES.map((t) => (
                  <button key={t} type="button" aria-pressed={type === t} onClick={() => setType(t)}
                    className={`text-xs min-h-11 pointer-fine:sm:min-h-0 px-3 rounded border ${type === t ? 'border-port-accent text-port-accent' : 'border-port-border text-port-text'}`}>{SURFACE_MAP_LABELS[t]}</button>
                ))}
              </div>
              {records.length > 1 && (
                <label className="text-xs text-port-text-muted inline-flex items-center gap-1">On
                  <select value={record?.ingredientId || ''} onChange={(e) => setRecordId(e.target.value)}
                    className="bg-port-bg border border-port-border rounded px-2 py-1 text-xs text-port-text">
                    {records.map((r) => <option key={r.ingredientId} value={r.ingredientId}>{r.name}</option>)}
                  </select>
                </label>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button type="button" aria-pressed={local} disabled={type !== 'depth'} onClick={() => setUseLocal(true)}
                title="Estimate depth on this machine with Depth Anything V2 Small"
                className={`text-xs min-h-11 pointer-fine:sm:min-h-0 px-3 rounded border inline-flex items-center gap-1 disabled:opacity-50 ${local ? 'border-port-accent text-port-accent' : 'border-port-border text-port-text'}`}>
                <Cpu size={12} aria-hidden="true" />Depth Anything (this machine)
              </button>
              <button type="button" aria-pressed={!local} onClick={() => setUseLocal(false)}
                className={`text-xs min-h-11 pointer-fine:sm:min-h-0 px-3 rounded border ${!local ? 'border-port-accent text-port-accent' : 'border-port-border text-port-text'}`}>An image model</button>
            </div>
            {type !== 'depth' && <p className="text-[11px] text-port-text-muted">Depth Anything makes depth only. Use an image model here, or make approximate normals from a depth map on the item's 3D tab.</p>}
            {!local && (
              backends.length > 0
                ? <BackendChipStrip availableBackends={backends} value={imageMode} onChange={setPickedMode} size="sm" ariaLabel="Image model for the map" titlePrefix="Make the map with" />
                : settingsLoaded && <p className="text-xs text-port-warning">Enable an image backend in <Link to="/media/image?settings=1" className="underline">image settings</Link> to make maps with an image model.</p>
            )}
            {!local && body && <ModelInputPreview preview={preview} prompt="" />}
            {type === 'depth' && depthRunning && (
              <InlineStatus as="p" iconSize={12} className="text-xs text-port-text-muted gap-1.5">
                Estimating depth on this machine…
              </InlineStatus>
            )}
            {type === 'depth' && depthFailed && (
              <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded border border-port-error/40 bg-port-error/10 px-2.5 py-1.5 text-xs text-port-error">
                <span className="break-words">Local depth failed: {depthRun.error || 'Unknown error.'}</span>
                <button type="button" className="port-btn port-btn-secondary text-xs px-2" disabled={busy !== null || !record}
                  onClick={() => send({ mediaKey, kind: record.kind, type: 'depth', mode: LOCAL_SURFACE_MAP_MODE })}>
                  Retry
                </button>
              </div>
            )}
            {type === 'depth' && depthCheckFailed && (
              <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded border border-port-warning/40 bg-port-warning/10 px-2.5 py-1.5 text-xs text-port-warning">
                <span className="break-words">
                  Local depth map failed the format check{depthRun.check?.reasons?.length ? `: ${depthRun.check.reasons.join(' ')}` : '.'}
                </span>
                <button type="button" className="port-btn port-btn-secondary text-xs px-2" disabled={busy !== null || !record}
                  onClick={() => send({ mediaKey, kind: record.kind, type: 'depth', mode: LOCAL_SURFACE_MAP_MODE })}>
                  Retry
                </button>
              </div>
            )}
            <button type="button" className="port-btn port-btn-primary text-xs"
              disabled={!body || busy !== null || (local && depthRunning) || (!local && !preview.preview)} onClick={() => send()}>
              {(busy === 'map' || (local && depthRunning)) && <Loader2 size={12} className="animate-spin" aria-hidden="true" />}Make {SURFACE_MAP_LABELS[type].toLowerCase()}
            </button>
          </section>
        )}

        {data && (
          <section className="space-y-2" aria-label="Use as a map">
            <h3 className="text-xs font-semibold uppercase tracking-wider text-port-text-muted">Use this image as a map</h3>
            {!usingAsMap ? (
              <div className="flex flex-wrap gap-1">
                {MENU_MAP_TYPES.map((t) => (
                  <button key={t} type="button" className="port-btn port-btn-secondary text-xs" onClick={() => setUsingAsMap(t)}>
                    Use as a {SURFACE_MAP_LABELS[t].toLowerCase()} of…
                  </button>
                ))}
              </div>
            ) : (
              <div className="rounded border border-port-border p-2 space-y-2">
                <p className="text-xs text-port-text">Pick the catalog image this is a {SURFACE_MAP_LABELS[usingAsMap].toLowerCase()} of. It is checked against that image and kept as a candidate for 3D work.</p>
                <CatalogPickerPane excluded={[mediaKey]} onPick={fileAsMap} />
                <button type="button" className="port-btn port-btn-secondary text-xs" disabled={busy === 'use'} onClick={() => setUsingAsMap(null)}>Cancel</button>
              </div>
            )}
          </section>
        )}
      </div>
    </Modal>
  );
}
