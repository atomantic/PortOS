import { Suspense, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { AmbientLight, Box3, Color, DirectionalLight } from 'three';
import { clone as cloneSkinnedScene } from 'three/addons/utils/SkeletonUtils.js';
import { Bounds, useBounds } from '../../lib/three/bounds.jsx';
import { ThreeCanvas } from '../../lib/three/canvas.jsx';
import { WebGLCanvasGuard } from '../../lib/three/WebGLCanvasGuard.jsx';
import { OrbitControls } from '../../lib/three/controls.jsx';
import { Environment } from '../../lib/three/environment.jsx';
import { GltfPrimitive, useGLTF } from '../../lib/three/gltf.js';
import { Light } from '../../lib/three/primitives.jsx';
import { useThree } from '../../lib/three/sceneContext.jsx';
import { AlertTriangle, Download, Lightbulb, Loader2, PersonStanding, RefreshCw, Rotate3d, SlidersHorizontal } from '../icons';
import ErrorBoundary from '../ErrorBoundary';
import TabPills, { TabPanel } from '../ui/TabPills';
import { glbErrorText, glbFailureHint } from '../../lib/glbFailure';
import { createGlbPoser } from '../../lib/glbPose';
import { findGlbHumanoidRig, mergeGlbPoseRotations } from './glbHumanoidPose.js';
import GlbPoseScene, { GLB_POSE_HANDLES } from './GlbPoseScene.jsx';
import GlbPosePanel from './GlbPosePanel.jsx';
import { lazyWithReload } from '../../lib/lazyWithReload';
import {
  cloneSetup, getPreset, presetSetup, sameLighting,
} from '../../lib/studioLighting.js';
import {
  deleteSavedSetup, modelKeyForSrc, readSavedSetups, saveStudioSetup, savedSetupsForModel,
} from '../../lib/studioLightingStorage.js';

// The studio lighting lab loads only when it is opened, so the plain preview
// does not pay for it.
const StudioLightingRig = lazyWithReload(() => import('./StudioLightingRig.jsx'));
const StudioLightingPanel = lazyWithReload(() => import('./StudioLightingPanel.jsx'));

/** Hands the canvas's renderer, scene and camera to `handleRef` for PNG capture. */
function CanvasHandle({ handleRef }) {
  const gl = useThree((state) => state.gl);
  const scene = useThree((state) => state.scene);
  const camera = useThree((state) => state.camera);
  useEffect(() => {
    handleRef.current = { gl, scene, camera };
    return () => { handleRef.current = null; };
  }, [handleRef, gl, scene, camera]);
  return null;
}

/**
 * Renders the current frame and returns a PNG data URL with the backdrop
 * painted in (the canvas itself is alpha-clear) and monochrome applied.
 */
function captureStudioPng(handle, { background = '#000000', monochrome = false } = {}) {
  if (!handle?.gl) return null;
  const { gl, scene, camera } = handle;
  const gizmos = scene.children.filter((child) => child.visible && child.userData?.[GLB_POSE_HANDLES]);
  try {
    for (const gizmo of gizmos) gizmo.visible = false;
    gl.render(scene, camera);
  } finally {
    for (const gizmo of gizmos) gizmo.visible = true;
  }
  const source = gl.domElement;
  const output = document.createElement('canvas');
  output.width = source.width;
  output.height = source.height;
  const context = output.getContext('2d');
  if (!context) return null;
  context.fillStyle = background;
  context.fillRect(0, 0, output.width, output.height);
  if (monochrome) context.filter = 'grayscale(1)';
  context.drawImage(source, 0, 0);
  return output.toDataURL('image/png');
}

function downloadDataUrl(url, filename) {
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

const DEFAULT_BACKGROUND = '#050505';
const ENVIRONMENT_HDRI = '/hdri/studio-small-08-1k.hdr';
const ENVIRONMENT_BACKGROUND_BLUR = 0.2;
// Canvas beside the inspector on wide containers. The inspector stops growing
// once its controls fit, so extra width goes to the model.
const SIDE_DOCK_GRID = '@2xl:grid @2xl:grid-cols-[minmax(0,1fr)_clamp(18rem,40%,26rem)] @2xl:grid-rows-[minmax(0,1fr)]';
const MAX_POSE_UNDO = 25;
const REST_QUATERNION = [0, 0, 0, 1];
const INSPECTOR_TABS = [
  { id: 'pose', label: 'Pose', icon: PersonStanding },
  { id: 'studio', label: 'Lighting', icon: Lightbulb },
];

const sameQuaternion = (left = REST_QUATERNION, right = REST_QUATERNION) => (
  left.length === 4 && right.length === 4
  && left[0] === right[0] && left[1] === right[1] && left[2] === right[2] && left[3] === right[3]
);

function rotationsEqual(left, right) {
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (!sameQuaternion(left[key], right[key])) return false;
  }
  return true;
}

function pushPoseHistory(previous, nextRotations, recordHistory = true) {
  if (!previous || rotationsEqual(previous.rotations, nextRotations)) return previous;
  const undoStack = recordHistory
    ? [...(previous.undoStack ?? []), previous.rotations].slice(-MAX_POSE_UNDO)
    : (previous.undoStack ?? []);
  return { ...previous, rotations: nextRotations, undoStack };
}

// Reusable viewer for a generated `.glb` mesh: `useGLTF` loads the model,
// `Bounds fit` frames it regardless of the source's scale, `OrbitControls` lets
// the user rotate/zoom, and a Download button saves the raw `.glb`. Deliberately
// backend-agnostic — it takes a plain `src` URL, so the image→3D generate flow
// (#2952) and any future detail route can mount it by pointing at the landed
// asset. Renders nothing without a `src`.

// Derive a friendly download filename from the asset URL when the caller doesn't
// supply one (`/data/models3d/robot-a1b2.glb` → `robot-a1b2.glb`).
function filenameFromSrc(src) {
  const tail = String(src || '').split('?')[0].split('#')[0].split('/').pop();
  return tail && tail.toLowerCase().endsWith('.glb') ? tail : 'model.glb';
}

const opaqueMaterial = (material) => {
  if (!material?.clone) return material;
  const clone = material.clone();
  clone.transparent = false;
  clone.opacity = 1;
  clone.alphaTest = 0;
  clone.depthWrite = true;
  clone.needsUpdate = true;
  return clone;
};

// GLBs generated before the server-side opaque-export fix remain in users'
// libraries. Clone before overriding their materials so the URL-keyed loader
// cache stays pristine for any other consumer that intentionally wants alpha.
export function cloneGlbSceneWithOpaqueMaterials(scene) {
  const clone = cloneSkinnedScene(scene);
  clone.traverse((object) => {
    if (!object?.isMesh || !object.material) return;
    object.material = Array.isArray(object.material)
      ? object.material.map(opaqueMaterial)
      : opaqueMaterial(object.material);
  });
  return clone;
}

// The glTF node a mesh came from: the loader keeps the authored name in
// `userData.name` (`name` itself is sanitized for animation bindings, dropping
// dots). A node with several materials becomes a Group of unnamed meshes.
function ownerNodeName(mesh) {
  for (let object = mesh; object; object = object.parent) if (object.userData?.name) return object.userData.name;
  return mesh.name;
}

/**
 * Show only the meshes of the node named `nodeName`; returns the function that
 * shows the rest again and the isolated part's bounds. Layers, not `visible`:
 * hiding a parent part through `visible` would hide the child part on display.
 * A name no mesh carries isolates nothing (`box` null).
 */
export function isolateGlbNode(scene, nodeName) {
  const meshes = [];
  scene.traverse((object) => { if (object.isMesh) meshes.push(object); });
  const kept = meshes.filter((mesh) => ownerNodeName(mesh) === nodeName);
  if (!kept.length) return { box: null, restore: () => {} };
  scene.updateWorldMatrix(true, true);
  const box = new Box3();
  for (const mesh of kept) {
    mesh.geometry.computeBoundingBox();
    box.union(mesh.geometry.boundingBox.clone().applyMatrix4(mesh.matrixWorld));
  }
  const hidden = meshes.filter((mesh) => !kept.includes(mesh)).map((mesh) => ({ mesh, mask: mesh.layers.mask }));
  for (const { mesh } of hidden) mesh.layers.disableAll();
  return { box, restore: () => { for (const { mesh, mask } of hidden) mesh.layers.mask = mask; } };
}

// The cached scene is shared, so the cleanup puts every mesh back.
function NodeIsolation({ scene, nodeName }) {
  const bounds = useBounds();
  // Bounds re-fits the whole model from a layout effect (first paint, resize); a later passive effect keeps the part framed.
  const size = useThree((state) => state.size);
  useEffect(() => {
    if (!nodeName) return undefined;
    const { box, restore } = isolateGlbNode(scene, nodeName);
    if (!box) return undefined;
    bounds.refresh(box).clip().fit();
    return () => {
      restore();
      bounds.refresh(scene).clip().fit();
    };
  }, [bounds, scene, nodeName, size]);
  return null;
}

const HIGHLIGHTS = [0xff8a1f, 0x19c3ff];

/** Tint the meshes of the named nodes, each its own color; returns the function that puts their materials back. */
export function highlightGlbNodes(scene, nodeNames) {
  const tinted = [];
  scene.traverse((mesh) => {
    const index = mesh.isMesh ? nodeNames.indexOf(ownerNodeName(mesh)) : -1;
    if (index < 0) return;
    const color = new Color(HIGHLIGHTS[index % HIGHLIGHTS.length]);
    const tint = (material) => {
      const clone = material.clone();
      clone.color?.lerp(color, 0.6);
      clone.emissive?.copy(color);
      if (clone.emissive) clone.emissiveIntensity = 0.35;
      return clone;
    };
    const original = mesh.material;
    mesh.material = Array.isArray(original) ? original.map(tint) : tint(original);
    tinted.push({ mesh, original });
  });
  return () => {
    for (const { mesh, original } of tinted) {
      for (const material of [mesh.material].flat()) material.dispose();
      mesh.material = original;
    }
  };
}

// Poses the scene by its own clips; unmounting puts the shared cached scene back.
function ScenePose({ scene, animations, pose }) {
  const poser = useRef(null);
  useEffect(() => {
    poser.current = createGlbPoser(scene, animations);
    return () => {
      poser.current.dispose();
      poser.current = null;
    };
  }, [scene, animations]);
  useEffect(() => { poser.current?.seek(pose); }, [pose, scene, animations]);
  return null;
}

function NodeHighlight({ scene, nodeNames }) {
  useEffect(() => highlightGlbNodes(scene, nodeNames), [scene, nodeNames]);
  return null;
}

function GlbModel({ src, forceOpaque, onSceneLoaded, onMeshReady, isolateNode, pose, highlightNodes, onRig, poseDraft, poseOpen, onSelectJoint, onEditPose }) {
  // `useGLTF` keys the loader cache on the URL, so a new generation (a new
  // `src`) parses fresh while revisiting the same mesh reuses the cache — no
  // manual cache-clear needed (clearing on unmount would force a full multi-MB
  // re-fetch every time the viewer remounts for the same URL).
  const { scene, animations } = useGLTF(src);
  const rig = useMemo(() => findGlbHumanoidRig(scene), [scene]);
  const editable = Boolean(rig && poseDraft);
  // Neither an edited pose nor a caller's clip poses may mutate the URL cache.
  const hasClipPose = Boolean(pose);
  const renderedScene = useMemo(() => {
    if (!forceOpaque && !editable && !hasClipPose) return scene;
    const clone = forceOpaque ? cloneGlbSceneWithOpaqueMaterials(scene) : cloneSkinnedScene(scene);
    if (editable) {
      // The GLB's rest-pose bounds can be stale after moving the limbs.
      clone.traverse((node) => { if (node.isSkinnedMesh) node.frustumCulled = false; });
    }
    return clone;
  }, [forceOpaque, scene, editable, hasClipPose]);
  useEffect(() => {
    onRig(src, rig);
    return () => onRig(src, null);
  }, [onRig, src, rig]);
  useEffect(() => {
    if (renderedScene === scene) return undefined;
    return () => {
      const skeletons = new Set();
      renderedScene.traverse((node) => {
        if (node.isSkinnedMesh && node.skeleton) skeletons.add(node.skeleton);
        if (forceOpaque && node.isMesh && node.material) {
          for (const material of [node.material].flat()) material.dispose?.();
        }
      });
      for (const skeleton of skeletons) skeleton.dispose();
    };
  }, [forceOpaque, renderedScene, scene]);
  // Hand the DISPLAYED graph (post force-opaque clone) to the parent, so a
  // consumer that re-serializes it — the AR/USDZ export — ships what the user is
  // actually looking at rather than a differently-materialed original. Cleared on
  // unmount/src change because the effect above disposes this clone's materials:
  // a retained handle would then serialize a scene whose textures are gone.
  useEffect(() => {
    onMeshReady?.(src, true);
    return () => onMeshReady?.(src, false);
  }, [onMeshReady, src]);
  useEffect(() => {
    onSceneLoaded?.(renderedScene);
    return () => onSceneLoaded?.(null);
  }, [onSceneLoaded, renderedScene]);
  return (
    <>
      <GltfPrimitive object={renderedScene} />
      {pose && !editable && <ScenePose scene={renderedScene} animations={animations} pose={pose} />}
      {editable && (
        <GlbPoseScene
          model={renderedScene}
          rotations={poseDraft.rotations}
          selected={poseDraft.joint}
          showHandles={poseOpen}
          onSelect={onSelectJoint}
          onEdit={onEditPose}
        />
      )}
      {highlightNodes?.length > 0 && <NodeHighlight scene={renderedScene} nodeNames={highlightNodes} />}
      {isolateNode !== undefined && <NodeIsolation scene={renderedScene} nodeName={isolateNode} />}
    </>
  );
}

// The asset loader prefixes every load failure with "Could not load <url>", so this is what
// separates "the bytes never arrived" from a failure thrown after the mesh was
// already parsed (context loss, a throw downstream of the load). Only the former
// justifies evicting the loader cache on retry — see retryLoad.
const isLoadFailure = (error) => /^Could not load/i.test(glbErrorText(error));

function GlbLoadFailure({ error, onRetry }) {
  const hint = glbFailureHint(error);
  return (
    // Media overlay tokens keep the failure text legible over the user-picked backdrop in either theme.
    // Deliberately not `ui/Banner`: its `bg-port-error/10` tint is built to sit
    // on a page, not over an arbitrary canvas backdrop.
    <div
      data-testid="glb-load-error"
      role="alert"
      className="port-media-overlay absolute inset-0 flex flex-col items-center justify-center gap-2 p-4 text-center"
    >
      <AlertTriangle className="h-6 w-6 text-port-error" aria-hidden="true" />
      <p className="text-sm font-medium">This 3D model could not be loaded</p>
      {hint && <p className="max-w-sm text-xs text-port-text-muted">{hint}</p>}
      <p className="max-w-full break-all font-mono text-[10px] leading-snug text-port-text-muted">
        {glbErrorText(error)}
      </p>
      <button
        type="button"
        onClick={onRetry}
        className="port-media-overlay-item mt-1 inline-flex items-center gap-1.5 rounded-md border border-port-border px-3 py-1.5 text-xs font-medium"
      >
        <RefreshCw className="h-3.5 w-3.5" /> Retry
      </button>
    </div>
  );
}

function LightingControl({ label, max, value, onChange }) {
  return (
    <label className="flex items-center gap-2">
      <span className="w-20">{label}</span>
      <input
        type="range"
        min="0"
        max={max}
        step="0.1"
        value={value}
        onChange={(event) => onChange(Number(event.target.value))}
        aria-label={`${label} light`}
        className="min-w-0 flex-1 accent-port-accent"
      />
      <output className="w-7 text-right tabular-nums text-port-text-muted">{value.toFixed(1)}</output>
    </label>
  );
}

// `downloadHref` (optional) overrides where the Download button points — pass a
// dedicated asset endpoint that sets its own `Content-Disposition` filename, so
// the server owns the name instead of the client re-deriving it. Falls back to
// `src` with a filename inferred from the URL.
export default function GlbViewer({
  src,
  // Optional stable storage/session key (defaults to `modelKeyForSrc(src)`).
  // Callers that swap `src` to transient `blob:` draft URLs pass the saved
  // model's URL so pose state and saved presets survive draft rebuilds.
  modelKey: modelKeyProp,
  downloadHref,
  downloadName,
  className = '',
  forceOpaque = false,
  initialBackground = DEFAULT_BACKGROUND,
  // Called with the loaded three.js object graph once the GLB parses, and with
  // `null` when it unloads. Must be referentially stable (a `useState` setter or a
  // `useCallback`) — an inline arrow re-fires the effect on every render.
  onSceneLoaded,
  // The glTF node to show alone and frame; null shows the whole model. Omit it
  // on a viewer that never isolates parts.
  isolateNode,
  // `{ clipName: 0-1 }`: holds the model where those of its clips are, side by side. Memoize it.
  pose,
  // Names of glTF nodes to tint. Memoize it.
  highlightNodes,
  // Fill a parent that has its own height instead of sizing the canvas square
  // from its width. The canvas then takes whatever height the toolbar and the
  // studio lighting panel leave, so opening the panel never pushes the canvas
  // out of a clipped parent. The parent must give the viewer a definite height.
  fill = false,
}) {
  const backgroundInputId = useId();
  const canvasHandle = useRef(null);
  const rootRef = useRef(null);
  // Mutually exclusive lighting mode: `'none'`, `'preview'`, or `'studio'`.
  // Preview display settings and Studio lighting never open together because
  // Studio lighting replaces the preview rig, backdrop, and HDRI settings.
  const [lightingMode, setLightingMode] = useState('none');
  const controlsOpen = lightingMode === 'preview';
  const studioOpen = lightingMode === 'studio';
  const [loadedSrc, setLoadedSrc] = useState(null);
  const onMeshReady = useCallback((source, ready) => {
    setLoadedSrc((previous) => (ready ? source : (previous === source ? null : previous)));
  }, []);
  const modelKey = modelKeyForSrc(modelKeyProp || src);
  const [loadedRig, setLoadedRig] = useState(null);
  const [poseSession, setPoseSession] = useState(null);
  const [activeInspectorTab, setActiveInspectorTab] = useState('studio');
  const inspectorTabPrefix = useId();
  const onRig = useCallback((source, rig) => setLoadedRig(rig ? { source, rig } : null), []);
  const supportedRig = loadedRig && loadedRig.source === src ? loadedRig.rig : null;
  const poseDraft = supportedRig && poseSession?.modelKey === modelKey ? poseSession : null;
  const poseOpen = Boolean(poseDraft?.open);
  const panelOpen = studioOpen || poseOpen;
  const bothPanelsOpen = poseOpen && studioOpen;
  const visibleInspectorTab = bothPanelsOpen ? activeInspectorTab : (poseOpen ? 'pose' : 'studio');
  const selectJoint = (joint) => setPoseSession((previous) => (previous ? { ...previous, joint } : previous));
  const editPose = (changes, { recordHistory = true } = {}) => setPoseSession((previous) => {
    if (!previous) return previous;
    const nextRotations = mergeGlbPoseRotations(previous.rotations, changes, previous.mirror ? supportedRig : null);
    return pushPoseHistory(previous, nextRotations, recordHistory);
  });
  const replacePose = (rotations) => setPoseSession((previous) => pushPoseHistory(previous, rotations));
  const undoPose = () => setPoseSession((previous) => {
    if (!previous?.undoStack?.length) return previous;
    const undoStack = previous.undoStack.slice(0, -1);
    const rotations = previous.undoStack[previous.undoStack.length - 1];
    return { ...previous, rotations, undoStack };
  });
  const [studioSetup, setStudioSetup] = useState(() => presetSetup('studio'));
  const [selectedLightId, setSelectedLightId] = useState(null);
  const [soloLightId, setSoloLightId] = useState(null);
  const [learnOpen, setLearnOpen] = useState(false);
  const [showGizmos, setShowGizmos] = useState(false);
  const [compare, setCompare] = useState({ active: false, setup: null, image: null, label: '', wipe: 50, show: 'split' });
  const [savedSetups, setSavedSetups] = useState([]);
  const [exportError, setExportError] = useState(null);
  const controlsPanelId = useId();
  const [background, setBackground] = useState(initialBackground);
  const [ambientIntensity, setAmbientIntensity] = useState(0.6);
  const [keyIntensity, setKeyIntensity] = useState(1.2);
  const [fillIntensity, setFillIntensity] = useState(0.4);
  // The image-based lighting is strong enough to flatten the three light
  // sliders when left at full strength — exposing it as its own control is what
  // makes Ambient/Key/Fill visibly matter (dial it to 0 for lights-only).
  const [environmentIntensity, setEnvironmentIntensity] = useState(0.6);
  const [showEnvironmentBackground, setShowEnvironmentBackground] = useState(true);
  // A load failure is stored WITH the src it belongs to, so pointing the viewer
  // at a different mesh drops the panel without an effect — and one record's
  // failure never sticks to the next one.
  const [failure, setFailure] = useState(null);
  // The HDRI degrades on its own (see the boundary around <Environment>), but the
  // two controls that drive it would keep sitting in the panel doing nothing —
  // exactly the dead-knob shape this change exists to remove.
  const [environmentFailed, setEnvironmentFailed] = useState(false);
  // While comparing and showing A, the pinned setup is rendered instead of the live one.
  const renderedSetup = studioOpen && compare.active && compare.show === 'a' && compare.setup ? compare.setup : studioSetup;
  const savedForModel = useMemo(() => savedSetupsForModel(savedSetups, modelKey), [savedSetups, modelKey]);
  const studioModified = !!getPreset(studioSetup.presetId) && !sameLighting(studioSetup, getPreset(studioSetup.presetId).setup);
  // Opening the editor adds a panel under the canvas. On a scrolling page the
  // browser then scrolls a focused preset into view, which pushes the canvas
  // off the top and leaves only the model's feet showing. Bring the viewer back
  // to the top of its scroll area; the panel scrolls on its own below the canvas.
  // Beside the canvas (the grid layout) the panel pushes nothing, so the page
  // only moves when part of the viewer is out of view.
  useEffect(() => {
    if (!panelOpen || fill) return undefined;
    const reveal = () => {
      const root = rootRef.current;
      if (!root) return;
      const sideDocked = getComputedStyle(root.firstElementChild).display === 'grid';
      root.scrollIntoView({ block: sideDocked ? 'nearest' : 'start', behavior: 'instant' });
    };
    // After the panel has laid out and the browser has scrolled the focused
    // control into view, so this correction is the last scroll.
    const frame = requestAnimationFrame(reveal);
    const timer = setTimeout(reveal, 250);
    return () => {
      cancelAnimationFrame(frame);
      clearTimeout(timer);
    };
  }, [panelOpen, fill]);

  const captureCurrent = useCallback((setup) => captureStudioPng(canvasHandle.current, {
    background: setup.backdrop ? setup.background : background,
    monochrome: setup.monochrome,
  }), [background]);

  const loadError = failure?.src === src ? failure.error : null;
  const meshReady = loadedSrc === src && !loadError;

  const pinCompare = useCallback((setup, label) => {
    if (!meshReady) return;
    const image = captureCurrent(setup);
    setCompare((previous) => ({ ...previous, active: true, setup: cloneSetup(setup), image, label, show: 'split' }));
  }, [captureCurrent, meshReady]);

  const applyStudioSetup = (next) => {
    setStudioSetup(cloneSetup(next));
    setSoloLightId(null);
    setSelectedLightId(null);
  };

  const togglePreviewControls = () => {
    if (studioOpen) {
      setCompare((previous) => ({ ...previous, active: false }));
      setSoloLightId(null);
    }
    setLightingMode(controlsOpen ? 'none' : 'preview');
  };

  const toggleStudioLighting = () => {
    if (studioOpen) {
      setCompare((previous) => ({ ...previous, active: false }));
      setSoloLightId(null);
      setLightingMode('none');
    } else {
      setSavedSetups(readSavedSetups());
      setLightingMode('studio');
      setActiveInspectorTab('studio');
    }
  };

  const exportPng = () => {
    if (!meshReady) return;
    const url = studioOpen ? captureCurrent(renderedSetup) : captureStudioPng(canvasHandle.current, { background });
    if (!url) {
      setExportError('The image could not be exported. Try again once the model has loaded.');
      return;
    }
    setExportError(null);
    const base = filenameFromSrc(src).replace(/\.glb$/i, '');
    const look = (getPreset(renderedSetup.presetId)?.name ?? 'custom').toLowerCase().replace(/[^a-z0-9]+/g, '-');
    downloadDataUrl(url, studioOpen ? `${base}-lighting-${look}.png` : `${base}-pose.png`);
  };

  if (!src) return null;
  const retryLoad = () => {
    // The asset loader (under useGLTF) caches the REJECTION against the URL
    // and re-throws it on every later render, so clearing the panel alone would
    // show the same error straight back — drop the cache entry first. Dropping
    // the panel is what remounts the boundary and the canvas.
    //
    // Only for a load failure: the same call evicts a SUCCESSFULLY parsed scene
    // just as readily, so clearing after (say) a lost WebGL context would throw
    // away a good multi-MB mesh and re-download it.
    if (isLoadFailure(loadError)) useGLTF.clear(src);
    setFailure(null);
  };
  const href = downloadHref || src;
  // With an explicit download endpoint the server's Content-Disposition wins, so
  // a bare `download` attribute is enough; otherwise infer a name from the URL.
  const download = downloadHref ? '' : (downloadName || filenameFromSrc(src));
  const inspectorSplit = panelOpen && !loadError;
  const outerClass = fill
    ? 'h-full min-h-0 overflow-clip'
    : inspectorSplit
      ? 'overflow-clip'
      : 'overflow-hidden';
  const layoutClass = fill
    ? `flex h-full min-h-0 flex-col ${inspectorSplit ? SIDE_DOCK_GRID : ''}`
    : inspectorSplit
      ? `flex max-h-[calc(100dvh-7rem)] flex-col ${SIDE_DOCK_GRID} @2xl:h-[max(24rem,calc(100dvh-10rem))] @2xl:max-h-none`
      : 'flex flex-col';
  const viewportColumnClass = inspectorSplit
    ? (fill
      ? 'flex h-[62%] shrink-0 min-w-0 flex-col @2xl:h-full @2xl:min-h-0 @2xl:border-r @2xl:border-port-border'
      : 'flex min-w-0 flex-col @2xl:min-h-0 @2xl:border-r @2xl:border-port-border')
    : 'contents';
  const surfaceClass = fill
    ? (inspectorSplit
      ? 'relative min-h-[200px] w-full flex-1 @2xl:min-h-[260px]'
      : 'relative min-h-[260px] w-full flex-1')
    : inspectorSplit
      ? 'relative aspect-square max-h-[min(52dvh,520px)] w-full @2xl:aspect-auto @2xl:max-h-none @2xl:min-h-0 @2xl:flex-1'
      // Square until that would be taller than the screen; a wide container then gets a wide canvas.
      : 'relative aspect-square max-h-[max(20rem,calc(100dvh-14rem))] w-full';

  return (
    <div
      ref={rootRef}
      className={`@container ${outerClass} rounded-xl border border-port-border bg-port-bg ${className}`}
    >
      <div className={layoutClass}>
      <div className={viewportColumnClass}>
      <div
        data-testid="glb-preview-surface"
        className={surfaceClass}
        style={{ backgroundColor: studioOpen && renderedSetup.backdrop ? renderedSetup.background : background }}
      >
        {/* Settings live in a collapsed strip BELOW the canvas, not an overlay —
            an always-on panel covered the upper-right quadrant of the model.
            `aria-controls` is set only while the panel is mounted; the collapsed
            state removes it, and a dangling IDREF is invalid ARIA. Gone while the
            failure panel is up: it is `z-10` over that panel, and every control
            behind it drives a canvas that is no longer mounted. */}
        {!loadError && (
          <button
            type="button"
            onClick={togglePreviewControls}
            aria-expanded={controlsOpen}
            aria-controls={controlsOpen ? controlsPanelId : undefined}
            aria-label="Preview display settings"
            title="Preview display settings"
            className={`port-media-overlay-strong port-media-overlay-item absolute right-2 top-2 z-10 inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md border border-port-border focus-visible:ring-2 focus-visible:ring-port-accent pointer-fine:sm:min-h-0 pointer-fine:sm:min-w-0 sm:p-1.5 ${controlsOpen ? 'ring-1 ring-port-accent' : ''}`}
          >
            <SlidersHorizontal className="h-4 w-4" />
          </button>
        )}
        {/* No scene background color: the canvas is alpha-clear (`ThreeCanvas`
            defaults `alpha: true`), so the surface's CSS color already IS the backdrop. A scene-level color only
            duplicates it while racing Environment's own scene.background
            save/restore whenever the HDRI toggle or the picker changes. */}
        {/* A mesh that fails to load must not take the page with it. Anything
            thrown inside the `ThreeCanvas` — a 404 on the .glb or a non-glTF body
            reaching the parser (thrown while rendering the scene), a WebGL context
            failure or a throwing frame callback (re-thrown from the canvas's own
            render) — reaches the nearest boundary, so with no boundary here that is
            the router's errorElement and the whole route becomes "PortOS could not
            load this page". `fallback={null}` degrades the scene (the shared
            boundary's documented in-scene mode) while `onError` hands the failure
            to this component, which owns the DOM chrome and swaps in the panel. */}
        {loadError ? (
          <GlbLoadFailure error={loadError} onRetry={retryLoad} />
        ) : (
          <WebGLCanvasGuard errorFallback={null} onError={(error) => setFailure({ src, error })}>
            <ThreeCanvas
              camera={{ position: [0, 0, 3], fov: 45 }}
              dpr={[1, 2]}
              ariaLabel="3D model viewer"
              shadows={studioOpen ? 'variance' : false}
              gl={{ preserveDrawingBuffer: true }}
              style={studioOpen && renderedSetup.monochrome ? { filter: 'grayscale(1)' } : undefined}
            >
              {studioOpen ? (
                <Suspense fallback={null}>
                  <StudioLightingRig setup={renderedSetup} showGizmos={showGizmos && compare.show !== 'a'} solo={soloLightId} selectedId={selectedLightId} sceneKey={src} />
                </Suspense>
              ) : (
                <>
                  <Light type={AmbientLight} intensity={ambientIntensity} />
                  <Light type={DirectionalLight} position={[4, 6, 5]} intensity={keyIntensity} />
                  <Light type={DirectionalLight} position={[-4, -2, -5]} intensity={fillIntensity} />
                </>
              )}
              {panelOpen && <CanvasHandle handleRef={canvasHandle} />}
              {/* The HDRI gets its OWN boundary + Suspense, not the mesh's. Sharing
                  one meant a missing or corrupt .hdr (a partial checkout, a stale
                  service-worker cache) reported "This 3D model could not be
                  loaded" and took the mesh down with it — while the file is only
                  image-based LIGHTING, which the three lights below already
                  stand in for. Same shape OpenWorldScene documents for its
                  galaxy spheremap: degrade to lights-only, keep the scene. */}
              <ErrorBoundary fallback={null} onError={() => setEnvironmentFailed(true)}>
                <Suspense fallback={null}>
                  <Environment
                    files={ENVIRONMENT_HDRI}
                    environmentIntensity={studioOpen ? renderedSetup.environment : environmentIntensity}
                    background={studioOpen ? false : showEnvironmentBackground}
                    backgroundBlurriness={ENVIRONMENT_BACKGROUND_BLUR}
                  />
                </Suspense>
              </ErrorBoundary>
              <Suspense fallback={null}>
                <Bounds fit clip observe margin={1.2}>
                  <GlbModel
                    src={src}
                    forceOpaque={forceOpaque}
                    onSceneLoaded={onSceneLoaded}
                    onMeshReady={onMeshReady}
                    isolateNode={isolateNode}
                    pose={pose}
                    highlightNodes={highlightNodes}
                    onRig={onRig}
                    poseDraft={poseDraft}
                    poseOpen={poseOpen}
                    onSelectJoint={selectJoint}
                    onEditPose={editPose}
                  />
                </Bounds>
              </Suspense>
              <OrbitControls makeDefault enablePan enableZoom enableRotate />
            </ThreeCanvas>
            {!meshReady && (
              <div
                data-testid="glb-loading-overlay"
                role="status"
                aria-live="polite"
                className="port-media-overlay pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 p-4 text-center"
              >
                <Loader2 className="h-6 w-6 animate-spin text-port-accent" aria-hidden="true" />
                <span className="text-xs font-medium text-port-text">Loading 3D model…</span>
              </div>
            )}
          </WebGLCanvasGuard>
        )}
        {studioOpen && !loadError && compare.active && compare.image && compare.show === 'split' && (
          <div className="pointer-events-none absolute inset-0" data-testid="studio-compare-overlay">
            <img
              src={compare.image}
              alt={`A: ${compare.label}`}
              className="absolute inset-0 h-full w-full object-fill"
              style={{ clipPath: `inset(0 ${100 - compare.wipe}% 0 0)`, filter: compare.setup?.monochrome ? 'grayscale(1)' : undefined }}
            />
            <div className="absolute inset-y-0 w-0.5 bg-port-text/80" style={{ left: `${compare.wipe}%` }} aria-hidden="true" />
            <span className="port-media-overlay absolute left-2 top-2 rounded px-1.5 py-0.5 text-xs">A · {compare.label}</span>
            <span className="port-media-overlay absolute right-14 top-2 rounded px-1.5 py-0.5 text-xs">B · current</span>
          </div>
        )}
        {studioOpen && !loadError && compare.active && (
          <div className="port-media-overlay absolute inset-x-2 bottom-2 z-10 flex items-center gap-2 rounded-md px-2 py-1 text-xs">
            {['split', 'a', 'b'].map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => setCompare((previous) => ({ ...previous, show: mode }))}
                aria-pressed={compare.show === mode}
                className={`port-media-overlay-item rounded px-2 py-0.5 ${compare.show === mode ? 'ring-1 ring-port-accent' : ''}`}
              >
                {mode === 'split' ? 'Split' : mode.toUpperCase()}
              </button>
            ))}
            {compare.show === 'split' && (
              <input
                type="range"
                min="0"
                max="100"
                value={compare.wipe}
                onChange={(event) => setCompare((previous) => ({ ...previous, wipe: Number(event.target.value) }))}
                aria-label="Compare divider"
                className="min-w-0 flex-1 accent-port-accent"
              />
            )}
          </div>
        )}
      </div>
      {controlsOpen && !loadError && (
        <div
          id={controlsPanelId}
          className="grid gap-x-6 gap-y-2 border-t border-port-border bg-port-card px-3 py-2.5 text-xs text-port-text sm:grid-cols-2"
        >
          <LightingControl label="Ambient" max={2} value={ambientIntensity} onChange={setAmbientIntensity} />
          <LightingControl label="Key" max={3} value={keyIntensity} onChange={setKeyIntensity} />
          <LightingControl label="Fill" max={2} value={fillIntensity} onChange={setFillIntensity} />
          {environmentFailed ? (
            <p className="text-xs text-port-text-muted">
              Environment lighting unavailable — the HDRI could not be loaded, so the scene is lit by the sliders alone.
            </p>
          ) : (
            <LightingControl
              label="Environment"
              max={2}
              value={environmentIntensity}
              onChange={setEnvironmentIntensity}
            />
          )}
          <div className="flex items-center gap-2">
            <label htmlFor={backgroundInputId} className="w-20">Background</label>
            <input
              id={backgroundInputId}
              type="color"
              value={background}
              onChange={(event) => setBackground(event.target.value)}
              aria-label="Mesh preview background"
              className="h-7 w-10 cursor-pointer rounded border border-port-border bg-transparent p-0.5"
            />
          </div>
          {!environmentFailed && (
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={showEnvironmentBackground}
                onChange={(event) => setShowEnvironmentBackground(event.target.checked)}
                className="accent-port-accent"
              />
              Show HDRI background
            </label>
          )}
        </div>
      )}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-port-border px-3 py-2">
        {/* Kept mounted while errored so `justify-between` still parks the
            download link on the right — the orbit hint is what drops out. */}
        <span className="inline-flex items-center gap-1.5 text-xs text-port-text-muted">
          {!loadError && <><Rotate3d className="h-3.5 w-3.5" /> Drag to orbit · scroll to zoom</>}
        </span>
        <div className="flex flex-wrap items-center gap-2">
        {!loadError && (
          <button
            type="button"
            onClick={toggleStudioLighting}
            aria-pressed={studioOpen}
            className={`port-btn port-btn-secondary gap-1.5 ${studioOpen ? 'ring-1 ring-port-accent' : ''}`}
          >
            <Lightbulb className="h-3.5 w-3.5" /> Studio lighting
          </button>
        )}
        {!loadError && supportedRig && (
          <button
            type="button"
            onClick={() => {
              if (!poseOpen) setActiveInspectorTab('pose');
              setPoseSession(poseDraft
                ? { ...poseDraft, open: !poseOpen }
                : { modelKey, open: true, joint: 'hips', rotations: {}, mirror: false, undoStack: [] });
            }}
            aria-pressed={poseOpen}
            className={`port-btn port-btn-secondary ${poseOpen ? 'ring-1 ring-port-accent' : ''}`}
          >Pose mode</button>
        )}
        <a
          href={href}
          download={download}
          className="port-studio-btn port-studio-btn-primary gap-1.5"
        >
          <Download className="h-3.5 w-3.5" /> Download .glb
        </a>
        </div>
      </div>
      </div>
      {panelOpen && !loadError && (
        <div
          className="flex min-h-0 flex-1 flex-col @2xl:h-full"
        >
          {bothPanelsOpen && (
            <div className="shrink-0 border-t border-port-border bg-port-card px-2 py-1.5 @2xl:border-t-0 @2xl:border-b">
              <TabPills
                variant="pills"
                size="xs"
                stretch
                tabs={INSPECTOR_TABS}
                activeTab={visibleInspectorTab}
                onChange={setActiveInspectorTab}
                controlsIdPrefix={inspectorTabPrefix}
                ariaLabel="Inspector panel"
              />
            </div>
          )}
          <div
            className={`min-h-0 flex-1 overflow-y-auto ${studioOpen ? '[--port-sticky-top-offset:3.25rem]' : ''}`}
            data-testid={studioOpen ? 'glb-studio-scroll' : undefined}
          >
            <TabPanel
              prefix={inspectorTabPrefix}
              tabId={bothPanelsOpen ? visibleInspectorTab : null}
              errorLabel={visibleInspectorTab === 'pose' ? 'Pose controls' : 'Studio lighting'}
            >
              {visibleInspectorTab === 'pose' && poseOpen && (
                <>
                  <GlbPosePanel
                    key={modelKey}
                    modelKey={modelKey}
                    draft={poseDraft}
                    onSelect={selectJoint}
                    onEdit={editPose}
                    onMirror={(mirror) => setPoseSession((previous) => (previous ? { ...previous, mirror } : previous))}
                    onReplace={replacePose}
                    canUndo={Boolean(poseDraft?.undoStack?.length)}
                    onUndo={undoPose}
                  />
                  {!studioOpen && (
                    <div className="border-t border-port-border bg-port-card px-3 py-2">
                      <button type="button" className="port-btn port-btn-secondary" disabled={!meshReady} onClick={exportPng}>Export PNG</button>
                      {exportError && <p role="alert" className="text-xs text-port-error">{exportError}</p>}
                    </div>
                  )}
                </>
              )}
              {visibleInspectorTab === 'studio' && studioOpen && (
                <Suspense fallback={null}>
                  <StudioLightingPanel
                    setup={studioSetup}
                    modified={studioModified}
                    meshReady={meshReady}
                    onSetupChange={(next) => setStudioSetup(cloneSetup(next))}
                    onPreset={(id) => applyStudioSetup(presetSetup(id))}
                    selectedId={selectedLightId}
                    onSelect={setSelectedLightId}
                    solo={soloLightId}
                    onSolo={setSoloLightId}
                    learn={learnOpen}
                    onToggleLearn={() => setLearnOpen((open) => !open)}
                    compare={compare}
                    onToggleCompare={() => {
                      if (compare.active) setCompare((previous) => ({ ...previous, active: false, show: 'split' }));
                      else pinCompare(studioSetup, getPreset(studioSetup.presetId)?.name ?? 'Pinned view');
                    }}
                    onPinCompare={() => pinCompare(studioSetup, 'Pinned view')}
                    showGizmos={showGizmos}
                    onToggleGizmos={() => setShowGizmos((shown) => !shown)}
                    onExport={exportPng}
                    exportError={exportError}
                    saved={savedForModel}
                    onSave={(name, scope) => setSavedSetups(saveStudioSetup({ name, setup: studioSetup, modelSrc: scope === 'model' ? modelKey : null }))}
                    onLoadSaved={(entry) => applyStudioSetup({ ...entry.setup, presetId: entry.setup.presetId })}
                    onDeleteSaved={(id) => setSavedSetups(deleteSavedSetup(id))}
                  />
                </Suspense>
              )}
            </TabPanel>
          </div>
        </div>
      )}
      </div>
    </div>
  );
}
