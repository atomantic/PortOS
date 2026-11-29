// Hooks that build, attach and dispose Three.js scene content from React components: factory-built objects, shared objects, owned resources, scene properties and pointer handlers.
//
// Objects are constructed during render (pure: nothing touches the scene) and
// attached to the nearest `SceneParent` in a layout effect, so children attach
// before their parent and a scene is complete before its first frame. Effects
// can replay under Strict Mode or a hidden Suspense/Activity boundary; detached
// objects are re-attached, and a disposed geometry, material or texture
// re-uploads on its next draw, so replay never leaves a broken object behind.
//
// Ownership: `useSceneObject` disposes the geometries, materials and disposable
// objects (lights, instanced meshes) its factory built, except resources from
// `useSceneResource`, which that hook disposes for its own component. Content
// sharing a loader cache's resources (a cached model or a clone of one) is
// attached with `useSceneAttachment`, which never disposes.
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { assignProps } from './assignProps.js';
import { POINTER_HANDLERS } from './pointerEvents.js';
import { useSceneParent, useSceneRoot } from './sceneContext.jsx';

const separatelyOwned = new WeakSet();

function builtResources(object) {
  const resources = new Set();
  object.traverse((node) => {
    if (typeof node.dispose === 'function' && !node.isScene) resources.add(node);
    if (node.geometry && !separatelyOwned.has(node.geometry)) resources.add(node.geometry);
    for (const material of [node.material].flat()) {
      if (material && !separatelyOwned.has(material)) resources.add(material);
    }
  });
  return resources;
}

function useAttached(object) {
  const parent = useSceneParent();
  const root = useSceneRoot();
  useLayoutEffect(() => {
    if (!object || !parent) return undefined;
    parent.add(object);
    root.getState().invalidate();
    return () => {
      parent.remove(object);
      root.getState().invalidate();
    };
  }, [parent, object, root]);
}

/**
 * Builds an object subtree with `factory()` whenever `deps` change, attaches it
 * to the enclosing parent, and disposes what the factory built when it is
 * replaced or unmounted. Returns the object (null when the factory returns
 * none), so frame callbacks and effects can update it in place.
 */
export function useSceneObject(factory, deps) {
  // The caller's deps decide when the factory rebuilds.
  const built = useMemo(() => {
    const object = factory();
    return object ? { object, resources: builtResources(object) } : null;
  }, deps);
  useLayoutEffect(() => {
    if (!built) return undefined;
    return () => { for (const resource of built.resources) resource.dispose(); };
  }, [built]);
  useAttached(built?.object ?? null);
  return built?.object ?? null;
}

/** Attaches an object something else owns (a cached model, a clone sharing its resources) without ever disposing it. */
export function useSceneAttachment(object) {
  useAttached(object ?? null);
}

/**
 * A geometry, material, texture or render target owned by this component:
 * built by `factory()` when `deps` change and disposed when replaced or
 * unmounted. Scene objects may share it; `useSceneObject` never disposes it.
 */
export function useSceneResource(factory, deps) {
  // The caller's deps decide when the factory rebuilds.
  const resource = useMemo(() => {
    const value = factory();
    if (value) separatelyOwned.add(value);
    return value;
  }, deps);
  useLayoutEffect(() => {
    if (!resource) return undefined;
    return () => resource.dispose?.();
  }, [resource]);
  return resource;
}

/** Sets `scene[name]` (background, fog, environment) while mounted and restores the value it replaced. */
export function useSceneProperty(name, value) {
  const root = useSceneRoot();
  useLayoutEffect(() => {
    const { scene, invalidate } = root.getState();
    const previous = scene[name];
    scene[name] = value;
    invalidate();
    return () => {
      scene[name] = previous;
      root.getState().invalidate();
    };
  }, [root, name, value]);
}

/**
 * Writes `props` onto `target` — a scene object or material, or an array of
 * them — after each render in which a value changed: arrays into vectors and
 * eulers, numbers into scales, color strings into colors (see assignProps.js).
 * An undefined or omitted key keeps its last value, so pass a default
 * explicitly to reset one. Requests a frame, so `demand` scenes redraw.
 */
export function useObjectProps(target, props) {
  const root = useSceneRoot();
  const [applied] = useState(() => new WeakMap());
  useLayoutEffect(() => {
    let changed = false;
    for (const object of [target].flat()) {
      if (!object) continue;
      changed = assignProps(object, props, applied.get(object) ?? null) || changed;
      applied.set(object, props);
    }
    if (changed) root.getState().invalidate();
  });
}

/**
 * Delivers pointer events on `object` and its descendants to `handlers`
 * (`onClick`, `onPointerOver`, ...; see pointerEvents.js for the semantics).
 * Handlers may be fresh closures every render; registration follows only
 * whether any handler is present.
 */
export function useObjectEvents(object, handlers) {
  const root = useSceneRoot();
  const ref = useRef(handlers);
  useLayoutEffect(() => {
    ref.current = handlers;
  });
  const listening = POINTER_HANDLERS.some((name) => handlers?.[name]);
  useLayoutEffect(() => {
    if (!object || !listening) return undefined;
    return root.events.register(object, ref);
  }, [root, object, listening]);
}
