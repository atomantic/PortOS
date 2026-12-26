import { useEffect, useLayoutEffect, useState } from 'react';
import { GltfPrimitive } from '../../lib/three/gltf.js';
import { SceneParent, useThree } from '../../lib/three/sceneContext.jsx';
import { disposePrevizAvatar, loadPrevizAvatar } from './previzAvatarAsset.js';
import { createPrevizAvatarRig } from './previzAvatarRig.js';

export default function PrevizAvatar({ mediaKey, actor, timeSec, fallback, gaze }) {
  const [model, setModel] = useState(null);
  const rig = model?.mediaKey === mediaKey ? model.rig : null;
  const invalidate = useThree((state) => state.invalidate);

  useEffect(() => {
    const abort = new AbortController();
    let scene;
    let loadedRig;
    loadPrevizAvatar(mediaKey, abort.signal).then((loaded) => {
      if (abort.signal.aborted) {
        disposePrevizAvatar(loaded.scene);
        return;
      }
      scene = loaded.scene;
      loadedRig = createPrevizAvatarRig(scene, loaded.animations);
      if (loadedRig) setModel({ mediaKey, rig: loadedRig });
    }).catch(() => {
      // An unavailable or malformed Cast model leaves the blocking figure usable.
      if (!abort.signal.aborted) setModel(null);
    });
    return () => {
      abort.abort();
      loadedRig?.dispose();
      if (scene) disposePrevizAvatar(scene);
    };
  }, [mediaKey]);

  useLayoutEffect(() => {
    if (!rig) return;
    rig.sample(actor, timeSec);
    invalidate();
  }, [actor, timeSec, rig, invalidate]);

  if (!rig) return fallback;
  return (
    <>
      <GltfPrimitive object={rig.space} />
      {gaze && <SceneParent object={rig.gaze}>{gaze}</SceneParent>}
    </>
  );
}
