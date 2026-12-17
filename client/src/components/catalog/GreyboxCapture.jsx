import { createRef } from 'react';
import { createRoot } from 'react-dom/client';
import GreyboxSceneViewer from './GreyboxSceneViewer.jsx';

// This entry has no app shell, API client, media loader or instance state.
let previousRoot;
globalThis.captureGreybox = (scene, shot) => new Promise((resolve, reject) => {
  // Reusing a page never reuses the preceding frame’s scene or camera state.
  previousRoot?.unmount();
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
