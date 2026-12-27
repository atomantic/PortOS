/** Preview unsaved proportions locally, then rehearse the saved rig in the actual Voice Call renderer. */
import { Suspense, useEffect, useId, useMemo, useState } from 'react';
import { clone } from 'three/addons/utils/SkeletonUtils.js';
import { buildProceduralHumanoidGlb } from '../../../../server/lib/humanoidAvatars/proceduralHumanoidGlb.js';
import { isHumanoidVoiceReady, isRigCamera } from '../../../../server/lib/voice/riggedAvatar.js';
import { AVATAR_CHANNEL_COUNT } from '../../../../server/lib/voice/channels.js';
import usePrefersReducedMotion from '../../hooks/usePrefersReducedMotion';
import { formatBytes } from '../../lib/formatters.js';
import { lazyWithReload } from '../../lib/lazyWithReload';
import { useGLTF } from '../../lib/three/gltf.js';
import { WebGLCanvasGuard } from '../../lib/three/WebGLCanvasGuard.jsx';
import { Box, Check, ChevronRight, Loader2, RotateCcw, ScanFace } from '../icons';
import TabPills, { TabPanel } from '../ui/TabPills';
import UseInVoiceCall from '../voice/UseInVoiceCall.jsx';
import { useAvatarLibrary } from '../voice/useAvatarLibrary';
import VoiceRigCanvas from '../voice/VoiceRigCanvas.jsx';
import { bindVoiceRig } from '../voice/voiceRigModel.js';

const GlbViewer = lazyWithReload(() => import('./GlbViewer'));
const VIEWS = [
  { id: 'model', label: '3D model', icon: Box },
  { id: 'portrait', label: 'Call preview', icon: ScanFace },
];
const EXPRESSIONS = [
  { id: 'idle', label: 'Rest' }, { id: 'speech', label: 'Speech' }, { id: 'open', label: 'Ah' },
  { id: 'round', label: 'Oh' }, { id: 'smile', label: 'Smile' }, { id: 'blink', label: 'Blink' },
];

function useDraftModel(spec) {
  const [draft, setDraft] = useState(null);
  useEffect(() => {
    if (!spec) { setDraft(null); return undefined; }
    // Coalesce slider input. This never writes or starts Blender or a download.
    const timer = setTimeout(() => {
      try {
        const { glb, portraitCamera } = buildProceduralHumanoidGlb(spec);
        const src = URL.createObjectURL(new Blob([glb], { type: 'model/gltf-binary' }));
        setDraft({ src, portraitCamera });
      } catch {
        setDraft({ error: 'Draft preview unavailable. Showing the saved model.' });
      }
    }, 120);
    return () => clearTimeout(timer);
  }, [spec]);
  useEffect(() => () => {
    if (!draft?.src) return;
    useGLTF.clear(draft.src);
    URL.revokeObjectURL(draft.src);
  }, [draft]);
  return spec ? draft : null;
}

function Portrait({ src, framing, expression, reduced, portraitLook, onStudioChange, angle }) {
  // GlbViewer and this preview share a URL-keyed asset. Only the clone's
  // skeleton and morph weights may change while auditioning expressions.
  const asset = useGLTF(src);
  const model = useMemo(() => bindVoiceRig(clone(asset.scene), asset.asset?.extras?.portraitCamera), [asset]);
  useEffect(() => {
    // An imported rig can expose fit controls without the DCC skin and eye maps.
    if (!onStudioChange || (!model.portrait && !model.fitKeys?.length)) return undefined;
    onStudioChange({ src, camera: model.portrait?.camera, fitKeys: model.fitKeys });
    return () => onStudioChange(null);
  }, [model, onStudioChange, src]);
  useEffect(() => () => {
    model.scene.traverse(node => node.skeleton?.dispose());
  }, [model]);
  return <VoiceRigCanvas model={model} framing={framing} expression={expression} idleEnabled={!reduced}
    portraitLook={portraitLook} angle={angle} />;
}

function PortraitSurface({ src, framing, expression, portraitLook, onStudioChange, angle, wide }) {
  const reduced = usePrefersReducedMotion();
  return (
    <div className="grid size-full place-items-center rounded-xl border border-port-border bg-port-bg [container-type:size]">
      <div className={`relative overflow-hidden rounded-xl bg-radial from-port-border to-port-bg ${wide ? 'size-full' : 'aspect-square w-[min(100cqw,100cqh)]'}`}>
        <WebGLCanvasGuard resetKey={src} onError={() => useGLTF.clear(src)}>
          <Portrait src={src} framing={framing} expression={expression} reduced={reduced}
            portraitLook={portraitLook} onStudioChange={onStudioChange} angle={angle} />
        </WebGLCanvasGuard>
        {wide && (
          <div aria-hidden="true" className="pointer-events-none absolute inset-0 m-auto size-[min(100cqw,100cqh)] shadow-[0_0_0_100vmax_rgb(0_0_0/0.24)]" />
        )}
      </div>
    </div>
  );
}

export function HumanoidStarter({ presets, onCreate, busy }) {
  const [id, setId] = useState('voice-host');
  const preset = presets.find(p => p.id === id) ?? presets[0];
  const draft = useDraftModel(preset.spec);
  const [expression, setExpression] = useState('idle');
  return (
    <section aria-label="Starter portraits" className="col-span-full mx-auto flex w-full max-w-4xl shrink-0 flex-col gap-4 @min-[50rem]/editor:overflow-y-auto @min-[50rem]/editor:flex-row @min-[50rem]/editor:items-center">
      <div className="h-[clamp(16rem,42dvh,30rem)] shrink-0 @min-[50rem]/editor:h-[min(100%,30rem)] @min-[50rem]/editor:w-1/2">
        <Suspense fallback={<p role="status">Preparing preview…</p>}>
          {draft?.src && <PortraitSurface src={draft.src} framing={draft.portraitCamera} expression={expression} />}
          {draft?.error && <p role="status">Preview unavailable.</p>}
        </Suspense>
      </div>
      <div className="min-w-0 space-y-4">
        <h3 className="text-lg font-semibold">Choose a starting face</h3>
        <div className="flex flex-wrap gap-2">
          {presets.map(p => (
            <button key={p.id} type="button" aria-pressed={p.id === preset.id} disabled={busy} onClick={() => setId(p.id)}
              className={`port-btn ${p.id === preset.id ? 'port-btn-tint' : 'port-btn-secondary'} text-xs`}>
              {p.label}
            </button>
          ))}
        </div>
        <p className="text-sm text-port-text-muted">{preset.description}</p>
        <TabPills variant="filter" size="xs" tabs={EXPRESSIONS} activeTab={expression} onChange={setExpression} ariaLabel="Test expression" />
        <p className="text-xs text-port-text-muted">These starter faces use stylized procedural models. Try an expression before creating one.</p>
        <button type="button" disabled={busy} className="port-btn port-btn-primary" onClick={() => onCreate(preset.spec)}>
          {busy ? 'Creating…' : 'Create avatar'}
        </button>
      </div>
    </section>
  );
}

function CameraControls({ base, framing, onChange }) {
  const [x, y, z] = base.target;
  const controls = [
    ['Zoom', 100 * base.height / framing.height, 45, 180, value => ({ ...framing, height: base.height * 100 / value })],
    ['Horizontal', 100 * (framing.target[0] - x) / base.height, -60, 60, value => ({ ...framing, target: [x + base.height * value / 100, framing.target[1], z] })],
    ['Vertical', 100 * (framing.target[1] - y) / base.height, -80, 80, value => ({ ...framing, target: [framing.target[0], y + base.height * value / 100, z] })],
  ];
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
      {controls.map(([label, value, min, max, change]) => (
        <label key={label} className="flex min-w-0 grow basis-28 flex-col text-xs text-port-text-muted">
          <span className="flex justify-between gap-1">{label}<span className="font-mono">{Math.round(value)}%</span></span>
          <input aria-label={`Portrait ${label.toLowerCase()}`} type="range" className="h-6 w-full accent-port-accent" min={min} max={max}
            value={Math.round(value)} onChange={e => onChange(change(Number(e.target.value)))} />
        </label>
      ))}
      <button type="button" className="port-btn port-btn-secondary text-xs" onClick={() => onChange(null)}>
        <RotateCcw size={13} /> Reset framing
      </button>
    </div>
  );
}

export function HumanoidBuildStatusBanner({ operation, onCancel, onDismiss }) {
  if (!operation) return null;
  if (operation.status === 'failed') {
    return (
      <div role="alert" data-testid="build-status-banner"
        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-port-error bg-port-card px-3 py-2 text-xs">
        <p className="min-w-0 flex-1 font-medium text-port-error-text">
          {operation.error || 'The avatar update could not be completed.'}
        </p>
        <div className="flex shrink-0 items-center gap-1.5">
          {operation.retry && (
            <button type="button" className="port-btn port-btn-secondary text-xs" onClick={operation.retry}>
              Retry
            </button>
          )}
          {onDismiss && (
            <button type="button" className="port-btn port-btn-ghost text-xs" onClick={onDismiss}>
              Dismiss
            </button>
          )}
        </div>
      </div>
    );
  }
  if (operation.status !== 'running') return null;
  return (
    <div data-testid="build-status-banner"
      className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-port-accent/50 bg-port-card px-3 py-2 text-xs text-port-text">
      <div role="status" className="flex min-w-0 flex-1 items-center gap-2">
        <Loader2 size={14} aria-hidden="true" className="shrink-0 animate-spin text-port-accent" />
        <span className="min-w-0 truncate">{operation.stage || 'Building 3D model…'}</span>
      </div>
      {onCancel && (
        <button type="button" className="port-btn port-btn-secondary shrink-0 text-xs" onClick={onCancel}>
          Cancel
        </button>
      )}
    </div>
  );
}

export default function HumanoidPreview({
  avatar, draftSpec, busy, operation, onCancelOperation, onDismissOperation,
  dirty, backend, initialChannel, onSave, onRevert, studio, onStudioChange,
}) {
  const isBusy = Boolean(busy || operation?.status === 'running');
  const { build, id, spec, modelUrl } = avatar;
  const ready = isHumanoidVoiceReady(build);
  // Keep one heavy model across both views. A rebuild or a new selection
  // must release the previous URL from the shared GLTF cache.
  useEffect(() => () => useGLTF.clear(modelUrl), [modelUrl]);
  const validChannel = Number.isInteger(initialChannel) && initialChannel > 0 && initialChannel <= AVATAR_CHANNEL_COUNT;
  const [view, setView] = useState((validChannel || build.backend === 'metahuman') && ready ? 'portrait' : 'model');
  const [expression, setExpression] = useState('idle');
  const [angle, setAngle] = useState(0);
  const [showFraming, setShowFraming] = useState(false);
  const [channelIndex, setChannelIndex] = useState(validChannel ? initialChannel - 1 : null);
  const [crop, setCrop] = useState(null);
  const { data } = useAvatarLibrary(ready);
  const index = channelIndex ?? data?.active;
  const rig = data?.channels[index]?.rig;
  const assignedCamera = rig?.humanoidAvatarId === id ? rig.camera : null;
  const camera = crop && crop.src === modelUrl && crop.index === index ? crop.camera : assignedCamera;
  const metahuman = build.backend === 'metahuman';
  const reshaping = dirty && !metahuman && (backend !== (build.requestedBackend || build.backend)
    || ['body', 'skin', 'face', 'outfit', 'hair', 'style'].some(key => draftSpec[key] !== spec[key]));
  const draft = useDraftModel(reshaping ? draftSpec : null);
  const src = draft?.src || modelUrl;
  const inspection = view === 'portrait' && studio?.src === src ? studio : null;
  const studioCamera = inspection?.camera;
  const base = draft?.portraitCamera ?? studioCamera ?? build.portraitCamera;
  const framing = draft?.src ? base : camera ?? base;
  const prefix = useId();
  const activeView = ready ? view : 'model';
  const portrait = activeView === 'portrait';
  const mapped = build.mappedMorphs ? Object.keys(build.mappedMorphs).length : build.morphCount;
  const load = <p role="status" className="m-auto text-sm text-port-text-muted">Loading 3D model…</p>;

  return (
    <section aria-label="Avatar preview" className="flex min-h-0 min-w-0 shrink-0 flex-col gap-2 @min-[50rem]/editor:order-last @min-[50rem]/editor:overflow-y-auto">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <TabPills tabs={ready ? VIEWS : VIEWS.slice(0, 1)} activeTab={activeView} controlsIdPrefix={prefix} onChange={setView}
          ariaLabel="Avatar view" variant="pills" size="sm" />
        {inspection && (
          <div className="flex flex-wrap items-center justify-center gap-2 text-xs text-port-text-muted">
            <label className="flex min-w-0 items-center gap-2">
              <span className="hidden @min-[50rem]/editor:inline">Inspect angle</span>
              <input aria-label="Inspect angle" type="range" min="-75" max="75" value={angle}
                className="h-6 w-20 accent-port-accent @min-[24rem]/editor:w-28" onChange={e => setAngle(Number(e.target.value))} />
              <span className="w-9 font-mono">{angle}°</span>
            </label>
            <button type="button" className="port-btn port-btn-secondary text-xs" disabled={!angle}
              onClick={() => setAngle(0)}>Front</button>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {studioCamera && (
            <button type="button" aria-expanded={showFraming} className="port-btn port-btn-secondary text-xs"
              onClick={() => setShowFraming(open => !open)}>Framing</button>
          )}
          {dirty && (
            <button type="button" disabled={isBusy} onClick={onRevert} className="port-btn port-btn-secondary text-xs">
              <RotateCcw size={13} /> Revert
            </button>
          )}
          {!metahuman && (
            <button type="button" disabled={isBusy || !dirty} onClick={onSave}
              className={`port-btn ${dirty ? 'port-btn-primary' : 'port-btn-secondary'} text-xs`}>
              {dirty ? (reshaping ? 'Rebuild 3D Model' : 'Save details') : <><Check size={14} /> 3D Model Up to Date</>}
            </button>
          )}
        </div>
      </div>
      <HumanoidBuildStatusBanner operation={operation} onCancel={onCancelOperation} onDismiss={onDismissOperation} />
      <TabPanel prefix={prefix} tabId={activeView} className="relative flex h-[clamp(16rem,41dvh,30rem)] min-h-[16rem] min-w-0 flex-col @min-[50rem]/editor:flex-1">
        <Suspense fallback={load}>
          {portrait ? (
            <PortraitSurface src={src} framing={framing} expression={expression} portraitLook={draftSpec?.portraitLook}
              onStudioChange={metahuman ? onStudioChange : undefined} angle={angle} wide={Boolean(studioCamera)} />
          ) : <GlbViewer src={src} modelKey={modelUrl} downloadName={`${id}${draft?.src ? '-draft' : ''}.glb`} fill />}
        </Suspense>
      </TabPanel>
      {dirty && <p role="status" className="text-xs text-port-warning">
        {draft?.error || (reshaping ? 'Quick preview uses the procedural model. Rebuild to apply your changes.' : 'Save your changes before assigning this avatar.')}
      </p>}
      {portrait && (
        <div className="space-y-2 rounded-xl border border-port-border bg-port-card p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-port-text-muted">{angle ? 'Calls use the front view' : studioCamera ? 'Center square is the call frame' : 'Silent face test'}</span>
            <TabPills variant="filter" size="xs" tabs={EXPRESSIONS} activeTab={expression} onChange={setExpression} ariaLabel="Test expression" />
          </div>
          {(!studioCamera || showFraming) && isRigCamera(base) && !reshaping && (
            <CameraControls base={base} framing={framing} onChange={value => setCrop({ src: modelUrl, index, camera: value })} />
          )}
        </div>
      )}
      <div className="space-y-2 rounded-xl border border-port-border bg-port-card p-3">
        {ready ? (
          <UseInVoiceCall source={{ humanoidAvatarId: id }} camera={camera} disabled={isBusy || dirty} index={index}
            onAssigned={() => setCrop(current => current === crop ? null : current)} onSelectChannel={value => { setChannelIndex(value); setCrop(null); }} />
        ) : (
          <p className="text-sm text-port-warning">Voice Call needs an export with jaw movement and at least three more distinct speech shapes. You can still use this model in Cast.</p>
        )}
        {!studioCamera && (
          <details className="group border-t border-port-border pt-2 text-xs text-port-text-muted" data-testid="preview-technical-details">
            <summary className="flex cursor-pointer list-none items-center justify-between text-xs font-medium text-port-text-muted hover:text-port-text">
              <span>Technical details</span>
              <ChevronRight size={14} aria-hidden="true" className="transition-transform group-open:rotate-90" />
            </summary>
            <div className="mt-2 flex flex-wrap justify-between gap-x-3 gap-y-1 font-mono text-[11px] text-port-text-muted">
              <span>{build.skeleton} · {build.boneCount} bones · {mapped}/19 face controls</span>
              <span>{build.backend} · {build.license} · {formatBytes(build.byteLength)}</span>
            </div>
          </details>
        )}
      </div>
    </section>
  );
}
