import { memo, Suspense, useEffect, useImperativeHandle, useRef, useState } from 'react';
import * as THREE from 'three';
import { ThreeCanvas } from '../../lib/three/canvas.jsx';
import { WebGLCanvasGuard } from '../../lib/three/WebGLCanvasGuard.jsx';
import { createMesh } from '../../lib/three/assignProps.js';
import { Edges, Grid, Light, SceneBackground, SceneGroup } from '../../lib/three/primitives.jsx';
import { Html } from '../../lib/three/htmlOverlay.jsx';
import { OrbitControls } from '../../lib/three/controls.jsx';
import { SceneParent, useThree } from '../../lib/three/sceneContext.jsx';
import { useObjectProps, useSceneObject, useSceneResource } from '../../lib/three/sceneObject.js';
import { aspectRatio, fovFromFocalLength, partColor } from '../../lib/greybox';
import useGreyboxAnchorDrag from './useGreyboxAnchorDrag';
import GreyboxScoutView from './GreyboxScoutView.jsx';
import { greyboxCaptureSettings } from '../../../../server/lib/greybox/greyboxCapture.js';
import { GREYBOX_SKY_COLOR } from '../../../../server/lib/greybox/greyboxVocabulary.js';

const FIGURE_COLOR = '#e0884a';
const PROP_COLOR = '#4aa8a0';
const DEFAULT_VIEW = Object.freeze({ position: [0, 8, 18], target: [0, 0, 0] });
const rad = (deg) => (deg * Math.PI) / 180;

// A closed XZ floor outline swept up from y=0. ExtrudeGeometry sweeps a shape
// drawn in XY along +Z; rotating -90° about X turns that sweep into +Y and maps
// shape-y to world -z, so the outline's z is negated on the way in.
function extrudeGeometry(part) {
  const shape = new THREE.Shape(part.outline.map(([x, z]) => new THREE.Vector2(x, -z)));
  const geometry = new THREE.ExtrudeGeometry(shape, { depth: part.height, bevelEnabled: false });
  geometry.rotateX(-Math.PI / 2);
  return geometry;
}

function partGeometry(part) {
  if (part.type === 'extrude') return extrudeGeometry(part);
  if (part.type === 'box') return new THREE.BoxGeometry(...part.size);
  if (part.type === 'cylinder') return new THREE.CylinderGeometry(part.radius, part.radius, part.height, 32);
  if (part.type === 'plane') return new THREE.PlaneGeometry(...part.size);
  return new THREE.BufferGeometry();
}

/** A name label drawn into `portal` over the scene, at `position` in its parent's frame. */
export function SceneLabel({ portal, position, text }) {
  return (
    <Html portal={portal} position={position} center style={{ pointerEvents: 'none' }}>
      <span className="port-media-overlay-strong px-1 rounded text-[10px] whitespace-nowrap">{text}</span>
    </Html>
  );
}

// The part's surface and outlines. A changed shape builds a new geometry; the
// mesh keeps its identity and the outlines follow the new geometry.
function PartSurface({ part, color, selected, glow }) {
  const [sx, sy, sz] = part.size || [];
  const geometry = useSceneResource(
    () => partGeometry(part),
    // An extrusion is keyed on its part (its outline); the primitives on their dimensions.
    [part.type, part.type === 'extrude' ? part : null, sx, sy, sz, part.radius, part.height],
  );
  const material = useSceneResource(() => new THREE.MeshStandardMaterial({ roughness: 1, metalness: 0 }), []);
  const mesh = useSceneObject(() => new THREE.Mesh(geometry, material), []);
  useObjectProps(mesh, { geometry, rotation: part.type === 'plane' ? [-Math.PI / 2, 0, 0] : [0, 0, 0] });
  useObjectProps(material, {
    color,
    side: part.type === 'plane' ? THREE.DoubleSide : THREE.FrontSide,
    emissive: glow || '#000000',
    emissiveIntensity: glow ? 1.4 : 0,
  });
  return (
    <SceneParent object={mesh}>
      <Edges geometry={geometry} threshold={20} color="#2b2f38" />
      {selected && <Edges geometry={geometry} threshold={20} color="#ffdd55" userData={{ greyboxHelper: true }} />}
    </SceneParent>
  );
}

// Select on press so the click after an anchor drag cannot select the floor.
// `glow` (a hex color) lights the part up: a practical light switched on after dark.
export const PartMesh = memo(function PartMesh({ part, color, selected, onSelect, glow = null }) {
  const [px, py, pz] = part.position;
  const [rx, ry, rz] = part.rotationDegrees;
  return (
    <SceneGroup position={[px, py, pz]} rotation={[rad(rx), rad(ry), rad(rz)]} onPointerDown={(event) => { if (event.button !== 0) return; event.stopPropagation(); onSelect?.(`parts:${part.id}`); }}>
      <PartSurface part={part} color={color} selected={selected} glow={glow} />
    </SceneGroup>
  );
});

/** A ring on the floor around whoever is selected. */
export function SelectionRing() {
  useSceneObject(() => createMesh(
    new THREE.RingGeometry(0.4, 0.5, 32),
    new THREE.MeshBasicMaterial({ color: '#ffdd55', side: THREE.DoubleSide }),
    { position: [0, 0.02, 0], rotation: [-Math.PI / 2, 0, 0], userData: { greyboxHelper: true } },
  ), []);
  return null;
}

// The anchor's body (a capsule for a figure, a box for a prop) and the nose that shows its facing.
function AnchorBody({ isFigure, height, ghost }) {
  const body = useSceneObject(() => createMesh(
    isFigure ? new THREE.CapsuleGeometry(0.22, Math.max(height - 0.44, 0.01), 6, 16) : new THREE.BoxGeometry(0.5, height, 0.5),
    new THREE.MeshStandardMaterial({ roughness: 0.9 }),
    { position: [0, height / 2, 0] },
  ), [isFigure, height]);
  useObjectProps(body.material, { color: isFigure ? FIGURE_COLOR : PROP_COLOR, transparent: ghost, opacity: ghost ? 0.25 : 1 });
  useSceneObject(() => createMesh(new THREE.ConeGeometry(0.07, 0.2, 12), new THREE.MeshStandardMaterial({ color: '#ffffff' }), {
    position: [0, height * 0.85, 0.28], rotation: [Math.PI / 2, 0, 0],
  }), [height]);
  return null;
}

// A stand-in for a person or prop at its floor mark; the nose shows facing.
const AnchorProxy = memo(function AnchorProxy({ anchor, selected, onSelect, onMove, ghost = false, labelPortal, hideLabel = false }) {
  const dragHandlers = useGreyboxAnchorDrag(anchor, onMove, onSelect);
  const [x, y, z] = anchor.position;
  const height = anchor.heightMeters;
  return (
    <SceneGroup position={[x, y, z]} rotation={[0, rad(anchor.facingDegrees), 0]} {...dragHandlers}>
      <AnchorBody isFigure={anchor.kind === 'figure'} height={height} ghost={ghost} />
      {selected && <SelectionRing />}
      {!hideLabel && <SceneLabel portal={labelPortal} position={[0, height + 0.25, 0]} text={anchor.label} />}
    </SceneGroup>
  );
});

function LandmarkMarker({ radius }) {
  useSceneObject(() => createMesh(new THREE.SphereGeometry(radius, 12, 12), new THREE.MeshBasicMaterial({ color: '#f2d64b' })), [radius]);
  return null;
}

const Landmark = memo(function Landmark({ landmark, selected, onSelect, labelPortal }) {
  return (
    <SceneGroup position={landmark.position} onPointerDown={(event) => { if (event.button !== 0) return; event.stopPropagation(); onSelect?.(`landmarks:${landmark.id}`); }}>
      <LandmarkMarker radius={selected ? 0.24 : 0.12} />
      <SceneLabel portal={labelPortal} position={[0, 0.35, 0]} text={landmark.label} />
    </SceneGroup>
  );
});

// Lives inside the canvas to expose the camera and a fixed-size capture to the
// panel. Capture re-renders at a set resolution (independent of the viewport) and
// hides the editor helpers (grid, landmark pins) so the reference holds only the
// layout and figure proxies.
function ViewApi({ apiRef, layout, shotView, focalLengthMm, aspect, captureLongEdge, fixedFrame, helpersRef, modelReady, onReady }) {
  const camera = useThree((state) => state.camera);
  const gl = useThree((state) => state.gl);
  const scene = useThree((state) => state.scene);
  const controls = useThree((state) => state.controls);
  const invalidate = useThree((state) => state.invalidate);
  const appliedViewId = useRef(null);

  // A selected shot's camera is applied once the controls exist, whenever the
  // lazy viewer finished loading relative to the selection.
  useEffect(() => {
    if (!shotView) {
      appliedViewId.current = null;
      return;
    }
    // Keyed on the camera itself, not just the id: a draft that re-frames the
    // selected shot must move the view, while an ordinary save leaves it where it is.
    const viewKey = `${shotView.id}:${shotView.position}:${shotView.target}`;
    if (!controls || appliedViewId.current === viewKey) return;
    appliedViewId.current = viewKey;
    camera.position.set(...shotView.position);
    controls.target.set(...shotView.target);
    if (fixedFrame) camera.lookAt(...shotView.target);
    else controls.update();
    invalidate();
  }, [shotView, controls, camera, fixedFrame, invalidate]);

  useEffect(() => {
    camera.fov = fovFromFocalLength(focalLengthMm);
    camera.updateProjectionMatrix();
  }, [camera, focalLengthMm]);

  // The canvas renders on demand; redraw when anything it shows changes.
  useEffect(() => { invalidate(); }, [layout, focalLengthMm, aspect, invalidate]);

  useEffect(() => { if (controls && modelReady) onReady?.(); }, [controls, modelReady, onReady]);

  useImperativeHandle(apiRef, () => ({
    getView: () => ({ position: camera.position.toArray(), target: controls ? controls.target.toArray() : [0, 0, 0] }),
    moveScout: ([right, up, forward]) => {
      if (!controls) return;
      const direction = camera.getWorldDirection(new THREE.Vector3());
      direction.y = 0;
      direction.normalize();
      const step = direction.clone().multiplyScalar(forward)
        .addScaledVector(new THREE.Vector3(-direction.z, 0, direction.x), right);
      step.y = up;
      camera.position.add(step);
      controls.target.add(step);
      invalidate();
    },
    turnScout: (dx, dy) => {
      if (!controls) return;
      const look = new THREE.Spherical().setFromVector3(camera.getWorldDirection(new THREE.Vector3()));
      look.theta -= dx * 0.004;
      look.phi = THREE.MathUtils.clamp(look.phi + dy * 0.004, 0.08, Math.PI - 0.08);
      const distance = Math.max(camera.position.distanceTo(controls.target), 0.25);
      controls.target.copy(camera.position).addScaledVector(new THREE.Vector3().setFromSpherical(look), distance);
      camera.lookAt(controls.target);
      invalidate();
    },
    capture: () => {
      if (!modelReady) return null;
      const { width, height, aspect: ratio, fov } = greyboxCaptureSettings({ aspect, focalLengthMm, captureLongEdge });
      const size = gl.getSize(new THREE.Vector2());
      const pixelRatio = gl.getPixelRatio();
      const previousAspect = camera.aspect;
      const hidden = [];
      scene.traverse((object) => { if (object.userData.greyboxHelper) { hidden.push([object, object.visible]); object.visible = false; } });
      const previousFov = camera.fov;
      const helpersVisible = helpersRef.current?.visible;
      if (helpersRef.current) helpersRef.current.visible = false;
      try {
        gl.setDrawingBufferSize(width, height, 1);
        camera.aspect = ratio;
        camera.fov = fov;
        camera.updateProjectionMatrix();
        gl.render(scene, camera);
        return gl.domElement.toDataURL('image/png');
      } finally {
        gl.setDrawingBufferSize(size.x, size.y, pixelRatio);
        camera.aspect = previousAspect;
        camera.fov = previousFov;
        camera.updateProjectionMatrix();
        if (helpersRef.current) helpersRef.current.visible = helpersVisible;
        hidden.forEach(([object, visible]) => { object.visible = visible; });
        invalidate();
      }
    },
  }), [camera, gl, scene, controls, aspect, focalLengthMm, captureLongEdge, helpersRef, invalidate, modelReady]);
  return null;
}

/**
 * Orbit viewer for a place's greybox. The frame has the selected shot's aspect
 * so what you see is what a capture saves. `shotView` (`{ id, position, target }`)
 * moves the camera when its id or framing changes. `ref` exposes `getView()` and
 * `capture()` (PNG data URL).
 */
function GreyboxSceneViewer({ Model, clearModel, scene, aspect = '16:9', focalLengthMm = 35, shotView = null, selected = '', onSelect, onMoveAnchor, activeShot = null, modelSrc = null, captureLongEdge, fixedFrame = false, scout = false, sceneMaterials = false, showStandIns = true, onModelCameras, onExitScout, onReady, onRenderError, ref }) {
  const helpersRef = useRef(null);
  const apiRef = useRef(null);
  useImperativeHandle(ref, () => ({ getView: () => apiRef.current?.getView(), capture: () => apiRef.current?.capture(), moveScout: (step) => apiRef.current?.moveScout(step) }), []);
  const [readyModel, setReadyModel] = useState(null);
  const [sceneFailure, setSceneFailure] = useState(null);
  const modelReady = scene.source !== 'glb' || (!!modelSrc && readyModel === modelSrc);
  const failureKey = scene.source === 'glb' ? (modelSrc || 'glb') : scene;
  const activeFailure = sceneFailure?.key === failureKey ? sceneFailure.error : null;
  // The event target can be the canvas itself; HTML labels need a DOM overlay.
  const labelPortal = useRef(null);
  const ratio = aspectRatio(aspect);
  const start = shotView || DEFAULT_VIEW;
  const visibleAnchors = activeShot ? new Set(activeShot.figures.map((figure) => figure.anchorId)) : null;

  return (
    <div
      ref={labelPortal}
      className="relative mx-auto rounded-lg overflow-hidden border border-port-border bg-black"
      style={{ aspectRatio: ratio, width: `min(100%, ${70 * ratio}vh)` }}
      data-port-graphics-surface="webgl"
      data-testid="greybox-viewer"
    >
      {activeFailure ? (
        <div role="alert" className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center text-sm text-port-text">
          <p>
            {scene.source === 'glb'
              ? 'The 3D scene could not be loaded. Replace it or retry.'
              : 'The 3D scene could not be rendered. Please retry.'}
          </p>
          {scene.source !== 'glb' && activeFailure?.message && (
            <p className="max-w-sm break-words text-xs text-port-text-muted">{activeFailure.message}</p>
          )}
          <button
            type="button"
            className="port-btn port-btn-secondary min-h-[36px] rounded-lg px-3 py-1.5 text-xs"
            onClick={() => {
              if (scene.source === 'glb') clearModel?.(modelSrc);
              setSceneFailure(null);
            }}
          >
            {scene.source === 'glb' ? 'Retry model' : 'Retry'}
          </button>
        </div>
      ) : (
        <WebGLCanvasGuard
          key={modelSrc || 'spec'}
          errorFallback={null}
          onError={(error) => { setSceneFailure({ key: failureKey, error }); onRenderError?.(error); }}
        >
          <ThreeCanvas
        camera={{ position: start.position, fov: fovFromFocalLength(focalLengthMm), near: 0.1, far: 2000 }}
        gl={{ preserveDrawingBuffer: true, antialias: true }}
        dpr={[1, 2]}
        frameloop="demand"
        ariaLabel={scout ? '3D greybox scene scout view' : '3D greybox scene viewer'}
      >
        <SceneBackground color={GREYBOX_SKY_COLOR} />
        <Light type={THREE.AmbientLight} intensity={0.9} />
        <Light type={THREE.HemisphereLight} color="#ffffff" groundColor="#555a66" intensity={0.6} />
        <Light type={THREE.DirectionalLight} position={[10, 18, 8]} intensity={1.4} />
        {/* The editor helpers (grid, ghost anchors, landmark pins) a capture hides as one group. */}
        {!fixedFrame && !scout && <SceneGroup ref={helpersRef}>
          <Grid args={[200, 200]} cellSize={1} sectionSize={5} cellColor="#2e333d" sectionColor="#444b59" fadeDistance={80} infiniteGrid />
          {showStandIns && visibleAnchors && scene.anchors.filter((anchor) => !visibleAnchors.has(anchor.id)).map((anchor) =>
            <AnchorProxy key={anchor.id} anchor={anchor} selected={selected === `anchors:${anchor.id}`} onSelect={onSelect} onMove={onMoveAnchor} labelPortal={labelPortal} ghost />)}
          {scene.landmarks.map((l) => (
            <Landmark key={l.id} landmark={l} selected={selected === `landmarks:${l.id}`} onSelect={onSelect} labelPortal={labelPortal} />
          ))}
        </SceneGroup>}
        {scene.source === 'glb' && modelSrc && <Suspense fallback={null}><Model src={modelSrc} sceneMaterials={sceneMaterials} onReady={setReadyModel} onCameras={onModelCameras} /></Suspense>}
        {scene.source !== 'glb' && scene.parts.map((part) => <PartMesh key={part.id} part={part} color={partColor(scene, part)} selected={selected === `parts:${part.id}`} onSelect={onSelect} />)}
        {showStandIns && scene.anchors.filter((anchor) => !visibleAnchors || visibleAnchors.has(anchor.id)).map((anchor) => <AnchorProxy key={anchor.id} anchor={anchor} selected={selected === `anchors:${anchor.id}`} onSelect={onSelect} onMove={onMoveAnchor} labelPortal={labelPortal} hideLabel={fixedFrame || scout} />)}
        <OrbitControls makeDefault target={start.target} enabled={!fixedFrame && !scout} maxPolarAngle={fixedFrame ? Math.PI : Math.PI * 0.98} />
        <ViewApi apiRef={apiRef} layout={scene} shotView={shotView} focalLengthMm={focalLengthMm} aspect={aspect} captureLongEdge={captureLongEdge} fixedFrame={fixedFrame} helpersRef={helpersRef} modelReady={modelReady} onReady={onReady} />
          </ThreeCanvas>
        </WebGLCanvasGuard>
      )}
      {scout && !fixedFrame && <GreyboxScoutView apiRef={apiRef} onExit={onExitScout} />}
    </div>
  );
}

export default GreyboxSceneViewer;
