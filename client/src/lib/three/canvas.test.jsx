import { Component, StrictMode, createContext, useContext } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Mesh, MeshBasicMaterial } from 'three';
import { __resetWebGLAvailableCache } from '../webglSupport.js';
import { ThreeCanvas } from './canvas.jsx';
import { useFrame, useThree } from './sceneContext.jsx';
import { useObjectEvents, useSceneObject } from './sceneObject.js';

const renderers = vi.hoisted(() => []);
const failure = vi.hoisted(() => ({ create: null }));
vi.mock('three', async (importOriginal) => {
  const actual = await importOriginal();
  // A renderer without a WebGL context; render() updates matrices as a real draw does.
  class WebGLRenderer {
    constructor(options) {
      if (failure.create) throw failure.create;
      Object.assign(this, {
        options, domElement: options.canvas, toneMapping: actual.NoToneMapping, outputColorSpace: actual.SRGBColorSpace,
        toneMappingExposure: 1, shadowMap: { enabled: false, type: actual.PCFShadowMap, needsUpdate: false },
        render: vi.fn((scene, camera) => { scene.updateMatrixWorld(); camera.updateMatrixWorld(); }),
        setSize: vi.fn(), setPixelRatio: vi.fn(), dispose: vi.fn(), forceContextLoss: vi.fn(),
      });
      renderers.push(this);
    }
  }
  return { ...actual, WebGLRenderer };
});

let size;
let observers;
let frames;
beforeEach(() => {
  renderers.length = 0;
  failure.create = null;
  size = { width: 400, height: 200 };
  observers = [];
  frames = [];
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => ({ ...size, top: 0, left: 0, x: 0, y: 0, right: size.width, bottom: size.height }));
  vi.stubGlobal('ResizeObserver', class {
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe() {}
    disconnect() { this.disconnected = true; }
  });
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((callback) => frames.push(callback));
});
afterEach(() => {
  // The frame loop is shared module state: unmount, then let queued frames run so the next test starts idle.
  cleanup();
  for (let guard = 0; frames.length && guard < 10; guard++) act(() => { for (const callback of frames.splice(0)) callback(performance.now()); });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const resize = (next) => {
  size = next;
  act(() => { for (const observer of observers) if (!observer.disconnected) observer.callback([]); });
};
const runFrames = () => act(() => { for (const callback of frames.splice(0)) callback(performance.now()); });
const pointer = (target, type, x, y) => {
  const EventType = type.startsWith('pointer') ? PointerEvent : MouseEvent;
  const event = new EventType(type, { bubbles: true, clientX: x, clientY: y, pointerId: 1, button: 0 });
  Object.defineProperties(event, { offsetX: { value: x }, offsetY: { value: y } });
  act(() => { target.dispatchEvent(event); });
};

class Boundary extends Component {
  state = { error: null };
  static getDerivedStateFromError(error) { return { error }; }
  render() { return this.state.error ? <p role="alert">{this.state.error.message}</p> : this.props.children; }
}

const Outer = createContext('none');

describe('ThreeCanvas', () => {
  it('mounts the scene in the caller tree once the renderer and a real size exist', () => {
    let seen = null;
    function Probe() {
      const camera = useThree((state) => state.camera);
      const surface = useThree((state) => state.surface);
      seen = { context: useContext(Outer), fov: camera.fov, aspect: camera.aspect, surface };
      useSceneObject(() => new Mesh(new BoxGeometry(), new MeshBasicMaterial()), []);
      return null;
    }
    size = { width: 400, height: 0 };
    render(
      <Outer value="outer">
        <ThreeCanvas data-testid="wrapper" className="example" style={{ background: 'black' }} camera={{ position: [0, 0, 3], fov: 45 }} gl={{ preserveDrawingBuffer: true }}>
          <Probe />
        </ThreeCanvas>
      </Outer>,
    );
    const wrapper = screen.getByTestId('wrapper');
    expect(wrapper).toHaveClass('example');
    expect(wrapper).toHaveStyle({ position: 'relative', overflow: 'hidden', background: 'black' });
    // No WebGL context for a container without a real size.
    expect(renderers).toHaveLength(0);
    expect(seen).toBe(null);
    resize({ width: 400, height: 200 });
    expect(wrapper.querySelector('canvas')).toBe(renderers[0].domElement);
    expect(renderers[0].options).toMatchObject({ preserveDrawingBuffer: true, antialias: true, alpha: true });
    expect(seen).toMatchObject({ context: 'outer', fov: 45, aspect: 2 });
    expect(seen.surface).toBe(wrapper);
    expect(renderers[0].setSize).toHaveBeenLastCalledWith(400, 200, true);
    runFrames();
    expect(renderers[0].render).toHaveBeenCalled();
    expect(renderers[0].render.mock.lastCall[0].children).toHaveLength(1);
  });

  it('follows frameloop, shadows and onPointerMissed changes and delivers pointer events from the canvas', () => {
    const clicks = [];
    let frameloop;
    function Target() {
      frameloop = useThree((state) => state.frameloop);
      const mesh = useSceneObject(() => new Mesh(new BoxGeometry(), new MeshBasicMaterial()), []);
      useObjectEvents(mesh, { onClick: () => clicks.push('mesh') });
      return null;
    }
    const tree = (missed, loop) => (
      <ThreeCanvas data-testid="wrapper" frameloop={loop} shadows="basic" onPointerMissed={() => clicks.push(missed)}>
        <Target />
      </ThreeCanvas>
    );
    const view = render(tree('first', 'demand'));
    view.rerender(tree('latest', 'demand'));
    runFrames();
    const canvas = screen.getByTestId('wrapper').querySelector('canvas');
    pointer(canvas, 'pointerdown', 200, 100);
    pointer(canvas, 'click', 200, 100);
    pointer(canvas, 'pointerdown', 5, 5);
    pointer(canvas, 'click', 5, 5);
    expect(clicks).toEqual(['mesh', 'latest']);
    expect(renderers[0].shadowMap).toMatchObject({ enabled: true });
    view.rerender(tree('latest', 'never'));
    expect(frameloop).toBe('never');
  });

  it('releases the renderer once on final removal, not on Strict Mode effect replay', async () => {
    const view = render(<StrictMode><ThreeCanvas /></StrictMode>);
    await act(async () => {});
    expect(renderers).toHaveLength(1);
    expect(renderers[0].dispose).not.toHaveBeenCalled();
    view.unmount();
    await act(async () => {});
    expect(renderers[0].dispose).toHaveBeenCalledOnce();
    expect(renderers[0].forceContextLoss).toHaveBeenCalledOnce();
  });

  it('surfaces a renderer that cannot be created to the nearest error boundary', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    failure.create = new Error('Error creating WebGL context.');
    render(<Boundary><ThreeCanvas /></Boundary>);
    expect(screen.getByRole('alert')).toHaveTextContent('Error creating WebGL context.');
  });

  it('surfaces a throwing frame callback to the nearest error boundary', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    function Broken() {
      useFrame(() => { throw new Error('frame failed'); });
      return null;
    }
    render(<Boundary><ThreeCanvas frameloop="always"><Broken /></ThreeCanvas></Boundary>);
    runFrames();
    expect(screen.getByRole('alert')).toHaveTextContent('frame failed');
  });

  it('forwards accessible name, role, describedby, and fallback text to the inner canvas without duplicating on the wrapper', () => {
    render(
      <ThreeCanvas
        data-testid="wrapper"
        ariaLabel="3D model viewer"
        ariaDescribedBy="model-desc"
        fallbackText="Interactive 3D model preview"
      />,
    );
    const wrapper = screen.getByTestId('wrapper');
    const canvas = wrapper.querySelector('canvas');
    expect(wrapper).not.toHaveAttribute('aria-label');
    expect(wrapper).not.toHaveAttribute('aria-describedby');
    expect(wrapper).not.toHaveAttribute('role');
    expect(canvas).toHaveAttribute('role', 'img');
    expect(canvas).toHaveAttribute('aria-label', '3D model viewer');
    expect(canvas).toHaveAttribute('aria-describedby', 'model-desc');
    expect(canvas).not.toHaveAttribute('aria-hidden');
    expect(canvas).toHaveTextContent('Interactive 3D model preview');
  });

  it('supports custom canvasRole and ariaLabelledBy on the inner canvas', () => {
    render(
      <ThreeCanvas
        data-testid="wrapper"
        canvasRole="application"
        ariaLabelledBy="scene-heading"
      />,
    );
    const wrapper = screen.getByTestId('wrapper');
    const canvas = wrapper.querySelector('canvas');
    expect(wrapper).not.toHaveAttribute('aria-labelledby');
    expect(canvas).toHaveAttribute('role', 'application');
    expect(canvas).toHaveAttribute('aria-labelledby', 'scene-heading');
    expect(canvas).not.toHaveAttribute('aria-label');
  });

  it('hides the inner canvas when decorative is true and strips raw aria-* props from the wrapper', () => {
    render(
      <ThreeCanvas
        data-testid="wrapper"
        decorative
        ariaLabel="Ignored when decorative"
        fallbackText="Ignored fallback"
        aria-label="Also ignored"
      />,
    );
    const wrapper = screen.getByTestId('wrapper');
    const canvas = wrapper.querySelector('canvas');
    expect(wrapper).not.toHaveAttribute('aria-hidden');
    expect(wrapper).not.toHaveAttribute('aria-label');
    expect(canvas).toHaveAttribute('aria-hidden', 'true');
    expect(canvas).toHaveAttribute('tabindex', '-1');
    expect(canvas).not.toHaveAttribute('role');
    expect(canvas).not.toHaveAttribute('aria-label');
    expect(canvas).toHaveTextContent('');
  });

  it('pauses rendering on webglcontextlost, shows inline reload overlay, and restores automatically on webglcontextrestored', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<ThreeCanvas data-testid="wrapper" frameloop="always" shadows="basic" dpr={1.5} />);
    const canvas = screen.getByTestId('wrapper').querySelector('canvas');
    runFrames();
    expect(renderers[0].render).toHaveBeenCalledTimes(1);

    const lostEvent = new Event('webglcontextlost', { cancelable: true });
    act(() => { canvas.dispatchEvent(lostEvent); });
    expect(lostEvent.defaultPrevented).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('WebGL context lost'));
    expect(screen.getByTestId('webgl-context-lost-overlay')).toHaveAttribute('role', 'status');
    expect(screen.getByRole('button', { name: 'Reload 3D view' })).toBeInTheDocument();

    // Rendering stays paused while context is lost.
    runFrames();
    expect(renderers[0].render).toHaveBeenCalledTimes(1);

    renderers[0].setSize.mockClear();
    renderers[0].setPixelRatio.mockClear();
    renderers[0].shadowMap.needsUpdate = false;

    act(() => { canvas.dispatchEvent(new Event('webglcontextrestored')); });
    expect(screen.queryByTestId('webgl-context-lost-overlay')).not.toBeInTheDocument();
    expect(renderers[0].setPixelRatio).toHaveBeenLastCalledWith(1.5);
    expect(renderers[0].setSize).toHaveBeenLastCalledWith(400, 200, true);
    expect(renderers[0].shadowMap).toMatchObject({ enabled: true, needsUpdate: true });

    runFrames();
    expect(renderers[0].render).toHaveBeenCalledTimes(2);
  });

  it('disposes the stale scene root and mounts a fresh canvas when Reload 3D view is clicked', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<ThreeCanvas data-testid="wrapper" frameloop="always" />);
    const firstCanvas = screen.getByTestId('wrapper').querySelector('canvas');
    expect(renderers).toHaveLength(1);

    act(() => { firstCanvas.dispatchEvent(new Event('webglcontextlost', { cancelable: true })); });
    expect(screen.getByTestId('webgl-context-lost-overlay')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Reload 3D view' }));
    await act(async () => {});

    expect(renderers).toHaveLength(2);
    expect(renderers[0].dispose).toHaveBeenCalledOnce();
    expect(renderers[0].forceContextLoss).toHaveBeenCalledOnce();
    expect(screen.queryByTestId('webgl-context-lost-overlay')).not.toBeInTheDocument();
    runFrames();
    expect(renderers[1].render).toHaveBeenCalledTimes(1);
  });

  it('renders a visible fallback without creating a renderer when WebGL is unavailable', () => {
    __resetWebGLAvailableCache();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    try {
      render(<ThreeCanvas data-testid="wrapper" />);
      expect(screen.getByTestId('webgl-unavailable-fallback')).toHaveAttribute('role', 'status');
      expect(screen.getByText(/3D view unavailable/i)).toBeInTheDocument();
      expect(renderers).toHaveLength(0);
    } finally {
      __resetWebGLAvailableCache();
    }
  });

  it('removes context listeners on unmount and keeps intentional teardown quiet', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const view = render(<ThreeCanvas data-testid="wrapper" />);
    const canvas = screen.getByTestId('wrapper').querySelector('canvas');
    view.unmount();
    await act(async () => {});

    const lostEvent = new Event('webglcontextlost', { cancelable: true });
    act(() => { canvas.dispatchEvent(lostEvent); });
    expect(lostEvent.defaultPrevented).toBe(false);
    expect(warnSpy).not.toHaveBeenCalled();
  });
});
