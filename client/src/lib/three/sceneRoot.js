// One canvas's scene state — renderer, camera, size, pixel ratio, frame callbacks and pointer dispatch — as a small subscribable store the React host and hooks read.
//
// Renderer and camera defaults reproduce the react-three-fiber `<Canvas>` the
// scenes were authored against (and that `server/lib/threejs/threejsModelEnvironment.js`
// stamps onto exported models): an antialiased, alpha, high-performance
// `WebGLRenderer` with sRGB output and ACES Filmic tone mapping, and a 75°
// perspective camera at z=5 looking at the origin unless options say otherwise.
// Every state change requests a frame, so `frameloop: 'demand'` scenes redraw
// after React-driven changes without each caller remembering to invalidate.
import {
  ACESFilmicToneMapping, BasicShadowMap, PCFShadowMap, PerspectiveCamera, Raycaster, Scene, SRGBColorSpace,
  VSMShadowMap, WebGLRenderer,
} from 'three';
import { assignProps } from './assignProps.js';
import { addFrameRoot, isStepping, requestFrames } from './frameLoop.js';
import { createPointerEvents } from './pointerEvents.js';
import { withExpectedContextLoss } from '../consoleFilters.js';

// three 0.187 renders PCFSoftShadowMap as PCFShadowMap with a removal warning, so soft shadows map there directly.
const SHADOW_TYPES = { basic: BasicShadowMap, percentage: PCFShadowMap, soft: PCFShadowMap, variance: VSMShadowMap };
// Renderer options three reads only at construction; everything else is written onto the instance.
const CONSTRUCTOR_OPTIONS = new Set([
  'canvas', 'context', 'alpha', 'antialias', 'depth', 'stencil', 'premultipliedAlpha', 'preserveDrawingBuffer',
  'powerPreference', 'failIfMajorPerformanceCaveat', 'precision', 'logarithmicDepthBuffer', 'reversedDepthBuffer',
]);

/** The pixel ratio for a `dpr` option: a fixed number, or `[min, max]` clamping the device ratio. */
export function resolveDpr(dpr = [1, 2]) {
  const device = typeof window === 'undefined' ? 1 : window.devicePixelRatio || 2;
  return Array.isArray(dpr) ? Math.min(Math.max(dpr[0], device), dpr[1]) : dpr;
}

function createCamera(options) {
  if (options?.isCamera) return options;
  const camera = new PerspectiveCamera(75, 0, 0.1, 1000);
  camera.position.z = 5;
  if (options) assignProps(camera, options);
  if (!options?.rotation) camera.lookAt(0, 0, 0);
  return camera;
}

function now() {
  return performance.now() / 1000;
}

/**
 * A scene root. `camera` is a camera instance or the options for the default
 * one, applied once at creation. The renderer is created later, by
 * `createRenderer()`, once the canvas element exists.
 */
export function createSceneRoot({ camera: cameraOptions } = {}) {
  const listeners = new Set();
  const clock = { elapsedTime: 0, getElapsedTime() { return this.elapsedTime; } };
  let frameCallbacks = [];
  let renderTakers = 0;
  let pendingFrames = 0;
  let active = false;
  let ready = false;
  let contextLost = false;
  let disposed = false;
  let startedAt = 0;
  let stopLoop = null;
  let requestedDpr = [1, 2];
  let appliedShadows;
  let state;

  const notify = () => { for (const listener of listeners) listener(); };
  const set = (partial) => {
    state = { ...state, ...(typeof partial === 'function' ? partial(state) : partial) };
    notify();
    root.invalidate();
  };
  const get = () => state;

  function resize() {
    const { gl, camera, size, dpr } = state;
    // A zero or sub-pixel measurement (a collapsed panel, a hidden tab) keeps the last projection and buffer.
    if (size.width < 1 || size.height < 1) return;
    camera.aspect = size.width / size.height;
    camera.updateProjectionMatrix();
    if (gl) {
      gl.setPixelRatio?.(dpr);
      gl.setSize?.(size.width, size.height, typeof HTMLCanvasElement !== 'undefined' && gl.domElement instanceof HTMLCanvasElement);
    }
  }

  function settleReady() {
    if (ready || !state.gl || state.size.width < 1 || state.size.height < 1) return;
    ready = true;
    notify();
  }

  function applyShadowsToRenderer(shadows) {
    const shadowMap = state.gl?.shadowMap;
    if (!shadowMap) return;
    shadowMap.enabled = !!shadows;
    shadowMap.type = SHADOW_TYPES[shadows] ?? PCFShadowMap;
    shadowMap.needsUpdate = true;
  }

  function runFrame(delta) {
    if (contextLost) return;
    const callbacks = frameCallbacks;
    for (const callback of callbacks) callback.ref.current(state, delta);
    if (!renderTakers) state.gl?.render?.(state.scene, state.camera);
  }

  const root = {
    onError: null,
    onPointerMissed: null,
    getState: get,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    /** True once the renderer exists and the canvas has had a real size; the scene mounts from then on. */
    isReady: () => ready,
    /** True while the WebGL context is lost and rendering is paused. */
    isContextLost: () => contextLost,
    /** True once intentional teardown has started. */
    isDisposed: () => disposed,
    /** Pauses frames when the context is lost; re-applies renderer settings and resumes when restored. */
    setContextLost(lost) {
      const next = Boolean(lost);
      if (next === contextLost) return;
      contextLost = next;
      if (contextLost) {
        pendingFrames = 0;
      } else {
        state.gl?.resetState?.();
        resize();
        applyShadowsToRenderer(appliedShadows ?? false);
        if (active) {
          startedAt = now() - clock.elapsedTime;
          root.invalidate();
        }
      }
      notify();
    },

    /** `option` is the renderer options, or `defaults => renderer` building a stand-in. */
    createRenderer(canvas, option) {
      if (state.gl) return state.gl;
      const defaults = { canvas, powerPreference: 'high-performance', antialias: true, alpha: true };
      const gl = typeof option === 'function' ? option(defaults) : new WebGLRenderer({ ...defaults, ...option });
      const options = typeof option === 'function' ? {} : option || {};
      if (options.outputColorSpace === undefined) gl.outputColorSpace = SRGBColorSpace;
      if (options.toneMapping === undefined) gl.toneMapping = ACESFilmicToneMapping;
      for (const [key, value] of Object.entries(options)) {
        if (!CONSTRUCTOR_OPTIONS.has(key) && key in gl) gl[key] = value;
      }
      set({ gl });
      root.setShadows(appliedShadows ?? false);
      resize();
      settleReady();
      return gl;
    },

    setSize({ width, height }) {
      const previous = state.size;
      if (previous.width === width && previous.height === height) return;
      set({ size: { width, height } });
      resize();
      settleReady();
    },

    setDpr(dpr = [1, 2]) {
      requestedDpr = dpr;
      const value = resolveDpr(dpr);
      if (value === state.dpr) return;
      set({ dpr: value });
      resize();
    },
    /** Re-resolves the last requested `dpr` after the device pixel ratio changed (zoom, another display). */
    refreshDpr() {
      root.setDpr(requestedDpr);
    },

    setShadows(shadows = false) {
      const shadowMap = state.gl?.shadowMap;
      if (!shadowMap) {
        appliedShadows = shadows;
        return;
      }
      if (shadows === appliedShadows && shadowMap.enabled === !!shadows) return;
      appliedShadows = shadows;
      const { enabled, type } = shadowMap;
      shadowMap.enabled = !!shadows;
      shadowMap.type = SHADOW_TYPES[shadows] ?? PCFShadowMap;
      if (enabled !== shadowMap.enabled || type !== shadowMap.type) shadowMap.needsUpdate = true;
      root.invalidate();
    },

    setFrameloop(frameloop = 'always') {
      if (frameloop === state.frameloop) return;
      set({ frameloop });
      requestFrames();
    },

    /** Requests a frame for a `demand` root, or two when asked from inside a frame callback. */
    invalidate() {
      if (!active || contextLost || state.frameloop === 'never') return;
      pendingFrames = Math.max(pendingFrames, isStepping() ? 2 : 1);
      requestFrames();
    },
    /** Runs one frame at `time` seconds, for `frameloop: 'never'` roots driven by a caller. */
    advance(time) {
      const delta = time - clock.elapsedTime;
      clock.elapsedTime = time;
      runFrame(delta);
    },
    wantsFrame: () => active && !contextLost && (state.frameloop === 'always' || pendingFrames > 0),
    step() {
      const elapsed = now() - startedAt;
      const delta = Math.max(0, elapsed - clock.elapsedTime);
      clock.elapsedTime = elapsed;
      runFrame(delta);
      pendingFrames = Math.max(0, pendingFrames - 1);
      return state.frameloop === 'always' ? 1 : pendingFrames;
    },
    /** Stops a root whose frame callback threw and hands the error to its canvas. */
    fail(error) {
      root.deactivate();
      if (root.onError) root.onError(error);
      else console.error(`❌ Three.js frame callback failed: ${error?.message}`);
    },

    /** `callbackRef.current(state, delta)` runs every frame, lowest priority first; a positive priority takes over rendering. */
    subscribeFrame(callbackRef, priority = 0) {
      const entry = { ref: callbackRef, priority };
      frameCallbacks = [...frameCallbacks, entry].sort((a, b) => a.priority - b.priority);
      if (priority > 0) renderTakers += 1;
      return () => {
        frameCallbacks = frameCallbacks.filter((item) => item !== entry);
        if (priority > 0) renderTakers -= 1;
      };
    },

    /** Starts frames for a mounted scene. The clock resumes where it stopped, so hidden time is not replayed. */
    activate() {
      if (active) return;
      active = true;
      startedAt = now() - clock.elapsedTime;
      stopLoop = addFrameRoot(root);
      root.invalidate();
    },
    deactivate() {
      if (!active) return;
      active = false;
      pendingFrames = 0;
      stopLoop?.();
      stopLoop = null;
    },

    /** Final teardown: stops frames and pointer listening and releases the renderer. */
    dispose() {
      if (disposed) return;
      disposed = true;
      root.deactivate();
      root.events.disconnect();
      const { gl } = state;
      if (!gl) return;
      try {
        withExpectedContextLoss(() => {
          gl.dispose?.();
          // dispose() keeps the WebGL context until garbage collection, and browsers cap live contexts.
          gl.forceContextLoss?.();
        });
      } catch (error) {
        console.warn(`⚠️ Three.js renderer teardown was incomplete: ${error?.message}`);
      }
    },
  };

  const scene = new Scene();
  const camera = createCamera(cameraOptions);
  const raycaster = new Raycaster();
  raycaster.camera = camera;
  state = {
    gl: null,
    scene,
    camera,
    raycaster,
    clock,
    controls: null,
    surface: null,
    size: { width: 0, height: 0 },
    dpr: resolveDpr(),
    frameloop: 'always',
    set,
    get,
    invalidate: () => root.invalidate(),
  };
  root.events = createPointerEvents(get, () => root.onPointerMissed);
  return root;
}
