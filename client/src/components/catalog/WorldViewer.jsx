import { memo, Suspense, useLayoutEffect, useMemo, useRef } from 'react';
import * as THREE from 'three';
import { createMesh } from '../../lib/three/assignProps.js';
import { ThreeCanvas } from '../../lib/three/canvas.jsx';
import { MapControls } from '../../lib/three/controls.jsx';
import { Light, SceneBackground, SceneGroup } from '../../lib/three/primitives.jsx';
import { useThree } from '../../lib/three/sceneContext.jsx';
import { useObjectProps, useSceneObject, useSceneProperty, useSceneResource } from '../../lib/three/sceneObject.js';
import { GreyboxModel } from './GreyboxViewer.jsx';
import { PartMesh, SceneLabel } from './GreyboxSceneViewer.jsx';
import ErrorBoundary from '../ErrorBoundary';
import { partColor } from '../../lib/greybox';
import { worldFill, worldSkyAt, worldSunDirection } from '../../../../server/lib/worldMap.js';

const rad = (deg) => (deg * Math.PI) / 180;
const noop = () => {};
const GROUND = '#3a3f37';
const PAVING = { road: '#2b2d31', footpath: '#77716a', track: '#6b5a44', corridor: '#55595f' };
const PAVING_KINDS = Object.keys(PAVING);
const BOX_UP = new THREE.Vector3(0, 1, 0);
const BOX_MATRIX = new THREE.Matrix4();
const BOX_QUAT = new THREE.Quaternion();
const BOX_POS = new THREE.Vector3();
const BOX_SCALE = new THREE.Vector3();
const latestModel = (media = []) => media.filter((row) => row.kind === 'model' && !row.deleted)
  .reduce((latest, row) => !latest || (row.createdAt || '') > (latest.createdAt || '') ? row : latest, null);

// Many boxes of one color as one draw call; a world has thousands of filler buildings.
const BoxInstances = memo(function BoxInstances({ items, color, emissive = null }) {
  if (!items.length) return null;
  // The instance buffer is sized at construction, so a new count is a new mesh.
  return <BoxInstanceMesh key={items.length} items={items} color={color} emissive={emissive} />;
});

const BoxInstanceMesh = memo(function BoxInstanceMesh({ items, color, emissive }) {
  const mesh = useSceneObject(() => new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ roughness: 1 }), items.length), []);
  const invalidate = useThree((state) => state.invalidate);
  useObjectProps(mesh.material, { color, emissive: emissive || '#000000', emissiveIntensity: emissive ? 1 : 0 });
  useLayoutEffect(() => {
    items.forEach((item, i) => {
      BOX_QUAT.setFromAxisAngle(BOX_UP, rad(item.rotationDegrees || 0));
      BOX_POS.set(item.position[0], item.position[1], item.position[2]);
      BOX_SCALE.set(item.size[0], item.size[1], item.size[2]);
      BOX_MATRIX.compose(BOX_POS, BOX_QUAT, BOX_SCALE);
      mesh.setMatrixAt(i, BOX_MATRIX);
    });
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    invalidate();
  }, [mesh, items, invalidate]);
  return null;
});

// Every wire as one line draw call: primaries pole to pole and service drops to roof masts.
const Wires = memo(function Wires({ segments }) {
  if (!segments.length) return null;
  return <WireLines segments={segments} />;
});

function WireLines({ segments }) {
  const geometry = useSceneResource(() => {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(segments.flat(), 3));
    return g;
  }, [segments]);
  const lines = useSceneObject(() => new THREE.LineSegments(geometry, new THREE.LineBasicMaterial({ color: '#1c1c1c' })), []);
  useObjectProps(lines, { geometry });
  return null;
}

// Stands in for a set whose place is missing from the catalog.
function MissingSet() {
  useSceneObject(() => createMesh(new THREE.BoxGeometry(20, 3, 20), new THREE.MeshStandardMaterial({ color: '#8a5a3c', wireframe: true }), { position: [0, 1.5, 0] }), []);
  return null;
}

// A set's greybox where the world places it: its parts, or its Blender model.
const PlacedSet = memo(function PlacedSet({ set, entry, labelPortal }) {
  const greybox = entry?.ingredient?.payload?.greybox || null;
  const model = greybox?.source === 'glb' ? latestModel(entry.media) : null;
  return (
    <SceneGroup position={[set.position[0], 0, set.position[1]]} rotation={[0, rad(set.rotationDegrees), 0]}>
      {greybox?.source === 'glb' && model && (
        <ErrorBoundary fallback={null}>
          <Suspense fallback={null}><GreyboxModel src={`/data/models/${encodeURIComponent(model.mediaKey)}`} onReady={noop} /></Suspense>
        </ErrorBoundary>
      )}
      {greybox && greybox.source !== 'glb' && (greybox.parts || []).map((part) => <PartMesh key={part.id} part={part} color={partColor(greybox, part)} />)}
      {!greybox && <MissingSet />}
      <SceneLabel portal={labelPortal} position={[0, 12, 0]} text={entry?.ingredient?.name || 'Missing environment'} />
    </SceneGroup>
  );
});

// Fades the far world into its sky color; space has none.
function WorldFog({ color, setting, extentSize }) {
  const fog = useMemo(() => (setting === 'space' ? null : new THREE.Fog(color, extentSize * 1.2, extentSize * 4)), [color, setting, extentSize]);
  useSceneProperty('fog', fog);
  return null;
}

// Space has no ground: the sets float where they are placed.
function WorldGround({ center: [cx, cz], size, indoor }) {
  const mesh = useSceneObject(() => createMesh(new THREE.PlaneGeometry(size * 6, size * 6), new THREE.MeshStandardMaterial({ roughness: 1 }), { rotation: [-Math.PI / 2, 0, 0] }), [size]);
  useObjectProps(mesh, { position: [cx, 0, cz] });
  useObjectProps(mesh.material, { color: indoor ? '#2c2e33' : GROUND });
  return null;
}

/** The world's extent on the ground: its middle and a size that covers every set and path. */
export function worldExtent(world) {
  const points = [...world.sets.map((set) => set.position), ...world.paths.flatMap((path) => path.points)];
  if (!points.length) return { center: [0, 0], size: 200 };
  const xs = points.map((p) => p[0]);
  const zs = points.map((p) => p[1]);
  const center = [(Math.min(...xs) + Math.max(...xs)) / 2, (Math.min(...zs) + Math.max(...zs)) / 2];
  return { center, size: Math.max(200, Math.max(...xs) - Math.min(...xs), Math.max(...zs) - Math.min(...zs)) };
}

/**
 * Everything of the world inside a scene canvas: sky and light for its setting and
 * `clockMinutes`, ground, paths, generated filler, lamps and every placed set.
 * Shared by the World tab's viewer and the previz player's timeline shots.
 */
export const WorldScene = memo(function WorldScene({ world, places, clockMinutes, labelPortal }) {
  const fill = useMemo(() => worldFill(world), [world]);
  const extent = useMemo(() => worldExtent(world), [world]);
  const pavingByKind = useMemo(() => {
    const groups = Object.fromEntries(PAVING_KINDS.map((kind) => [kind, []]));
    for (const strip of fill.paving) {
      if (groups[strip.kind]) groups[strip.kind].push(strip);
    }
    return groups;
  }, [fill.paving]);
  const setting = world.setting || 'outdoor';
  const sky = worldSkyAt(clockMinutes, setting);
  const sunDir = worldSunDirection(sky);
  return (
    <>
      <SceneBackground color={sky.sky} />
      <WorldFog color={sky.sky} setting={setting} extentSize={extent.size} />
      <Light type={THREE.AmbientLight} intensity={sky.ambient} />
      <Light type={THREE.HemisphereLight} color={sky.sky} groundColor="#222018" intensity={sky.ambient * 0.6} />
      {sky.sunIntensity > 0 && <Light type={THREE.DirectionalLight} position={sunDir.map((v) => v * 500)} intensity={sky.sunIntensity} />}
      {setting !== 'space' && <WorldGround center={extent.center} size={extent.size} indoor={setting === 'indoor'} />}
      {PAVING_KINDS.map((kind) => <BoxInstances key={kind} items={pavingByKind[kind]} color={PAVING[kind]} />)}
      <BoxInstances items={fill.open} color="#5d6b3a" />
      <BoxInstances items={fill.buildings} color="#9a958c" />
      <BoxInstances items={fill.fences} color="#6e6a62" />
      <BoxInstances items={fill.driveways} color="#4d4f52" />
      <BoxInstances items={fill.doors} color="#3a2e26" />
      <BoxInstances items={fill.poles} color="#4a4038" />
      <BoxInstances items={fill.arms} color="#4a4038" />
      <BoxInstances items={fill.lamps} color="#30302a" emissive={sky.lampsOn ? '#ffd58a' : null} />
      <Wires segments={fill.wires} />
      {world.sets.map((set) => <PlacedSet key={set.id} set={set} entry={places[set.ingredientId]} labelPortal={labelPortal} />)}
    </>
  );
});

/**
 * The whole world in 3D (WorldScene), lit for its setting and, outdoors,
 * `clockMinutes`. Pan, zoom and tilt with the map controls. `places` is the
 * loaded catalog places by id.
 */
export default function WorldViewer({ world, places, clockMinutes = 21 * 60 }) {
  const labelPortal = useRef(null);
  const extent = useMemo(() => worldExtent(world), [world]);
  const [cx, cz] = extent.center;
  return (
    <div ref={labelPortal} className="relative w-full overflow-hidden rounded-lg border border-port-border bg-black" style={{ aspectRatio: '16 / 10' }} data-port-graphics-surface="webgl" data-testid="world-viewer">
      <ThreeCanvas
        camera={{ position: [cx, extent.size * 0.6, cz + extent.size * 0.6], fov: 45, near: 0.5, far: 20000 }}
        dpr={[1, 2]}
        frameloop="demand"
        ariaLabel={world?.name ? `3D world viewer: ${world.name}` : '3D world viewer'}
      >
        <WorldScene world={world} places={places} clockMinutes={clockMinutes} labelPortal={labelPortal} />
        <MapControls makeDefault target={[cx, 0, cz]} maxPolarAngle={Math.PI * 0.49} />
      </ThreeCanvas>
    </div>
  );
}
