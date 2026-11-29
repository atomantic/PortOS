// A `ThreeCanvas` stand-in for view tests: the owned scene root and pointer dispatch with a CPU-only renderer, a fixed size and frames the test drives.
import { act } from '@testing-library/react';
import { useLayoutEffect, useRef, useState } from 'react';
import { SceneRoot } from '../lib/three/sceneContext.jsx';
import { stubSceneRoot } from './sceneHostFixture.jsx';
import { canvasHandle } from './sceneParity/harness.js';

/**
 * Returns `{ TestCanvas, canvases }`. Mock `lib/three/canvas.jsx` with
 * `{ ThreeCanvas: TestCanvas }`; each mounted canvas pushes a handle onto
 * `canvases` (see `canvasHandle`) for reading its scene and driving frames
 * and pointer events.
 */
export function createTestCanvas({ width = 400, height = 200 } = {}) {
  const canvases = [];
  function TestCanvas({ children, camera, gl, dpr, shadows, frameloop, onPointerMissed, style, ...props }) {
    const wrapperRef = useRef(null);
    const canvasRef = useRef(null);
    const handleRef = useRef(null);
    const [root, setRoot] = useState(null);
    const recorded = { camera, gl, dpr, shadows, frameloop, style, domProps: Object.keys(props).sort() };
    useLayoutEffect(() => {
      const canvas = canvasRef.current;
      const created = stubSceneRoot({ canvas, surface: wrapperRef.current, width, height, camera });
      const handle = canvasHandle({ props: recorded, canvas, getState: created.getState, frame: (time) => act(() => created.advance(time)), act });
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
    return (
      <div ref={wrapperRef} style={{ position: 'relative', width: '100%', height: '100%', overflow: 'hidden', pointerEvents: 'auto', ...style }} {...props}>
        <div style={{ width: '100%', height: '100%' }}><canvas ref={canvasRef} style={{ display: 'block' }} /></div>
        {root && <SceneRoot root={root}>{children}</SceneRoot>}
      </div>
    );
  }
  return { TestCanvas, canvases };
}
