// React access to the enclosing scene root: `useThree` reads its live state, `useFrame` joins its frame loop, and `SceneParent` names the object new scene objects attach to.
import { createContext, useContext, useLayoutEffect, useRef, useSyncExternalStore } from 'react';

const SceneRootContext = createContext(null);
const SceneParentContext = createContext(null);
const identity = (state) => state;

/** Provides `root` (from `createSceneRoot`) to a scene subtree, attaching top-level objects to its scene. */
export function SceneRoot({ root, children }) {
  return (
    <SceneRootContext.Provider value={root}>
      <SceneParentContext.Provider value={root.getState().scene}>{children}</SceneParentContext.Provider>
    </SceneRootContext.Provider>
  );
}

/** Makes `object` the parent that scene objects created by `children` attach to. */
export function SceneParent({ object, children }) {
  return <SceneParentContext.Provider value={object}>{children}</SceneParentContext.Provider>;
}

export function useSceneRoot() {
  const root = useContext(SceneRootContext);
  if (!root) throw new Error('Three.js scene hooks must be used inside <ThreeCanvas>');
  return root;
}

export function useSceneParent() {
  return useContext(SceneParentContext);
}

/**
 * The root's state — `{ gl, scene, camera, raycaster, clock, controls, surface,
 * size, dpr, frameloop, invalidate, set, get }` — or the part
 * `selector` picks. The component re-renders when the selected value changes.
 */
export function useThree(selector = identity) {
  const root = useSceneRoot();
  return useSyncExternalStore(root.subscribe, () => selector(root.getState()));
}

/**
 * Runs `callback(state, delta)` on every frame of this scene. Callbacks run in
 * ascending `priority`, then subscription order; a positive priority means the
 * callback renders the scene itself and the root stops rendering for it.
 */
export function useFrame(callback, priority = 0) {
  const root = useSceneRoot();
  const ref = useRef(callback);
  useLayoutEffect(() => {
    ref.current = callback;
  });
  useLayoutEffect(() => root.subscribeFrame(ref, priority), [root, priority]);
}
