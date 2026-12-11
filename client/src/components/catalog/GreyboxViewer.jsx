import { useEffect, useMemo } from 'react';
import * as THREE from 'three';
import { GltfPrimitive, useClonedGltf, useGLTF } from '../../lib/three/gltf.js';
import GreyboxSceneViewer from './GreyboxSceneViewer.jsx';
import { useThree } from '../../lib/three/sceneContext.jsx';

// Preserve Blender's meter scale and origin: fitting/centering would move saved
// cameras and anchors. Only the cloned scene's material references are replaced.
export function GreyboxModel({ src, sceneMaterials, onReady, onCameras }) {
  const { scene } = useClonedGltf(src);
  const material = useMemo(() => new THREE.MeshStandardMaterial({ color: '#8a8f98', roughness: 1, metalness: 0, side: THREE.DoubleSide }), []);
  const invalidate = useThree((state) => state.invalidate);
  useEffect(() => {
    const originals = [];
    if (!sceneMaterials) {
      scene.traverse((object) => {
        if (!object.isMesh) return;
        originals.push([object, object.material]);
        object.material = material;
      });
    }
    onReady(src);
    invalidate();
    return () => {
      for (const [object, original] of originals) object.material = original;
      onReady(null);
    };
  }, [scene, material, src, sceneMaterials, onReady, invalidate]);
  useEffect(() => {
    if (!onCameras) return;
    const cameras = [];
    scene.updateMatrixWorld(true);
    scene.traverse((object) => {
      if (!object.isPerspectiveCamera || cameras.length >= 100) return;
      const position = object.getWorldPosition(new THREE.Vector3());
      const target = position.clone().addScaledVector(object.getWorldDirection(new THREE.Vector3()), 4);
      // PortOS' saved view uses a 24 mm vertical film gate, not the source camera sensor.
      const focalLengthMm = 12 / Math.tan(THREE.MathUtils.degToRad(object.fov) / 2);
      if (focalLengthMm < 14 || focalLengthMm > 135 || !Number.isFinite(focalLengthMm)) return;
      const name = typeof object.userData.name === 'string' ? object.userData.name : object.name;
      cameras.push({ id: object.uuid, label: name || `Camera ${cameras.length + 1}`,
        position: position.toArray(), target: target.toArray(), focalLengthMm: Math.round(focalLengthMm) });
    });
    onCameras({ src, cameras });
    return () => onCameras(null);
  }, [scene, src, onCameras]);
  useEffect(() => () => material.dispose(), [material]);
  return <GltfPrimitive object={scene} />;
}

// The interactive viewer can load and retry a model. The standalone capture
// bundle imports the same scene directly and only renders primitive layouts.
export default function GreyboxViewer(props) {
  return <GreyboxSceneViewer {...props} Model={GreyboxModel} clearModel={useGLTF.clear} />;
}
