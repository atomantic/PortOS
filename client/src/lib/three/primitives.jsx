// Scene helpers built from plain Three.js objects: a group that keeps its children facing the active camera.
import { useImperativeHandle, useState } from 'react';
import { Group, Quaternion } from 'three';
import { SceneParent, useFrame } from './sceneContext.jsx';
import { useObjectProps, useSceneObject } from './sceneObject.js';

/** Keeps `children` facing the camera from `position`; `ref` receives the positioned outer group. */
export function Billboard({ ref, position, children }) {
  const outer = useSceneObject(() => new Group().add(new Group()), []);
  const face = outer.children[0];
  const [worldRotation] = useState(() => new Quaternion());
  useImperativeHandle(ref, () => outer, [outer]);
  useObjectProps(outer, { position });
  useFrame(({ camera }) => {
    // Undo the parent's world rotation before applying the camera's.
    outer.getWorldQuaternion(face.quaternion).invert();
    face.quaternion.multiply(camera.getWorldQuaternion(worldRotation));
  });
  return <SceneParent object={face}>{children}</SceneParent>;
}
