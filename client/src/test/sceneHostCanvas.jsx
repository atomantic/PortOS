// A `ThreeCanvas` stand-in for view tests: the owned scene root and pointer dispatch with a CPU-only renderer, a fixed size and frames the test drives.
import { act } from '@testing-library/react';
import { useLayoutEffect, useRef, useState } from 'react';
import { Vector3 } from 'three';
import { SceneRoot } from '../lib/three/sceneContext.jsx';
import { stubSceneRoot } from './sceneHostFixture.jsx';

// One mounted canvas: its state, frames, and pointer events aimed at projected world positions.
function canvasHandle({ props, canvas, getState, frame }) {
  return {
    props,
    state: getState,
    frame,
    /** Dispatches DOM `type` at canvas pixel (x, y), the way a browser delivers it over the canvas. */
    pointer(type, { x = 0, y = 0, ...init } = {}) {
      const EventType = type === 'click' || type === 'dblclick' || type === 'contextmenu' ? MouseEvent : PointerEvent;
      const event = new EventType(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 1, isPrimary: true, button: 0, ...init });
      Object.defineProperties(event, { offsetX: { value: x }, offsetY: { value: y }, pageX: { value: x }, pageY: { value: y } });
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
  };
}

/**
 * Returns `{ TestCanvas, canvases }`. Mock `lib/three/canvas.jsx` with
 * `{ ThreeCanvas: TestCanvas }`; each mounted canvas pushes a handle onto
 * `canvases` (see `canvasHandle`) for reading its scene and driving frames
 * and pointer events.
 */
export function createTestCanvas({ width = 400, height = 200 } = {}) {
  const canvases = [];
  function TestCanvas({
    children,
    camera,
    gl,
    dpr,
    shadows,
    frameloop,
    onPointerMissed,
    style,
    ariaLabel,
    ariaLabelledBy,
    ariaDescribedBy,
    canvasRole = 'img',
    decorative = false,
    fallbackText,
    'aria-label': rawAriaLabel,
    'aria-labelledby': rawAriaLabelledBy,
    'aria-describedby': rawAriaDescribedBy,
    'aria-hidden': rawAriaHidden,
    ...props
  }) {
    const wrapperRef = useRef(null);
    const canvasRef = useRef(null);
    const handleRef = useRef(null);
    const [root, setRoot] = useState(null);
    const recorded = { camera, gl, dpr, shadows, frameloop, style, domProps: Object.keys(props).sort() };
    useLayoutEffect(() => {
      const canvas = canvasRef.current;
      const created = stubSceneRoot({ canvas, surface: wrapperRef.current, width, height, camera });
      const handle = canvasHandle({ props: recorded, canvas, getState: created.getState, frame: (time) => act(() => created.advance(time)) });
      handleRef.current = handle;
      canvases.push(handle);
      setRoot(created);
      return () => {
        created.dispose();
        canvases.splice(canvases.indexOf(handle), 1);
      };
    }, []);
    useLayoutEffect(() => {
      if (!root) return;
      root.onPointerMissed = onPointerMissed;
      root.setShadows(shadows);
      handleRef.current.props = recorded;
    });
    const isDecorative = Boolean(decorative) || rawAriaHidden === true || rawAriaHidden === 'true';
    const canvasA11yProps = isDecorative
      ? { 'aria-hidden': 'true', tabIndex: -1 }
      : {
          role: canvasRole,
          'aria-label': ariaLabel ?? rawAriaLabel,
          'aria-labelledby': ariaLabelledBy ?? rawAriaLabelledBy,
          'aria-describedby': ariaDescribedBy ?? rawAriaDescribedBy,
        };
    return (
      <div ref={wrapperRef} style={{ position: 'relative', width: '100%', height: '100%', overflow: 'hidden', pointerEvents: 'auto', ...style }} {...props}>
        <div style={{ width: '100%', height: '100%' }}>
          <canvas ref={canvasRef} style={{ display: 'block' }} {...canvasA11yProps}>
            {!isDecorative && fallbackText ? fallbackText : null}
          </canvas>
        </div>
        {root && <SceneRoot root={root}>{children}</SceneRoot>}
      </div>
    );
  }
  return { TestCanvas, canvases };
}
