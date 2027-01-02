import { createRef, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { useThree } from '../../lib/three/sceneContext.jsx';
import PrevizCanvas from '../musicVideo/PrevizCanvas.jsx';
import GreyboxSceneViewer from './GreyboxSceneViewer.jsx';

// This entry has no app shell, API client or instance state, and it loads no media.
let previousRoot;
// The scene that the frames of one film clip share, so that only what moved is built again: `{ set, greybox, fail }`.
let blocking = null;
globalThis.captureGreybox = (scene, shot) => new Promise((resolve, reject) => {
  // Reusing a page never reuses the preceding frame’s scene or camera state.
  previousRoot?.unmount();
  blocking = null;
  const viewer = createRef();
  const root = createRoot(document.getElementById('root'), {
    onUncaughtError: () => reject(new Error('Greybox viewer could not render')),
  });
  previousRoot = root;
  root.render(<GreyboxSceneViewer scene={scene} shotView={shot} activeShot={shot} aspect={shot.aspect} focalLengthMm={shot.focalLengthMm}
    captureLongEdge={shot.captureLongEdge} fixedFrame={shot.captureLongEdge != null}
    ref={viewer}
    onRenderError={(error) => reject(error instanceof Error ? error : new Error('Greybox viewer could not render'))}
    onReady={() => {
      // Let geometry effects and the initial demand frame settle before reading.
      requestAnimationFrame(() => requestAnimationFrame(() => {
        try { resolve(viewer.current.capture()); } catch (error) { reject(error); }
      }));
    }} />);
});

// It mounts last in the scene, so its effect runs when the people, the set and the camera stand where the frame has them.
function Shutter({ onPicture }) {
  const gl = useThree((state) => state.gl);
  const scene = useThree((state) => state.scene);
  const camera = useThree((state) => state.camera);
  useEffect(() => {
    gl.render(scene, camera);
    onPicture(gl.domElement.toDataURL('image/png'));
  }, [gl, scene, camera, onPicture]);
  return null;
}

/** One frame of a film shot's 3D blocking (`filmPrevizFrameAt`) as a PNG of the page's size, with plain figures and no editor aids. */
globalThis.capturePreviz = (frame) => new Promise((resolve, reject) => {
  const fail = (error) => reject(error instanceof Error ? error : new Error('3D blocking could not render'));
  if (!blocking) {
    previousRoot?.unmount();
    blocking = {};
    previousRoot = createRoot(document.getElementById('root'), { onUncaughtError: (error) => blocking?.fail(error) });
  }
  blocking.fail = fail;
  const set = JSON.stringify(frame.greybox);
  if (set !== blocking.set) Object.assign(blocking, { set, greybox: frame.greybox });
  const actors = frame.actors.map((actor) => ({ ...actor, gaze: false }));
  previousRoot.render(<PrevizCanvas frame={{ ...frame, greybox: blocking.greybox, actors }} onError={fail}><Shutter onPicture={resolve} /></PrevizCanvas>);
});
