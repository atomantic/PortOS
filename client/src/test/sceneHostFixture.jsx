// Mounts scene components in an owned Three.js scene root with a CPU-only frame sink, for lifecycle, frame, world-transform and pointer tests.
import { act, render as renderDom } from '@testing-library/react';
import { PerspectiveCamera } from 'three';
import { SceneRoot } from '../lib/three/sceneContext.jsx';
import { createSceneRoot } from '../lib/three/sceneRoot.js';

/** A CPU-only stand-in for `WebGLRenderer.render`: it updates world matrices the way a real draw does, so raycasts see current transforms. */
export function stubRender(scene, camera) {
  if (scene.matrixWorldAutoUpdate) scene.updateMatrixWorld();
  if (!camera.parent && camera.matrixWorldAutoUpdate) camera.updateMatrixWorld();
}

/** A scene root on `canvas` with the stub renderer, a fixed size and caller-driven frames, taking pointer events from `surface`. */
export function stubSceneRoot({ canvas, surface, width = 400, height = 200, camera }) {
  const root = createSceneRoot({ camera });
  root.createRenderer(canvas, () => ({ domElement: canvas, shadowMap: {}, render: stubRender, setSize() {}, setPixelRatio() {} }));
  root.setFrameloop('never');
  root.setSize({ width, height });
  root.getState().set({ surface });
  root.events.connect(surface);
  return root;
}

/**
 * Renders `children` into a 400x200 scene (by default) viewed by a 50° camera
 * at z=10. Frames run only when the test calls `frame(seconds)`. `pointer`
 * dispatches a DOM pointer event at canvas-local `x`, `y` on the canvas, the
 * way a browser delivers one, for the scene's listeners on its host.
 */
export async function sceneFixture(children, { width = 400, height = 200, camera } = {}) {
  const host = document.createElement('div');
  const canvas = document.createElement('canvas');
  host.appendChild(canvas);
  document.body.appendChild(host);
  const sceneCamera = camera || new PerspectiveCamera(50, width / height, 0.1, 200);
  if (!camera) {
    sceneCamera.position.set(0, 0, 10);
    sceneCamera.updateMatrixWorld();
  }
  const root = stubSceneRoot({ canvas, surface: host, width, height, camera: sceneCamera });

  let view = null;
  const render = async (node) => {
    const tree = <SceneRoot root={root}>{node}</SceneRoot>;
    await act(async () => {
      if (view) view.rerender(tree);
      else view = renderDom(tree);
    });
  };
  await render(children);

  const pointer = (type, { x = 0, y = 0, target = canvas, ...init } = {}) => {
    const EventType = type.startsWith('pointer') || type === 'lostpointercapture' ? PointerEvent : MouseEvent;
    const event = new EventType(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, pointerId: 1, isPrimary: true, button: 0, ...init });
    Object.defineProperties(event, { offsetX: { value: x }, offsetY: { value: y } });
    act(() => { target.dispatchEvent(event); });
    return event;
  };

  return {
    host,
    canvas,
    camera: sceneCamera,
    root,
    state: () => root.getState(),
    render,
    frame: (time) => root.advance(time),
    pointer,
    unmount: async () => {
      await act(async () => { view?.unmount(); });
      root.dispose();
      host.remove();
    },
  };
}
