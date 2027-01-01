import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AmbientLight, Box3, Color, ConeGeometry, DoubleSide,
  Group, Mesh, MeshBasicMaterial, MeshStandardMaterial, Object3D, PlaneGeometry, RingGeometry, 
  SphereGeometry, SpotLight, Vector3,
} from 'three';
import { useFrame, useThree } from '../../lib/three/sceneContext.jsx';
import { useObjectProps, useSceneObject } from '../../lib/three/sceneObject.js';
import {
  BACKDROP_DISTANCE, kelvinToHex, lightPosition, lightTarget, shadowSoftnessRadius, spotIntensity, spotShape,
} from '../../lib/studioLighting.js';

// The scene-side half of the studio lighting lab: it measures the model, swaps
// the viewer's default lights for the setup's spot lights (with shadows), adds
// a backdrop and floor that catch light and shadow, and optionally draws a
// gizmo for each light. Everything it changes on the shared model (shadow
// flags) is put back when it unmounts.

const STUDIO_HELPER_FLAG = 'studioLightingHelper';

const isHelper = (object) => {
  for (let node = object; node; node = node.parent) if (node.userData?.[STUDIO_HELPER_FLAG]) return true;
  return false;
};

// Skinned geometry can live in entirely different units from the displayed
// mesh. Cache its deformed bounds, refreshing only when a pose, morph or
// transform changes. This avoids evaluating every vertex on every UI render.
function changedValues(previous, current) {
  return !previous || previous.length !== current.length || current.some((value, index) => value !== previous[index]);
}

function deformedBounds(mesh, cache, skeletons) {
  const skeleton = mesh.skeleton;
  let pose = skeletons.get(skeleton);
  if (!pose) {
    const matrices = skeleton.bones.flatMap(bone => bone.matrixWorld.elements);
    const previous = cache.get(skeleton);
    pose = changedValues(previous?.matrices, matrices) ? { matrices } : previous;
    cache.set(skeleton, pose);
    skeletons.set(skeleton, pose);
  }
  const matrix = mesh.matrixWorld.elements;
  const morphs = mesh.morphTargetInfluences ?? [];
  const previous = cache.get(mesh);
  if (!previous || previous.pose !== pose || changedValues(previous.matrix, matrix) || changedValues(previous.morphs, morphs)) {
    // Keep the lighting's bounds independent of Three's cached mesh AABB.
    // That cache is shared with the regular viewer and its raycasting.
    const box = new Box3();
    const vertex = new Vector3();
    const count = mesh.geometry.attributes.position.count;
    for (let index = 0; index < count; index += 1) box.expandByPoint(mesh.getVertexPosition(index, vertex));
    cache.set(mesh, { pose, matrix: [...matrix], morphs: [...morphs], box });
  }
  return cache.get(mesh).box;
}

const visibleMesh = (object, camera) => {
  // NodeIsolation uses layers rather than inherited visibility.
  if (!camera.layers.test(object.layers)) return false;
  for (let node = object; node; node = node.parent) if (!node.visible) return false;
  return true;
};

/** Bounds of actually rendered model meshes, ignoring the studio's own helpers. */
function measureSubject(scene, camera, cache) {
  // Unlike updateWorldMatrix, updateMatrixWorld invokes SkinnedMesh's override
  // which updates the inverse bind transform before we sample its vertices.
  scene.updateMatrixWorld(true);
  const skeletons = new Map();
  const min = new Vector3(Infinity, Infinity, Infinity);
  const max = new Vector3(-Infinity, -Infinity, -Infinity);
  const corner = new Vector3();
  let meshes = 0;
  scene.traverse((object) => {
    if (!object.isMesh || !object.geometry || isHelper(object) || !visibleMesh(object, camera)) return;
    if (!object.geometry.boundingBox) object.geometry.computeBoundingBox();
    const box = object.isSkinnedMesh && object.skeleton
      ? deformedBounds(object, cache, skeletons)
      : object.geometry.boundingBox;
    if (!box || box.isEmpty()) return;
    meshes += 1;
    for (const x of [box.min.x, box.max.x]) {
      for (const y of [box.min.y, box.max.y]) {
        for (const z of [box.min.z, box.max.z]) {
          corner.set(x, y, z).applyMatrix4(object.matrixWorld);
          min.min(corner);
          max.max(corner);
        }
      }
    }
  });
  if (!meshes) return null;
  const center = min.clone().add(max).multiplyScalar(0.5);
  const radius = Math.max(max.clone().sub(min).length() / 2, 1e-4);
  return { center: center.toArray(), radius, bottom: min.y, meshes };
}

const sameSubject = (a, b) => a && b && a.meshes === b.meshes && a.radius === b.radius && a.bottom === b.bottom
  && a.center.every((value, index) => value === b.center[index]);

/** Tracks the model's bounds and turns on shadow casting for its meshes while mounted. */
function useSubject(sceneKey) {
  const scene = useThree((state) => state.scene);
  const camera = useThree((state) => state.camera);
  const [subject, setSubject] = useState(null);
  const flagged = useRef(new Map());
  const boundsCache = useRef(new WeakMap());

  const refresh = () => {
    const next = measureSubject(scene, camera, boundsCache.current);
    setSubject((previous) => (sameSubject(previous, next) ? previous : next));
    scene.traverse((object) => {
      if (!object.isMesh || isHelper(object) || flagged.current.has(object)) return;
      flagged.current.set(object, { cast: object.castShadow, receive: object.receiveShadow });
      object.castShadow = true;
      object.receiveShadow = true;
    });
  };

  // Re-measure when the model changes (a pose or an isolated part moves the bounds).
  useLayoutEffect(() => { refresh(); });
  const frames = useRef(0);
  useFrame(() => {
    // The model arrives through Suspense after this mounts; poll cheaply for the first seconds.
    frames.current += 1;
    if (frames.current % 15 === 1) refresh();
  });

  useEffect(() => () => {
    for (const [mesh, flags] of flagged.current) {
      mesh.castShadow = flags.cast;
      mesh.receiveShadow = flags.receive;
    }
    flagged.current.clear();
  }, [scene]);

  useEffect(() => { frames.current = 0; }, [sceneKey]);
  return subject;
}

function StudioSpot({ light, subject, solo }) {
  const spot = useSceneObject(() => {
    const created = new SpotLight();
    created.castShadow = true;
    created.shadow.mapSize.set(1024, 1024);
    created.userData[STUDIO_HELPER_FLAG] = true;
    return created;
  }, []);
  const target = useSceneObject(() => {
    const created = new Object3D();
    created.userData[STUDIO_HELPER_FLAG] = true;
    return created;
  }, []);
  const invalidate = useThree((state) => state.invalidate);

  useLayoutEffect(() => {
    if (!spot || !target) return;
    spot.target = target;
    const radius = subject?.radius ?? 1;
    const center = subject?.center ?? [0, 0, 0];
    const position = lightPosition(light, center, radius);
    const aim = lightTarget(light, center, radius);
    spot.position.set(...position);
    target.position.set(...aim);
    target.updateMatrixWorld();
    const distance = new Vector3(...position).distanceTo(new Vector3(...center));
    const audible = light.on && (!solo || solo === light.id);
    spot.intensity = audible ? spotIntensity(light.intensity, distance) : 0;
    spot.visible = audible && light.intensity > 0;
    spot.color.set(light.gel ?? kelvinToHex(light.kelvin));
    const shape = spotShape(light.softness, light.beam);
    spot.angle = Math.min(Math.PI / 2 - 0.01, Math.max(shape.angle, Math.atan2(radius * 1.6, distance) ));
    spot.penumbra = shape.penumbra;
    spot.decay = 2;
    spot.distance = 0;
    spot.shadow.radius = shadowSoftnessRadius(light.softness);
    spot.shadow.blurSamples = 12;
    spot.shadow.bias = -0.0004;
    spot.shadow.normalBias = radius * 0.02;
    spot.shadow.camera.near = Math.max(distance - radius * 2.5, distance * 0.05, 1e-3);
    spot.shadow.camera.far = distance + radius * 6;
    spot.shadow.needsUpdate = true;
    invalidate();
  }, [spot, target, light, subject, solo, invalidate]);

  useEffect(() => () => { spot?.shadow?.dispose?.(); }, [spot]);
  return null;
}

function Backdrop({ subject, color }) {
  const group = useSceneObject(() => {
    const created = new Group();
    created.userData[STUDIO_HELPER_FLAG] = true;
    return created;
  }, []);
  const parts = useMemo(() => {
    const material = () => new MeshStandardMaterial({ roughness: 0.95, metalness: 0 });
    const wall = new Mesh(new PlaneGeometry(1, 1), material());
    wall.receiveShadow = true;
    const ground = new Mesh(new PlaneGeometry(1, 1), material());
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    return { wall, ground };
  }, []);
  useEffect(() => () => {
    for (const mesh of Object.values(parts)) {
      mesh.geometry.dispose();
      mesh.material.dispose();
    }
  }, [parts]);
  useLayoutEffect(() => {
    if (!group) return;
    group.clear();
    if (!subject) return;
    const { center, radius, bottom } = subject;
    const { wall, ground } = parts;
    wall.material.color.set(color);
    ground.material.color.set(color);
    // A wall well behind the model and a floor running back to it, both large
    // enough that their edges stay out of frame while orbiting.
    const span = radius * 80;
    const wallZ = center[2] - radius * BACKDROP_DISTANCE;
    wall.scale.set(span, span, 1);
    wall.position.set(center[0], bottom + span / 2 - radius * 0.01, wallZ);
    ground.scale.set(span, span, 1);
    ground.position.set(center[0], bottom - radius * 0.004, wallZ + span / 2);
    group.add(wall, ground);
  }, [group, parts, subject, color]);
  return null;
}

function LightGizmo({ light, subject, selected, solo }) {
  const group = useSceneObject(() => {
    const created = new Group();
    created.userData[STUDIO_HELPER_FLAG] = true;
    return created;
  }, []);
  const parts = useMemo(() => {
    const head = new Mesh(new SphereGeometry(1, 16, 12), new MeshBasicMaterial({ toneMapped: false }));
    const cone = new Mesh(new ConeGeometry(1, 1, 16, 1, true), new MeshBasicMaterial({ transparent: true, opacity: 0.35, side: DoubleSide, depthWrite: false, toneMapped: false }));
    const ring = new Mesh(new RingGeometry(1.35, 1.7, 24), new MeshBasicMaterial({ side: DoubleSide, toneMapped: false }));
    return { head, cone, ring };
  }, []);
  useEffect(() => () => {
    for (const part of Object.values(parts)) {
      part.geometry.dispose();
      part.material.dispose();
    }
  }, [parts]);
  useLayoutEffect(() => {
    if (!group) return;
    group.clear();
    group.add(parts.head, parts.cone);
    if (selected) group.add(parts.ring);
  }, [group, parts, selected]);

  useLayoutEffect(() => {
    if (!group || !subject) return;
    const { center, radius } = subject;
    const position = new Vector3(...lightPosition(light, center, radius));
    const aim = new Vector3(...lightTarget(light, center, radius));
    const tint = new Color(light.gel ?? kelvinToHex(light.kelvin));
    const audible = light.on && (!solo || solo === light.id) && light.intensity > 0;
    parts.head.material.color.copy(audible ? tint : new Color('#555555'));
    parts.cone.material.color.copy(tint);
    parts.ring.material.color.set('#ffffff');
    parts.head.scale.setScalar(radius * (selected ? 0.11 : 0.08));
    parts.ring.scale.setScalar(radius * 0.08);
    group.position.copy(position);
    // Point the cone and the aim line from the light toward its target.
    const direction = aim.clone().sub(position);
    const coneLength = radius * 0.35;
    parts.cone.scale.set(radius * 0.14, coneLength, radius * 0.14);
    parts.cone.position.copy(direction.clone().normalize().multiplyScalar(coneLength * 0.5 + radius * 0.08));
    parts.cone.quaternion.setFromUnitVectors(new Vector3(0, -1, 0), direction.clone().normalize());
    group.quaternion.identity();
    parts.ring.quaternion.copy(group.quaternion);
  }, [group, parts, light, subject, selected, solo]);
  return null;
}

function Exposure({ exposure }) {
  const gl = useThree((state) => state.gl);
  const invalidate = useThree((state) => state.invalidate);
  useLayoutEffect(() => {
    if (!gl) return undefined;
    const previous = gl.toneMappingExposure;
    gl.toneMappingExposure = exposure;
    invalidate();
    return () => {
      gl.toneMappingExposure = previous;
      invalidate();
    };
  }, [gl, exposure, invalidate]);
  return null;
}

/**
 * Renders `setup` around the loaded model. `solo` is the id of a light to show
 * alone (Learn mode). `selectedId` highlights that light's gizmo.
 */
export default function StudioLightingRig({ setup, showGizmos = false, solo = null, selectedId = null, sceneKey = null }) {
  const subject = useSubject(sceneKey);
  return (
    <>
      <AmbientLightMount intensity={setup.ambient} />
      <Exposure exposure={setup.exposure} />
      {setup.backdrop && <Backdrop subject={subject} color={setup.background} />}
      {setup.lights.map((light) => (
        <StudioSpot key={light.id} light={light} subject={subject} solo={solo} />
      ))}
      {showGizmos && setup.lights.map((light) => (
        <LightGizmo key={`gizmo-${light.id}`} light={light} subject={subject} selected={selectedId === light.id} solo={solo} />
      ))}
    </>
  );
}

function AmbientLightMount({ intensity }) {
  const light = useSceneObject(() => new AmbientLight(), []);
  useObjectProps(light, { intensity, color: '#ffffff' });
  return null;
}
