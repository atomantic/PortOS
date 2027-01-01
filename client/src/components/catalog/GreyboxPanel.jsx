import { Suspense, useEffect, useId, useMemo, useRef, useState } from 'react';
import { lazyWithReload } from '../../lib/lazyWithReload';
import { useSearchParams } from '../../lib/router/index.js';
import { Loader2, Plus } from '../icons';
import { GREYBOX_STARTERS } from '../../lib/greyboxStarters';
import { GREYBOX_ASPECTS, DEFAULT_FOCAL_LENGTH_MM } from '../../lib/greybox';
import FilePickerButton from '../ui/FilePickerButton';
import ConfirmButtonPair from '../ui/ConfirmButtonPair';
import GreyboxEditor from './GreyboxEditor';
import GreyboxShotsSidebar from './GreyboxShotsSidebar';
import { SCOUT_STEPS } from './GreyboxScoutView.jsx';
import GreyboxAiDraftCard, { GreyboxAiDraftPreview } from './GreyboxAiDraftCard';
import useGreyboxActions from './useGreyboxActions';
import InlineStatus from '../ui/InlineStatus';

// three.js stays out of the main chunk: the viewer loads when the tab opens.
const GreyboxViewer = lazyWithReload(() => import('./GreyboxViewer'));

const actionButton = 'min-h-[40px] min-w-0 max-w-full inline-flex items-center justify-center gap-1.5 rounded-lg border border-port-border px-3 text-sm text-port-text hover:border-port-accent/60 disabled:opacity-40 pointer-coarse:min-h-11 whitespace-normal [overflow-wrap:anywhere]';

function ModelRemoval({ disabled, removing, onRemove }) {
  const [confirm, setConfirm] = useState(false);

  return confirm
    ? <ConfirmButtonPair className="flex-wrap" prompt="Remove the Blender model?" confirmText="Remove model"
      onConfirm={onRemove} onCancel={() => setConfirm(false)} busy={disabled} busyText={removing ? 'Removing…' : undefined} />
    : <button type="button" className={actionButton} disabled={disabled} onClick={() => setConfirm(true)}>Remove model</button>;
}

/**
 * The Greybox tab of an Environment: orbit a coarse 3D layout of the place,
 * save camera angles as shots, capture a shot as a reference image on the
 * place, and have any provider › model › effort create or edit the layout.
 * The selected shot lives in the URL (`?shot=`). An AI draft is only a preview
 * until applied; every save goes through the server's scene validation.
 */
export default function GreyboxPanel({ record, media, readOnly = false, disabled = false, onBusyChange, onSaved, onCaptured }) {
  const [params, setParams] = useSearchParams();
  const viewerRef = useRef(null);
  const scoutButton = useRef(null);
  const id = useId();
  const [scout, setScout] = useState(false);
  const [sceneMaterials, setSceneMaterials] = useState(false);
  const [showStandIns, setShowStandIns] = useState(true);
  const [modelCameras, setModelCameras] = useState(null);
  const [importedView, setImportedView] = useState(null);
  const [lens, setLens] = useState(DEFAULT_FOCAL_LENGTH_MM);
  const [aspect, setAspect] = useState('16:9');
  const [confirmRemove, setConfirmRemove] = useState(false);
  const selected = params.get('greyboxItem') || '';
  const shotId = params.get('shot') || '';
  const locked = readOnly || record.payload?.locked === true;

  const selectItem = (id) => setParams((prev) => { const next = new URLSearchParams(prev); if (id) next.set('greyboxItem', id); else next.delete('greyboxItem'); return next; }, { replace: true });

  const selectShot = (id) => {
    setImportedView(null);
    setParams((prev) => { const next = new URLSearchParams(prev); if (id) next.set('shot', id); else next.delete('shot'); return next; }, { replace: true });
  };

  const {
    model, saved, scene, shot, editErrors, manual, setManual, busy, blocked,
    saveManual, moveAnchor, saveNewShot, updateShotView, captureShot, recaptureAll, removeShot,
    removeGreybox, startBlank, startStarter, attachModel, removeModel, setSource, setPlate, ai,
  } = useGreyboxActions({
    record, media, locked, disabled, viewerRef, shotId, selectShot, lens, aspect, onBusyChange, onSaved, onCaptured,
  });
  const { draft } = ai;

  // Selecting a shot (or a draft re-framing it) adopts its lens and aspect; the
  // viewer moves its own camera (`shotView`). A save re-creates the shot object
  // with the same framing, which changes nothing.
  const appliedShotKey = useRef(null);
  useEffect(() => {
    if (!shot) {
      appliedShotKey.current = null;
      return;
    }
    const key = `${shot.id}:${shot.focalLengthMm}:${shot.aspect}`;
    if (appliedShotKey.current === key) return;
    appliedShotKey.current = key;
    setLens(shot.focalLengthMm);
    setAspect(shot.aspect);
  }, [shot]);

  const modelSrc = model ? `/data/models/${encodeURIComponent(model.mediaKey)}` : null;
  const usesModel = scene?.source === 'glb';
  const cameras = usesModel && modelCameras?.src === modelSrc ? modelCameras?.cameras : null;
  const selectImportedCamera = (cameraId) => {
    const camera = cameras?.find((item) => item.id === cameraId);
    if (!camera) return;
    selectShot('');
    setLens(camera.focalLengthMm);
    setImportedView({ ...camera, src: modelSrc });
  };
  // An imported camera is a starting point, not a saved camera or reference.
  const shotView = useMemo(() => (shot ? { id: shot.id, position: shot.position, target: shot.target }
    : usesModel && importedView?.src === modelSrc ? importedView : null), [shot, usesModel, importedView, modelSrc]);

  const confirmRemoveGreybox = async () => {
    if (await removeGreybox()) setConfirmRemove(false);
  };

  const counts = scene ? [[scene.parts, 'part'], [scene.anchors, 'anchor'], [scene.shots, 'shot']]
    .map(([list, word]) => `${list.length} ${word}${list.length === 1 ? '' : 's'}`).join(' · ') : '';

  return (
    <section className="@container min-w-0 space-y-4" aria-label="Greybox">
      <div className="flex flex-wrap items-center gap-2 justify-between">
        <div>
          <h2 className="text-base font-semibold text-port-text">Greybox layout</h2>
          <p className="text-xs text-port-text-muted">Scout a 3D environment, save camera angles, and capture backplates for shot generation.</p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {counts && <span className="text-xs text-port-text-muted">{counts}</span>}
          {saved && !locked && (confirmRemove
            ? <ConfirmButtonPair prompt="Remove the greybox?" confirmText="Remove" onConfirm={confirmRemoveGreybox} onCancel={() => setConfirmRemove(false)} busy={busy === 'remove'} busyText="Removing…" />
            : <button type="button" className={`${actionButton} pointer-coarse:min-h-11 focus-visible:outline-2 focus-visible:outline-port-accent`} onClick={() => setConfirmRemove(true)} disabled={blocked || !!manual}>Remove greybox</button>)}
        </div>
      </div>

      {!scene && (
        <div className="rounded-lg border border-dashed border-port-border p-4 text-sm text-port-text space-y-3">
          <p>No greybox yet. Choose a starter, start from a blank room, or describe it below and let a model draft it.</p>
          <button type="button" className={actionButton} onClick={startBlank} disabled={locked || blocked}>
            {busy === 'blank' ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <Plus size={14} aria-hidden="true" />} Start from a blank room
          </button>
          <div className="space-y-2" role="group" aria-label="Start from a starter">
            <h3 className="text-sm font-medium text-port-text">Start from a starter</h3>
            <p className="text-xs text-port-text-muted">Ready-made layouts and camera shots. No AI call needed.</p>
            <div className="grid min-w-0 gap-2 @min-[42rem]:grid-cols-3">
              {GREYBOX_STARTERS.map((starter) => (
                <button key={starter.id} type="button" onClick={() => startStarter(starter)} disabled={locked || blocked}
                  className="min-h-[44px] min-w-0 rounded-lg border border-port-border p-3 text-left hover:border-port-accent/60 disabled:opacity-40">
                  <span className="flex items-center gap-2 text-sm font-medium text-port-text">
                    {busy === starter.id && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
                    {starter.label}
                  </span>
                  <span className="mt-1 block text-xs text-port-text-muted">{starter.description}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {draft && <GreyboxAiDraftPreview ai={ai} locked={locked} blocked={blocked} busy={busy} actionButton={actionButton} />}

      {!locked && <div className="flex flex-wrap items-center gap-2">
        <FilePickerButton accept=".glb,model/gltf-binary" className={actionButton} disabled={blocked || !!manual || !!draft}
          onChange={(event) => attachModel(event.target.files?.[0])}>
          {model ? 'Replace 3D scene (.glb)' : 'Attach 3D scene (.glb)'}
        </FilePickerButton>
        {model && <>
          <ModelRemoval key={`${record.id}:${model.mediaKey}`} disabled={blocked || !!manual || !!draft}
            removing={busy === 'removeModel'} onRemove={removeModel} />
          {saved && <label htmlFor={`${id}-source`} className="text-xs text-port-text-muted">Layout source
            <select id={`${id}-source`} value={saved.source} disabled={blocked || !!manual || !!draft} className="ml-2 min-h-[40px] min-w-0 max-w-full rounded-lg bg-port-bg border border-port-border px-2 text-sm text-port-text"
              onChange={(event) => setSource(event.target.value)}>
              <option value="spec">Layout parts</option><option value="glb">Imported 3D scene</option>
            </select>
          </label>}
        </>}
      </div>}
      {scene?.source === 'glb' && !model && <p role="status" className="text-sm text-port-warning">The 3D scene is missing or hasn’t synced yet. Attach the GLB export to render this layout.</p>}

      {scene && (
        <div className="grid min-w-0 gap-4 @min-[62rem]:grid-cols-[minmax(0,1fr)_minmax(18rem,22rem)]">
          <div className="space-y-3 min-w-0">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <button type="button" ref={scoutButton} aria-pressed={scout} className={actionButton} onClick={() => setScout((value) => !value)}>Scout camera</button>
              {usesModel && modelSrc && <label className="flex min-h-11 items-center gap-2 text-xs">
                <input type="checkbox" checked={sceneMaterials} onChange={(event) => setSceneMaterials(event.target.checked)} /> Scene materials
              </label>}
              {scene.anchors.length > 0 && <label className="flex min-h-11 items-center gap-2 text-xs">
                <input type="checkbox" checked={showStandIns} onChange={(event) => setShowStandIns(event.target.checked)} /> Show stand-ins
              </label>}
              {cameras?.length > 0 && <label className="flex max-w-full flex-wrap items-center gap-2 text-xs">
                Imported camera
                <select value={importedView?.id || ''} onChange={(event) => selectImportedCamera(event.target.value)} className="min-h-11 min-w-0 max-w-full rounded border border-port-border bg-port-bg px-2">
                  <option value="" disabled>Choose a starting view</option>
                  {cameras.map((camera) => <option key={camera.id} value={camera.id}>{camera.label}</option>)}
                </select>
              </label>}
            </div>
            <Suspense fallback={<InlineStatus as="div" iconSize={16} className="h-64 flex items-center justify-center text-sm text-port-text-muted">Loading viewer…</InlineStatus>}>
              <GreyboxViewer key={record.id} ref={viewerRef} scene={editErrors.length ? saved : scene} modelSrc={modelSrc} scout={scout} sceneMaterials={sceneMaterials} showStandIns={showStandIns} onModelCameras={setModelCameras}
                onExitScout={() => { setScout(false); scoutButton.current?.focus(); }} aspect={aspect} focalLengthMm={lens} shotView={shotView}
                activeShot={shot} selected={selected} onSelect={selectItem} onMoveAnchor={!locked && !blocked && !draft && !confirmRemove ? moveAnchor : undefined} />
            </Suspense>
            {scout && <div role="group" aria-label="Move scout camera" className="flex flex-wrap gap-1.5">
              {SCOUT_STEPS.map(([, label, step]) => <button key={label} type="button" className={actionButton} onClick={() => viewerRef.current?.moveScout(step)}>{label}</button>)}
            </div>}
            <div className="grid min-w-0 gap-3 @min-[32rem]:grid-cols-2">
              <label htmlFor={`${id}-lens`} className="text-xs text-port-text-muted">
                Lens: {Math.round(lens)} mm
                <input id={`${id}-lens`} type="range" min="14" max="135" step="1" value={lens} onChange={(e) => setLens(Number(e.target.value))} className="w-full" />
              </label>
              <label htmlFor={`${id}-aspect`} className="text-xs text-port-text-muted">
                Frame
                <select id={`${id}-aspect`} value={aspect} onChange={(e) => setAspect(e.target.value)} className="mt-1 block w-full min-h-[40px] rounded-lg bg-port-bg border border-port-border px-2 text-sm text-port-text">
                  {GREYBOX_ASPECTS.map((a) => <option key={a} value={a}>{a}</option>)}
                </select>
              </label>
            </div>
            <p className="text-xs text-port-text-muted">{scout ? 'Focus the view. Drag to look; use W/A/S/D to move and Q/E to lower or raise the camera. Esc exits. Lens changes framing without moving the camera.' : 'Drag to orbit, scroll to zoom, or right-drag to pan. Drag a stand-in to adjust its floor mark.'} Grid, pins and the crosshair are never captured.</p>
            {usesModel && <p className="text-xs text-port-text-muted">Use a self-contained GLB export from Blender or Three.js. Scene materials preserve exported colors and textures; the preview does not reproduce Blender’s render engine.</p>}
          </div>

          <GreyboxShotsSidebar key={record.id} shots={scene.shots} shot={shot} saved={saved} media={media} canEdit={!draft && !manual && !locked}
            blocked={blocked} busy={busy} actionButton={actionButton} selectShot={selectShot}
            saveNewShot={saveNewShot} updateShotView={updateShotView} captureShot={captureShot}
            recaptureAll={recaptureAll} removeShot={removeShot} setPlate={setPlate} />
        </div>
      )}

      {saved && !draft && !locked && (
        <div className="space-y-3">
          {manual && <div className="rounded-lg border border-port-accent p-3 space-y-2" role="status">
            <p className="text-sm text-port-text">Unsaved layout edits. Save before capturing a shot or using AI.</p>
            {editErrors.length > 0 && <ul className="text-sm text-port-warning" aria-label="Layout errors">{editErrors.map((error) => <li key={error}>{error}</li>)}</ul>}
            <div className="flex flex-wrap gap-2">
              <button type="button" className={actionButton} onClick={saveManual} disabled={blocked || editErrors.length > 0}>Save layout edits</button>
              <button type="button" className={actionButton} onClick={() => setManual(null)} disabled={blocked}>Discard layout edits</button>
            </div>
          </div>}
          <GreyboxEditor scene={manual || saved} shotId={shotId} selected={selected} onSelect={selectItem} onChange={setManual} disabled={blocked || confirmRemove} />
        </div>
      )}

      {!locked && <GreyboxAiDraftCard saved={saved} manual={manual} blocked={blocked} busy={busy} actionButton={actionButton} ai={ai} />}
    </section>
  );
}
