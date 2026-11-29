// Loads cached GLTFs with bundled meshopt and Draco decoders, attaches their shared scenes, and clones skinned scenes with their animation clips bound.
//
// The loader cache owns every geometry, material and texture a GLTF carries,
// and `SkeletonUtils.clone` / `Object3D.clone` share them with it, so cached
// scenes and their clones are attached with `GltfPrimitive` (never disposed):
// disposing them would leave the next mount of the same URL rendering blank.
import { useEffect, useMemo } from 'react';
import { AnimationMixer } from 'three';
import { DRACO_GLTF_CONFIG, DRACOLoader } from 'three/examples/jsm/loaders/DRACOLoader.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import * as SkeletonUtils from 'three/examples/jsm/utils/SkeletonUtils.js';
import { clearAsset, preloadAsset, useLoadedAsset } from './assetLoader.js';
import { useFrame } from './sceneContext.jsx';
import { useSceneAttachment } from './sceneObject.js';

// One loader serves every URL, preloads included. The worker pool and its
// same-origin decoder assets are only requested by compressed models.
function configureLoader(loader) {
  if (!loader.dracoLoader) loader.setDRACOLoader(new DRACOLoader(loader.manager).setDecoderPath(DRACO_GLTF_CONFIG));
  loader.setMeshoptDecoder(MeshoptDecoder);
}

/** The cached GLTF for `url` (`{ scene, animations, ... }`), suspending until it loads. */
export function useGLTF(url) {
  return useLoadedAsset(GLTFLoader, url, configureLoader);
}
useGLTF.preload = (url) => preloadAsset(GLTFLoader, url, configureLoader);
useGLTF.clear = (url) => clearAsset(GLTFLoader, url);

/** `{ mixer, names, actions }` for `clips` on `root`; the mixer advances with the scene's frames. */
export function useAnimations(clips, root) {
  const mixer = useMemo(() => new AnimationMixer(root), [root]);
  const animation = useMemo(() => {
    const actions = Object.create(null);
    for (const clip of clips) {
      // Defer binding until requested. Strict Mode may replay uncacheRoot on
      // mount; retaining a detached action would leave the next play inert.
      Object.defineProperty(actions, clip.name, { configurable: true, enumerable: true, get: () => mixer.clipAction(clip, root) });
    }
    return { mixer, names: clips.map((clip) => clip.name), actions };
  }, [clips, mixer, root]);
  useFrame((_, delta) => mixer.update(delta));
  useEffect(() => () => {
    mixer.stopAllAction();
    mixer.uncacheRoot(root);
  }, [animation, mixer, root]);
  return animation;
}

/** Attaches a cached GLTF scene, or a clone sharing its resources, without disposing them on unmount. */
export function GltfPrimitive({ object }) {
  useSceneAttachment(object);
  return null;
}

const preserveAnimations = (animations) => animations;

/**
 * A skeleton-safe clone of the cached GLTF at `url` with its animations
 * (optionally transformed into a derived clip set) bound to the clone. Render
 * the clone through `GltfPrimitive`.
 */
export function useClonedGltf(url, transformAnimations = preserveAnimations) {
  const gltf = useGLTF(url);
  const scene = useMemo(() => SkeletonUtils.clone(gltf.scene), [gltf.scene]);
  const animations = useMemo(() => transformAnimations(gltf.animations), [gltf.animations, transformAnimations]);
  const { actions, mixer, names } = useAnimations(animations, scene);
  return { scene, animations, actions, mixer, names };
}
