// Host-neutral handle over a mounted test canvas for the scene-parity suites: its scene as plain data, frames, and pointer events aimed at projected world positions.
//
// The goldens beside this file were recorded through the same handle from the
// react-three-fiber 9.8.2 renderer, with a CPU-only renderer and a 400x200
// canvas, before each view moved to the owned host. A view's parity suite
// replays the same script on the owned host and compares the records.
import { Vector3 } from 'three';
import { describeSceneState, plain } from '../sceneGraph.js';

export function canvasHandle({ props, canvas, getState, frame, act }) {
  return {
    props,
    canvas,
    state: getState,
    frame,
    /** Dispatches DOM `type` at canvas pixel (x, y), the way a browser delivers it over the canvas. */
    pointer(type, { x = 0, y = 0, ...init } = {}) {
      const EventType = type === 'click' || type === 'dblclick' || type === 'contextmenu' ? MouseEvent : PointerEvent;
      const event = new EventType(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 1, isPrimary: true, button: 0, ...init });
      Object.defineProperties(event, { offsetX: { value: x }, offsetY: { value: y } });
      act(() => { canvas.dispatchEvent(event); });
      return event;
    },
    /** A press, release and click at one point. */
    tap(point, init) {
      this.pointer('pointerdown', { ...point, ...init });
      this.pointer('pointerup', { ...point, ...init });
      this.pointer('click', { ...point, ...init });
    },
    /** The canvas pixel `position` projects to. */
    project(position) {
      const { camera, size } = getState();
      camera.updateMatrixWorld();
      const point = new Vector3(...position).project(camera);
      return { x: Math.round(((point.x + 1) / 2) * size.width), y: Math.round(((1 - point.y) / 2) * size.height) };
    },
    /** The scene graph, camera and default controls as plain data. */
    record() {
      const { scene, camera, controls } = getState();
      return {
        scene: describeSceneState(scene),
        camera: plain({
          type: camera.type,
          position: camera.position,
          rotation: camera.rotation,
          fov: camera.fov,
          aspect: camera.aspect,
          near: camera.near,
          far: camera.far,
        }),
        controls: controls ? plain({
          target: controls.target,
          enabled: controls.enabled,
          minDistance: controls.minDistance,
          maxDistance: controls.maxDistance,
          enableDamping: controls.enableDamping,
        }) : null,
      };
    },
  };
}

/**
 * Stand-in orbit/map controls for parity scripts, built on the host's
 * `useThree`: they hold a target and the orbit limits, and `makeDefault`
 * publishes them as the scene's controls, without listening to the pointer.
 */
export function stubControlsModule({ useEffect, useState, useThree, Vector3 }) {
  function OrbitControls({ makeDefault, target, minDistance, maxDistance, enableDamping = true }) {
    const set = useThree((state) => state.set);
    const [controls] = useState(() => ({ target: new Vector3(...(target || [0, 0, 0])), enabled: true, update() {}, addEventListener() {}, removeEventListener() {} }));
    Object.assign(controls, { minDistance, maxDistance, enableDamping });
    useEffect(() => {
      if (!makeDefault) return undefined;
      set({ controls });
      return () => set({ controls: null });
    }, [makeDefault, set, controls]);
    return null;
  }
  return { OrbitControls, MapControls: OrbitControls };
}

/** Golden-file JSON: one line per value that fits in 100 characters, nested otherwise. */
export function formatGolden(value, indent = '') {
  const flat = JSON.stringify(value);
  if (value === null || typeof value !== 'object' || flat.length <= 100) return flat;
  const inner = `${indent} `;
  const lines = Array.isArray(value)
    ? value.map((item) => inner + formatGolden(item, inner))
    : Object.entries(value).filter(([, item]) => item !== undefined).map(([key, item]) => `${inner}${JSON.stringify(key)}: ${formatGolden(item, inner)}`);
  return Array.isArray(value) ? `[\n${lines.join(',\n')}\n${indent}]` : `{\n${lines.join(',\n')}\n${indent}}`;
}

// Leaf values by path; arrays of numbers (transforms, colors) stay one leaf.
function flatten(value, path, out) {
  if (value === undefined) return out;
  const leaf = value === null || typeof value !== 'object' || (Array.isArray(value) && value.every((item) => typeof item !== 'object'));
  if (leaf) out.set(path, value);
  else for (const [key, item] of Object.entries(value)) flatten(item, path ? `${path}/${key}` : key, out);
  return out;
}

/**
 * What changed from `base` to `next` (plain records): `[path, value]` for a
 * value set or changed, `[path]` alone for a removed one, so a removal never
 * reads as a value that became null.
 */
export function recordChanges(base, next) {
  const before = flatten(base, '', new Map());
  const after = flatten(next, '', new Map());
  const changes = [];
  for (const [path, value] of after) if (!before.has(path) || JSON.stringify(value) !== JSON.stringify(before.get(path))) changes.push([path, value]);
  for (const path of before.keys()) if (!after.has(path)) changes.push([path]);
  return changes.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** The serializable part of the props a view passed its canvas. */
export function canvasProps(handle) {
  return plain(handle.props);
}
