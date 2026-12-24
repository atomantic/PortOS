// An invented GLTF model for the GLB avatar tests, cached per URL like the loader.
//
// Kept free of view imports: a module mock of a loader that imports this file must not import the loader back.
import {
  AnimationClip, BoxGeometry, Group, Mesh, MeshStandardMaterial, NumberKeyframeTrack, SphereGeometry, VectorKeyframeTrack,
} from 'three';

// Clip names the GLB avatars map their states onto (Muse's RobotExpressive set and the Kenney mini characters).
const CLIP_NAMES = ['Idle', 'Sitting', 'Wave', 'Running', 'Walking', 'idle', 'sit', 'walk', 'interact-right', 'emote-yes', 'sprint'];

const gltfs = new Map();

/** A body and a head with clips that move them. Each URL returns the same object on every load. */
export function syntheticGltf(url) {
  if (!gltfs.has(url)) {
    const scene = new Group();
    scene.name = 'Avatar';
    const body = new Mesh(new BoxGeometry(0.6, 1.7, 0.4), new MeshStandardMaterial({ color: '#808080' }));
    body.name = 'Body';
    body.position.y = 0.85;
    const head = new Mesh(new SphereGeometry(0.2, 8, 8), new MeshStandardMaterial({ color: '#c0c0c0' }));
    head.name = 'Head';
    head.position.y = 1.9;
    scene.add(body, head);
    const animations = CLIP_NAMES.map((name, index) => new AnimationClip(name, 1 + index * 0.25, [
      new NumberKeyframeTrack('Body.rotation[y]', [0, 0.5, 1], [0, 0.4 + index * 0.05, 0]),
      new VectorKeyframeTrack('Head.position', [0, 1], [0, 1.9, 0, 0, 2 + index * 0.01, 0]),
    ]));
    gltfs.set(url, { scene, animations });
  }
  return gltfs.get(url);
}
