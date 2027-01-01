import { Suspense, useCallback, useMemo, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import { lazyWithReload } from '../../lib/lazyWithReload';
import { Box, Check, Cpu, Loader2, X } from '../icons';
import CatalogMediaTile from './CatalogMediaTile';
import CatalogViewEdits from './CatalogViewEdits';
import MediaImage from '../MediaImage';
import CastMetaHumanBuild from './CastMetaHumanBuild';
import UseInVoiceCall from '../voice/UseInVoiceCall.jsx';
import FilePickerButton from '../ui/FilePickerButton';
import BackendChipStrip from '../media/BackendChipStrip';
import ModelInputPreview from '../media/ModelInputPreview';
import toast from '../ui/Toast';
import useImageRenderSettings from '../../hooks/useImageRenderSettings';
import { useModelInputPreview } from '../../hooks/useModelInputPreview';
import { attachCatalogExistingSurfaceMap, recheckCatalogSurfaceMap, generateCatalogSurfaceMap, generateCatalogView, updateCatalogIngredientMediaLibrary } from '../../services/apiCatalog';
import { RENDER_TARGET } from '../../lib/imageGenModes';
import { UNRESOLVED_RENDER_CFG } from '../../lib/pipelineImageDefaults';
import { snapshotRigPortrait } from '../../../../server/lib/voice/riggedAvatar.js';
import {
  DIMENSION_KEYS, DIMENSION_LABELS, LOCAL_SURFACE_MAP_MODE, REFERENCE_SHEET_SLOT, REFERENCE_SLOTS, SURFACE_MAP_LABELS, SURFACE_MAP_TYPES,
  isMapRole, isModelStale, mapCandidates, modelMedia, normalizeDimensions, staleMaps, viewImages, surfaceMapRegistrationStatus,
} from '../../../../server/lib/catalog/catalogSurfaceMaps.js';

const GlbViewer = lazyWithReload(() => import('../media/GlbViewer'));
const GalleryImagePicker = lazyWithReload(() => import('../imageGen/GalleryImagePicker'));
const SLOT_LABELS = { front: 'Front view', side: 'Side view', back: 'Back view', sheet: 'Reference sheet' };
const isViewCandidate = (m) => !m.deleted && (m.kind === 'portrait' || m.kind === 'reference') && !isMapRole(m.role);

function CastVoiceCall({ mediaKey, avatar }) {
  if (avatar?.voiceLipSyncReady === false) {
    return <p className="text-xs text-port-text-muted">This avatar needs compatible mouth, tongue, and blink controls for Voice Call.</p>;
  }
  if (avatar?.backend === 'metahuman') {
    return <UseInVoiceCall source={{ mediaKey, ...snapshotRigPortrait(avatar) }} />;
  }
  return <UseInVoiceCall source={{ mediaKey }} camera={avatar?.portraitCamera} />;
}

// The measured size the 3D stages scale to, else the prose size (a character's Height stat).
function sizeText(record) {
  const payload = record?.payload || {};
  const dims = normalizeDimensions(payload.dimensions);
  if (dims) return DIMENSION_KEYS.filter((key) => dims[key]).map((key) => `${DIMENSION_LABELS[key]} ${dims[key]} m`).join(' · ');
  if (record?.type === 'character') {
    const stat = (Array.isArray(payload.stats) ? payload.stats : []).find((s) => /^\s*height\s*$/i.test(String(s?.label || '')));
    return String(stat?.value || '').trim();
  }
  return typeof payload.size === 'string' ? payload.size.trim() : '';
}

// A failed candidate says why in full and offers to make another of the same view and type.
function MapTile({ m, sourceImage, onRecheck, missing, onDetach, armedDetach, onArmDetach, onRemake, remakeLabel, disabled = false }) {
  const map = m.library?.map || {};
  const check = map.check;
  const source = map.source?.model || map.source?.mode || '';
  const registration = surfaceMapRegistrationStatus(m);
  const failed = check && !check.ok;
  const registered = registration === 'aligned';
  const mismatch = registration === 'mismatch';
  const registrationReason = registration === 'unchecked' ? 'No alignment check is saved. Compare with the source before modeling.' : map.registration.reasons?.join(' ');
  const badge = check ? (
    <span title={check.ok ? 'Passes the format check (size, encoding, range). It is not proof the map lines up with the outline.' : check.reasons.join(' ')}
      className={`absolute top-1 left-1 inline-flex items-center gap-0.5 text-[9px] px-1 py-0.5 rounded border ${check.ok
        ? 'bg-port-success/20 text-port-success border-port-success/40' : 'bg-port-error/20 text-port-error border-port-error/40'}`}>
      {check.ok ? <Check size={10} aria-hidden="true" /> : <X size={10} aria-hidden="true" />}{check.ok ? 'Format OK' : 'Failed'}
    </span>
  ) : null;
  return (
    <CatalogMediaTile m={m} contain missing={missing} label={source || null} badge={badge}
      onDetach={onDetach} armedDetach={armedDetach} onArmDetach={onArmDetach}
      extraContent={(
        <div className="px-2 pb-2 space-y-1">
          {failed && <p role="status" className="text-[11px] text-port-error break-words">{check.reasons.join(' ')}</p>}
          <p role="status" title={registrationReason} className={`text-[11px] break-words ${mismatch ? 'text-port-error' : registered ? 'text-port-success' : 'text-port-warning'}`}>
            {registered ? 'Outline aligned' : mismatch ? 'Alignment mismatch' : registration === 'uncertain' ? 'Alignment uncertain' : 'Alignment unchecked'}
          </p>
          {registrationReason && <p className="text-[11px] text-port-text-muted break-words">{registrationReason}</p>}
          {sourceImage && !missing && <details className="text-[11px]">
            <summary className="cursor-pointer text-port-accent">Compare with source (overlay)</summary>
            <div className="relative aspect-square bg-port-bg">
              <MediaImage src={`/data/images/${encodeURIComponent(sourceImage.mediaKey)}`} fallbackSrc={`/data/image-refs/${encodeURIComponent(sourceImage.mediaKey)}`}
                alt="Source frame" className="absolute inset-0 w-full h-full object-contain" />
              <MediaImage src={`/data/images/${encodeURIComponent(m.mediaKey)}`} fallbackSrc={`/data/image-refs/${encodeURIComponent(m.mediaKey)}`}
                alt="Map frame overlay" className="absolute inset-0 w-full h-full object-contain opacity-50" />
            </div>
            <p className="text-port-text-muted">Full frames overlaid at 50% opacity, without cropping.</p>
          </details>}
          {onRecheck && <button type="button" onClick={onRecheck} disabled={disabled || missing} className="port-btn port-btn-secondary w-full justify-center text-[11px] px-2">Recheck alignment</button>}
          {(failed || mismatch) && onRemake && <button type="button" onClick={onRemake} disabled={disabled} className="port-btn port-btn-secondary w-full justify-center text-[11px] px-2">{remakeLabel}</button>}
        </div>
      )} />
  );
}

function CameraFields({ view, disabled, onSave }) {
  const [height, setHeight] = useState(view?.cameraHeightM ?? '');
  const [fov, setFov] = useState(view?.fovDeg ?? '');
  const save = () => {
    const next = {
      ...(height === '' ? {} : { cameraHeightM: Number(height) }),
      ...(fov === '' ? {} : { fovDeg: Number(fov) }),
    };
    if (next.cameraHeightM === view?.cameraHeightM && next.fovDeg === view?.fovDeg) return;
    onSave(next);
  };
  const field = (id, label, value, setValue, props) => (
    <label htmlFor={id} className="flex items-center gap-1 text-[11px] text-port-text-muted">
      {label}
      <input id={id} type="number" inputMode="decimal" value={value} disabled={disabled} onChange={(e) => setValue(e.target.value)} onBlur={save}
        className="w-16 rounded border border-port-border bg-port-bg px-1 py-0.5 text-port-text" {...props} />
    </label>
  );
  return (
    <div className="flex flex-wrap gap-2">
      {field(`cam-h-${view.slot}`, 'Camera height (m)', height, setHeight, { min: 0, max: 1000, step: 0.1 })}
      {field(`cam-fov-${view.slot}`, 'Field of view (°)', fov, setFov, { min: 1, max: 179, step: 1 })}
    </div>
  );
}

/**
 * The 3D tab (#25639): pick or make (#25619) the front, side and back view images, and pick a
 * reference sheet that shows several views at once. Then make candidate depth maps, normal maps
 * and cutout masks for each with any image model (or depth on this machine), or choose existing
 * images as candidates. Every candidate is kept with its check result; the modeling stage chooses
 * among them.
 */
export default function Catalog3dPanel({ record, media, missingMedia, readOnly, onChanged, onDetach, onUpload }) {
  const { backends, imageCfg } = useImageRenderSettings({ target: RENDER_TARGET.UNIVERSE_CHARACTER_SHEET, needsInputImages: true });
  const [mode, setMode] = useState(null);
  // Settings not loaded yet reads as UNRESOLVED_RENDER_CFG, not as "no backends".
  const settingsLoaded = imageCfg !== UNRESOLVED_RENDER_CFG;
  const enabledModes = new Set(backends.map((b) => b.id));
  const preferred = mode || imageCfg?.mode;
  const chosenMode = settingsLoaded ? (enabledModes.has(preferred) ? preferred : backends[0]?.id || null) : null;
  const [picking, setPicking] = useState(null);
  const [editing, setEditing] = useState(null);
  const [pending, setPending] = useState(null);
  const [busy, setBusy] = useState(null);
  const [armedDetach, setArmedDetach] = useState(null);
  // The view image and map type existing images are being filed for: `{ source, type }`.
  const [choosingMaps, setChoosingMaps] = useState(null);
  const list = Array.isArray(media) ? media : [];
  const views = useMemo(() => viewImages(list), [list]);
  const stale = useMemo(() => staleMaps(list), [list]);
  const models = useMemo(() => modelMedia(list), [list]);
  const [uploading, setUploading] = useState(false);
  const uploadModel = async (file) => {
    if (!file || !onUpload) return;
    setUploading(true);
    await onUpload(file);
    setUploading(false);
  };
  const candidates = list.filter(isViewCandidate);
  const size = sizeText(record);
  const isPlace = record?.type === 'place';

  const setView = useCallback(async (m, view) => {
    setBusy(`view:${m.mediaKey}`);
    const ok = await updateCatalogIngredientMediaLibrary(record.id, { mediaKey: m.mediaKey, kind: m.kind, view }).then(() => true, () => false);
    setBusy(null);
    if (ok) onChanged?.();
    return ok;
  }, [record.id, onChanged]);

  // One pending request at a time: a map for a view image, or a view image (`slot`).
  const pendingBody = !pending ? null : pending.slot ? { slot: pending.slot, mode: pending.mode }
    : { mediaKey: pending.source.mediaKey, kind: pending.source.kind, type: pending.type, mode: pending.mode };
  const fetchPreview = useCallback((body, options) => (body.slot ? generateCatalogView : generateCatalogSurfaceMap)(record.id, body, { preview: true, ...options }), [record.id]);
  const preview = useModelInputPreview(fetchPreview, pendingBody, { enabled: Boolean(pendingBody) && pending?.mode !== LOCAL_SURFACE_MAP_MODE });

  const send = async (body) => {
    setBusy(body.slot ? `make-view:${body.slot}` : `map:${body.mediaKey}:${body.type}`);
    const result = await (body.slot ? generateCatalogView : generateCatalogSurfaceMap)(record.id, body).catch(() => null);
    setBusy(null);
    setPending(null);
    if (!result) return;
    toast.success(body.slot ? `${SLOT_LABELS[body.slot]} queued. It fills the slot when rendered, if the slot is still empty.`
      : body.mode === LOCAL_SURFACE_MAP_MODE ? 'Making the depth map on this machine. It appears here when done.'
        : `${SURFACE_MAP_LABELS[body.type]} queued. It appears here when rendered.`);
  };
  // The one-tap fix for a failed candidate: another of the same view and type from the view image
  // as it is now, by the model that made it when that model is still enabled, else the chosen one.
  // An image-model map is previewed before it is sent, like Make; local depth runs straight away.
  const remakeFor = (image, type, m) => {
    const made = m.library?.map?.source?.mode;
    if (made === LOCAL_SURFACE_MAP_MODE && type === 'depth') {
      return { label: 'Make another with Depth Anything', run: () => send({ mediaKey: image.mediaKey, kind: image.kind, type, mode: LOCAL_SURFACE_MAP_MODE }) };
    }
    const mode = enabledModes.has(made) ? made : chosenMode;
    if (!mode) return null;
    const label = backends.find((b) => b.id === mode)?.label || mode;
    return { label: `Make another with ${label}`, run: () => setPending({ source: image, type, mode }) };
  };
  // Resolves true once the image is a candidate (already one counts), false when filing failed, so the picker can offer it again.
  const fileExistingMap = async ({ filename }) => {
    const { source, type } = choosingMaps;
    const result = await attachCatalogExistingSurfaceMap(record.id, { mediaKey: source.mediaKey, kind: source.kind, type, mapKey: filename }).catch(() => null);
    if (!result) return false;
    if (result.attached) {
      const verdict = result.check ? (result.check.ok ? 'It passes the format check.' : `It failed the check: ${result.check.reasons.join(' ')}`) : '';
      toast.success(`Added as a ${SURFACE_MAP_LABELS[type].toLowerCase()} candidate. ${verdict}`.trim());
    }
    onChanged?.();
    return true;
  };
  const recheckMap = async (m) => {
    setBusy(`check-map:${m.mediaKey}`);
    const result = await recheckCatalogSurfaceMap(record.id, m.mediaKey).catch(() => null);
    setBusy(null);
    if (result) onChanged?.();
  };
  const sendBar = (working) => (
    <div className="space-y-2 rounded border border-port-border p-2">
      <ModelInputPreview preview={preview} prompt="" />
      <div className="flex gap-1">
        <button type="button" className="port-btn port-btn-primary text-xs" disabled={busy !== null || !preview.preview}
          onClick={() => send(pendingBody)}>
          {working && <Loader2 size={11} className="animate-spin" aria-hidden="true" />}Send
        </button>
        <button type="button" className="port-btn port-btn-secondary text-xs" onClick={() => setPending(null)}>Cancel</button>
      </div>
    </div>
  );

  return (
    <section className="bg-port-card border border-port-border rounded-lg p-4 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold text-port-text flex items-center gap-1.5"><Box size={14} aria-hidden="true" /> 3D references</h2>
          <p className="text-xs text-port-text-muted mt-1">
            {size ? <>Real-world size: <span className="text-port-text">{size}</span></> : 'No real-world size yet. Add its measured size on the Profile tab.'}
          </p>
        </div>
        {!readOnly && backends.length > 0 && (
          <BackendChipStrip availableBackends={backends} value={chosenMode} onChange={setMode} size="sm" ariaLabel="Image model for views and maps" titlePrefix="Make views and maps with" />
        )}
      </div>
      {!readOnly && settingsLoaded && backends.length === 0 && <p className="text-xs text-port-warning">Enable an image backend in <Link to="/media/image?settings=1" className="underline">image settings</Link> to make maps with an image model.</p>}

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        {REFERENCE_SLOTS.map((slot) => {
          const image = views[slot];
          // Side and back are made to match the front view; the front from the cover image.
          // A reference sheet is chosen, never made here: the Sheets tab makes sheets.
          const canMake = chosenMode && slot !== REFERENCE_SHEET_SLOT && (slot === 'front' ? candidates.length > 0 : Boolean(views.front));
          const makingView = pending?.slot === slot;
          const editingView = editing?.slot === slot && editing?.mediaKey === image?.mediaKey && editing?.kind === image?.kind;
          return (
            <div key={slot} className="space-y-2 rounded border border-port-border p-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-port-text-muted">{SLOT_LABELS[slot]}</h3>
                {!readOnly && (
                  <div className="flex gap-1">
                    {canMake && <button type="button" className="port-btn port-btn-secondary text-xs px-2" disabled={busy !== null}
                      title={slot === 'front' ? 'Make a clean front view from the cover image' : 'Make this view to match the front view'}
                      onClick={() => setPending(makingView && pending.mode === chosenMode ? null : { slot, mode: chosenMode })}>Make</button>}
                    {image && !image.readOnly && !missingMedia?.has?.(image.mediaKey) && (
                      <button type="button" className="port-btn port-btn-secondary text-xs px-2" disabled={busy !== null}
                        aria-label={`Edit ${SLOT_LABELS[slot].toLowerCase()}`} aria-expanded={editingView}
                        onClick={() => {
                          setPicking(null); setPending(null);
                          setEditing(editingView ? null : { slot, mediaKey: image.mediaKey, kind: image.kind });
                        }}>Edit</button>
                    )}
                    <button type="button" className="port-btn port-btn-secondary text-xs px-2" onClick={() => { setEditing(null); setPicking(picking === slot ? null : slot); }}>
                      {image ? 'Change' : 'Choose image'}
                    </button>
                    {image && <button type="button" className="port-btn port-btn-secondary text-xs px-2" disabled={busy !== null}
                      onClick={() => setView(image, null)}>Clear</button>}
                  </div>
                )}
              </div>
              {makingView && sendBar(busy === `make-view:${slot}`)}
              {picking === slot && (
                candidates.length > 0 ? (
                  <div className="grid grid-cols-3 gap-1" role="list" aria-label={`Images for the ${SLOT_LABELS[slot].toLowerCase()}`}>
                    {candidates.map((m) => (
                      <button key={`${m.mediaKey}:${m.kind}`} type="button" role="listitem" disabled={busy !== null}
                        onClick={async () => { if (await setView(m, { slot })) setPicking(null); }}
                        className={`rounded overflow-hidden border ${image?.mediaKey === m.mediaKey ? 'border-port-accent' : 'border-port-border'} hover:border-port-accent`}>
                        <img src={`/data/images/${encodeURIComponent(m.mediaKey)}`} alt="" className="w-full aspect-square object-cover" loading="lazy"
                          onError={(e) => { const img = e.currentTarget; if (!img.dataset.fallback) { img.dataset.fallback = '1'; img.src = `/data/image-refs/${encodeURIComponent(m.mediaKey)}`; } }} />
                      </button>
                    ))}
                  </div>
                ) : <p className="text-xs text-port-text-muted">No images on this record yet. Add some on its References or Sheets tab.</p>
              )}
              <CatalogViewEdits ingredientId={record.id} slot={slot} label={SLOT_LABELS[slot]} image={image}
                media={list} missingMedia={missingMedia} readOnly={readOnly} open={editingView}
                onClose={() => setEditing(prev => prev?.slot === slot && prev.mediaKey === image?.mediaKey && prev.kind === image?.kind ? null : prev)} onChanged={onChanged} />
              {image ? (
                <>
                  <CatalogMediaTile m={image} contain missing={missingMedia?.has?.(image.mediaKey)} />
                  {isPlace && !readOnly && <CameraFields key={image.mediaKey} view={image.library.view} disabled={busy !== null}
                    onSave={(camera) => setView(image, { slot, ...camera })} />}
                  {SURFACE_MAP_TYPES.map((type) => {
                    const maps = mapCandidates(list, image.mediaKey, type);
                    const isPending = pending?.source?.mediaKey === image.mediaKey && pending?.type === type;
                    const working = busy === `map:${image.mediaKey}:${type}`;
                    return (
                      <div key={type} className="space-y-1">
                        <div className="flex flex-wrap items-center justify-between gap-1">
                          <h4 className="text-[11px] text-port-text-muted">{SURFACE_MAP_LABELS[type]}{maps.length ? ` · ${maps.length}` : ''}</h4>
                          {!readOnly && (
                            <div className="flex gap-1">
                              {chosenMode && <button type="button" className="port-btn port-btn-secondary text-[11px] px-2" disabled={busy !== null}
                                onClick={() => setPending(isPending && pending.mode === chosenMode ? null : { source: image, type, mode: chosenMode })}>Make</button>}
                              {type === 'depth' && <button type="button" title="Estimate depth on this machine with Depth Anything V2 Small"
                                className="port-btn port-btn-secondary text-[11px] px-2" disabled={busy !== null}
                                onClick={() => send({ mediaKey: image.mediaKey, kind: image.kind, type, mode: LOCAL_SURFACE_MAP_MODE })}>
                                {working && !isPending ? <Loader2 size={11} className="animate-spin" aria-hidden="true" /> : <Cpu size={11} aria-hidden="true" />}Local</button>}
                              <button type="button" title={`Add existing images as ${SURFACE_MAP_LABELS[type].toLowerCase()} candidates`}
                                className="port-btn port-btn-secondary text-[11px] px-2" disabled={busy !== null}
                                onClick={() => setChoosingMaps({ source: image, type })}>Choose</button>
                            </div>
                          )}
                        </div>
                        {isPending && pending.mode !== LOCAL_SURFACE_MAP_MODE && sendBar(working)}
                        {maps.length > 0 && (
                          <div className="grid grid-cols-2 gap-1">
                            {maps.map((m) => {
                              const remake = readOnly || m.readOnly ? null : remakeFor(image, type, m);
                              return <MapTile key={m.mediaKey} m={m} sourceImage={image} onRecheck={readOnly || m.readOnly ? undefined : () => recheckMap(m)} missing={missingMedia?.has?.(m.mediaKey)}
                                onDetach={readOnly ? undefined : onDetach} armedDetach={armedDetach} onArmDetach={setArmedDetach}
                                onRemake={remake?.run} remakeLabel={remake?.label} disabled={busy !== null} />;
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </>
              ) : picking !== slot && <p className="text-xs text-port-text-muted">{slot === REFERENCE_SHEET_SLOT
                ? 'No reference sheet yet. Choose one that shows several views at once, such as one made on the Sheets tab.' : `No ${slot} view yet.`}</p>}
            </div>
          );
        })}
      </div>

      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-port-text-muted">3D model</h3>
          {!readOnly && onUpload && (
              <FilePickerButton accept=".glb,model/gltf-binary" disabled={uploading} onChange={(e) => uploadModel(e.target.files?.[0])}
                className="port-btn port-btn-secondary text-xs px-2">
                {uploading && <Loader2 size={11} className="animate-spin" aria-hidden="true" />}Upload GLB
              </FilePickerButton>
          )}
        </div>
        {!readOnly && record?.type === 'character' && <CastMetaHumanBuild key={record.id} record={record} media={list} missingMedia={missingMedia} />}
        {models.length === 0 ? <p className="text-xs text-port-text-muted">No 3D model yet. World Builder saves the one it builds here; you can also upload a GLB.</p> : (
          <div className="grid gap-2 sm:grid-cols-2">
            {models.map((m) => (
              <div key={m.mediaKey} className="rounded border border-port-border p-2 space-y-1">
                {m.caption && <h4 className="text-xs font-medium break-words">{m.caption}</h4>}
                {isModelStale(m, views) && <p className="text-xs text-port-warning">Out of date: a view image changed since this model was built.</p>}
                <Suspense fallback={<div className="aspect-square bg-port-bg" />}>
                  <GlbViewer src={`/data/models/${encodeURIComponent(m.mediaKey)}`} downloadHref={`/data/models/${encodeURIComponent(m.mediaKey)}`} className="w-full aspect-square" />
                </Suspense>
                {record?.type === 'character' && m.library?.humanoidAvatar?.avatarId && (
                  <Link to={`/3d/avatars/${encodeURIComponent(m.library.humanoidAvatar.avatarId)}`} className="text-xs text-port-accent-text underline">Open saved avatar</Link>
                )}
                {!readOnly && record?.type === 'character' && (m.role === 'humanoid-avatar' || m.library?.humanoidAvatar) && !missingMedia?.has(m.mediaKey) && (
                  <CastVoiceCall mediaKey={m.mediaKey} avatar={m.library?.humanoidAvatar} />
                )}
                {!readOnly && !m.readOnly && record?.type === 'character' && m.library?.humanoidAvatar?.backend === 'metahuman'
                  && m.library.humanoidAvatar.avatarId && !missingMedia?.has(m.mediaKey) && (
                  <CastMetaHumanBuild key={m.mediaKey} record={record} media={list} missingMedia={missingMedia} refinement={m} />
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {choosingMaps && (
        <Suspense fallback={null}>
          <GalleryImagePicker open multiple allowUpload onClose={() => setChoosingMaps(null)} onSelect={fileExistingMap}
            excluded={[choosingMaps.source.mediaKey, ...mapCandidates(list, choosingMaps.source.mediaKey, choosingMaps.type).map((m) => m.mediaKey)]} />
        </Suspense>
      )}

      {stale.length > 0 && (
        <div className="space-y-1">
          <h3 className="text-xs uppercase tracking-wider text-port-warning">Out of date</h3>
          <p className="text-xs text-port-text-muted">These maps were made from an image that is no longer in a view slot.</p>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-1">
            {stale.map((m) => <MapTile key={m.mediaKey} m={m} missing={missingMedia?.has?.(m.mediaKey)}
              onDetach={readOnly ? undefined : onDetach} armedDetach={armedDetach} onArmDetach={setArmedDetach} />)}
          </div>
        </div>
      )}
    </section>
  );
}
