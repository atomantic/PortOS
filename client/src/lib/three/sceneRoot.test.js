import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ACESFilmicToneMapping, BasicShadowMap, NoToneMapping, PCFShadowMap, PerspectiveCamera, SRGBColorSpace, Vector3, VSMShadowMap,
} from 'three';
import { createSceneRoot, resolveDpr } from './sceneRoot.js';

const renderers = vi.hoisted(() => []);
vi.mock('three', async (importOriginal) => {
  const actual = await importOriginal();
  // The constructor options and the instance fields three exposes, without a WebGL context.
  class WebGLRenderer {
    constructor(options) {
      Object.assign(this, {
        options, domElement: options.canvas, toneMapping: actual.NoToneMapping, outputColorSpace: actual.SRGBColorSpace, toneMappingExposure: 1,
        shadowMap: { enabled: false, type: actual.PCFShadowMap, needsUpdate: false },
        render: vi.fn(), setSize: vi.fn(), setPixelRatio: vi.fn(), dispose: vi.fn(), forceContextLoss: vi.fn(),
      });
      renderers.push(this);
    }
  }
  return { ...actual, WebGLRenderer };
});

let frames;
let clock;
beforeEach(() => {
  renderers.length = 0;
  frames = [];
  clock = 1000;
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => frames.push(callback));
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
});
// The loop is shared module state: let any frame a test left queued run, so the next test starts idle.
afterEach(() => {
  for (let guard = 0; frames.length && guard < 10; guard++) runFrame();
  vi.restoreAllMocks();
});

const runFrame = (advanceMs = 16) => {
  clock += advanceMs;
  const pending = frames.splice(0);
  for (const callback of pending) callback(clock);
  return pending.length;
};

function mountedRoot(options, { gl, frameloop = 'demand' } = {}) {
  const root = createSceneRoot(options);
  root.createRenderer(document.createElement('canvas'), gl);
  root.setFrameloop(frameloop);
  root.setSize({ width: 400, height: 200 });
  return root;
}

describe('renderer', () => {
  it('creates an antialiased, alpha, high-performance renderer with sRGB output and ACES tone mapping', () => {
    const canvas = document.createElement('canvas');
    const root = createSceneRoot();
    const gl = root.createRenderer(canvas, { preserveDrawingBuffer: true, toneMappingExposure: 0.8 });
    expect(gl.options).toEqual({ canvas, powerPreference: 'high-performance', antialias: true, alpha: true, preserveDrawingBuffer: true, toneMappingExposure: 0.8 });
    expect(gl).toMatchObject({ outputColorSpace: SRGBColorSpace, toneMapping: ACESFilmicToneMapping, toneMappingExposure: 0.8 });
    // Construction-only options are not written onto the instance.
    expect('preserveDrawingBuffer' in gl).toBe(false);
    expect(root.getState().gl).toBe(gl);
    expect(root.createRenderer(canvas)).toBe(gl);
    expect(renderers).toHaveLength(1);
  });

  it('keeps tone mapping and color space the caller chose', () => {
    const gl = createSceneRoot().createRenderer(document.createElement('canvas'), { alpha: false, toneMapping: NoToneMapping, outputColorSpace: 'srgb-linear' });
    expect(gl).toMatchObject({ toneMapping: NoToneMapping, outputColorSpace: 'srgb-linear' });
    expect(gl.options.alpha).toBe(false);
  });

  it('releases the renderer and its context on dispose, including one a factory built', () => {
    mountedRoot().dispose();
    expect(renderers[0].dispose).toHaveBeenCalledOnce();
    expect(renderers[0].forceContextLoss).toHaveBeenCalledOnce();
    const built = { render() {}, dispose: vi.fn(), forceContextLoss: vi.fn(), setSize() {}, setPixelRatio() {} };
    const factory = vi.fn(() => built);
    const root = mountedRoot(undefined, { gl: factory });
    expect(factory).toHaveBeenCalledWith(expect.objectContaining({ antialias: true, alpha: true, powerPreference: 'high-performance' }));
    root.dispose();
    expect(built.dispose).toHaveBeenCalledOnce();
    expect(built.forceContextLoss).toHaveBeenCalledOnce();
  });
});

describe('camera and size', () => {
  it('starts a 75° camera at z=5 looking at the origin, applying options once', () => {
    const fallback = createSceneRoot().getState().camera;
    expect(fallback).toMatchObject({ fov: 75, near: 0.1, far: 1000 });
    expect(fallback.position.toArray()).toEqual([0, 0, 5]);
    const camera = createSceneRoot({ camera: { position: [0, 15, 40], fov: 60, near: 0.5 } }).getState().camera;
    expect(camera).toMatchObject({ fov: 60, near: 0.5 });
    expect(camera.getWorldDirection(new Vector3()).dot(new Vector3(0, -15, -40).normalize())).toBeCloseTo(1);
    // An explicit rotation is kept instead of looking at the origin.
    expect(createSceneRoot({ camera: { rotation: [0.25, 0, 0] } }).getState().camera.rotation.x).toBeCloseTo(0.25);
    const instance = new PerspectiveCamera();
    expect(createSceneRoot({ camera: instance }).getState().camera).toBe(instance);
  });

  it('fits the camera and drawing buffer to the measured size and ignores degenerate measurements', () => {
    const root = mountedRoot({ camera: { fov: 40 } });
    const gl = renderers[0];
    expect(root.getState().camera.aspect).toBe(2);
    expect(gl.setSize).toHaveBeenLastCalledWith(400, 200, true);
    expect(gl.setPixelRatio).toHaveBeenLastCalledWith(root.getState().dpr);
    gl.setSize.mockClear();
    root.setSize({ width: 0, height: 200 });
    expect(root.getState().size).toMatchObject({ width: 0, height: 200 });
    expect(root.getState().camera.aspect).toBe(2);
    expect(gl.setSize).not.toHaveBeenCalled();
    root.setSize({ width: 300, height: 300 });
    expect(root.getState().camera.aspect).toBe(1);
  });

  it('is ready to mount its scene only with a renderer and a real size', () => {
    const root = createSceneRoot();
    const listener = vi.fn();
    root.subscribe(listener);
    root.setSize({ width: 400, height: 0 });
    root.createRenderer(document.createElement('canvas'));
    expect(root.isReady()).toBe(false);
    root.setSize({ width: 400, height: 200 });
    expect(root.isReady()).toBe(true);
    // Ready latches: a later collapse keeps the scene mounted.
    root.setSize({ width: 0, height: 0 });
    expect(root.isReady()).toBe(true);
    expect(listener).toHaveBeenCalled();
  });

  it('clamps the device pixel ratio into a [min, max] range and follows it', () => {
    vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(3);
    expect(resolveDpr([1, 2])).toBe(2);
    expect(resolveDpr([1, 1.5])).toBe(1.5);
    expect(resolveDpr(0.75)).toBe(0.75);
    const root = mountedRoot();
    root.setDpr([1, 4]);
    expect(root.getState().dpr).toBe(3);
    window.devicePixelRatio = 1;
    vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(1.25);
    root.refreshDpr();
    expect(root.getState().dpr).toBe(1.25);
    expect(renderers[0].setPixelRatio).toHaveBeenLastCalledWith(1.25);
  });

  it('maps shadow modes onto the renderer, soft shadows rendering as PCF', () => {
    const root = mountedRoot();
    const { shadowMap } = renderers[0];
    root.setShadows('soft');
    expect(shadowMap).toMatchObject({ enabled: true, type: PCFShadowMap });
    root.setShadows('basic');
    expect(shadowMap).toMatchObject({ enabled: true, type: BasicShadowMap, needsUpdate: true });
    root.setShadows('variance');
    expect(shadowMap).toMatchObject({ enabled: true, type: VSMShadowMap });
    root.setShadows(false);
    expect(shadowMap.enabled).toBe(false);
  });
});

describe('frames', () => {
  it('renders a demand root once per invalidation, twice when invalidated from a frame callback', () => {
    const root = mountedRoot();
    const callback = { current: vi.fn() };
    root.subscribeFrame(callback);
    root.invalidate();
    expect(frames).toHaveLength(0);
    root.activate();
    expect(runFrame()).toBe(1);
    expect(renderers[0].render).toHaveBeenCalledOnce();
    expect(runFrame()).toBe(0);
    callback.current = vi.fn(() => root.invalidate());
    root.invalidate();
    runFrame();
    runFrame();
    expect(callback.current).toHaveBeenCalledTimes(2);
    root.deactivate();
  });

  it('keeps an always root rendering until it is deactivated, without replaying hidden time', () => {
    const root = mountedRoot(undefined, { frameloop: 'always' });
    const elapsed = [];
    root.subscribeFrame({ current: (state, delta) => elapsed.push([state.clock.elapsedTime, delta]) });
    root.activate();
    runFrame(100);
    runFrame(100);
    root.deactivate();
    expect(runFrame()).toBe(1);
    expect(runFrame()).toBe(0);
    clock += 60_000;
    root.activate();
    runFrame(100);
    expect(elapsed.map(([time]) => time)).toEqual([0.1, 0.2, 0.3].map((value) => expect.closeTo(value)));
    expect(elapsed.every(([, delta]) => delta > 0.09 && delta < 0.11)).toBe(true);
    root.deactivate();
  });

  it('runs frame callbacks by priority and stops rendering for a positive-priority callback', () => {
    const root = mountedRoot();
    const order = [];
    const late = root.subscribeFrame({ current: () => order.push('late') }, 1);
    root.subscribeFrame({ current: () => order.push('default') });
    root.subscribeFrame({ current: () => order.push('controls') }, -1);
    root.advance(1);
    expect(order).toEqual(['controls', 'default', 'late']);
    expect(renderers[0].render).not.toHaveBeenCalled();
    late();
    root.advance(2);
    expect(renderers[0].render).toHaveBeenCalledOnce();
  });

  it('drives never roots from the caller with the delta since the last frame', () => {
    const root = mountedRoot(undefined, { frameloop: 'never' });
    const seen = [];
    root.subscribeFrame({ current: (state, delta) => seen.push([state.clock.getElapsedTime(), delta]) });
    root.activate();
    root.invalidate();
    expect(frames).toHaveLength(0);
    root.advance(0.5);
    root.advance(2);
    expect(seen).toEqual([[0.5, 0.5], [2, 1.5]]);
  });

  it('hands a throwing frame callback to the canvas and keeps other roots running', () => {
    const failing = mountedRoot(undefined, { frameloop: 'always' });
    const healthy = mountedRoot(undefined, { frameloop: 'always' });
    const error = new Error('frame failed');
    failing.onError = vi.fn();
    failing.subscribeFrame({ current: () => { throw error; } });
    const ticks = vi.fn();
    healthy.subscribeFrame({ current: ticks });
    failing.activate();
    healthy.activate();
    runFrame();
    runFrame();
    expect(failing.onError).toHaveBeenCalledExactlyOnceWith(error);
    expect(ticks).toHaveBeenCalledTimes(2);
    healthy.deactivate();
  });

  it('requests a frame for every state change of an active demand root', () => {
    const root = mountedRoot();
    root.activate();
    runFrame();
    root.getState().set({ controls: {} });
    expect(runFrame()).toBe(1);
    root.deactivate();
  });
});

describe('context loss and restoration', () => {
  it('pauses runFrame and reports wantsFrame() === false while context is lost', () => {
    const root = mountedRoot(undefined, { frameloop: 'always' });
    const gl = renderers[0];
    const tick = vi.fn();
    root.subscribeFrame({ current: tick });
    root.activate();
    expect(root.wantsFrame()).toBe(true);
    runFrame();
    expect(tick).toHaveBeenCalledTimes(1);
    expect(gl.render).toHaveBeenCalledTimes(1);

    root.setContextLost(true);
    expect(root.isContextLost()).toBe(true);
    expect(root.wantsFrame()).toBe(false);
    root.invalidate();
    expect(root.wantsFrame()).toBe(false);
    runFrame();
    root.advance(5);
    expect(tick).toHaveBeenCalledTimes(1);
    expect(gl.render).toHaveBeenCalledTimes(1);
    root.deactivate();
  });

  it('re-applies pixel ratio, size, and shadows and resumes rendering on restoration', () => {
    const root = mountedRoot(undefined, { frameloop: 'always' });
    const gl = renderers[0];
    gl.resetState = vi.fn();
    root.setShadows('basic');
    root.setDpr(1.5);
    root.activate();
    runFrame();
    gl.setSize.mockClear();
    gl.setPixelRatio.mockClear();
    gl.render.mockClear();
    gl.shadowMap.needsUpdate = false;

    root.setContextLost(true);
    expect(root.wantsFrame()).toBe(false);

    root.setContextLost(false);
    expect(root.isContextLost()).toBe(false);
    expect(root.wantsFrame()).toBe(true);
    expect(gl.resetState).toHaveBeenCalledOnce();
    expect(gl.setPixelRatio).toHaveBeenLastCalledWith(1.5);
    expect(gl.setSize).toHaveBeenLastCalledWith(400, 200, true);
    expect(gl.shadowMap).toMatchObject({ enabled: true, type: BasicShadowMap, needsUpdate: true });

    runFrame();
    expect(gl.render).toHaveBeenCalledTimes(1);
    root.deactivate();
  });

  it('marks intentional teardown as disposed and keeps dispose idempotent', () => {
    const root = mountedRoot();
    expect(root.isDisposed()).toBe(false);
    root.dispose();
    expect(root.isDisposed()).toBe(true);
    root.dispose();
    expect(renderers[0].dispose).toHaveBeenCalledOnce();
    expect(renderers[0].forceContextLoss).toHaveBeenCalledOnce();
  });
});
