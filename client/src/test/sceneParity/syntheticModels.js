// Invented GLTF models for the scene-parity suites: a two-part character for the avatars and a two-part GLB for the viewer, each with clips, cached per URL like the loader.
//
// Kept apart from the scenario scripts, which import the views: a module mock
// of a loader that imports this file must not import the loader back.
import {
  AnimationClip, BoxGeometry, Group, Mesh, MeshStandardMaterial, NumberKeyframeTrack, SphereGeometry, VectorKeyframeTrack,
} from 'three';

// Clip names the GLB avatars map their states onto (Muse's RobotExpressive set and the Kenney mini characters).
const CLIP_NAMES = ['Idle', 'Sitting', 'Wave', 'Running', 'Walking', 'idle', 'sit', 'walk', 'interact-right', 'emote-yes', 'sprint'];

const gltfs = new Map();

/**
 * A small invented GLTF for the GLB avatars, standing in for `useGLTF`: a body
 * and a head whose clips sway the body and lift the head, so mixer playback
 * shows in the record. Each URL returns the same object on every load, like
 * the loader cache.
 */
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

const models = new Map();

/** An invented GLB for the viewer: a body part and a head part (authored names in userData) and one clip. */
export function syntheticGlb(url) {
  if (!models.has(url)) {
    const scene = new Group();
    const body = new Mesh(new BoxGeometry(1, 2, 0.5), new MeshStandardMaterial({ color: '#777777' }));
    body.name = 'Body';
    body.userData.name = 'Body';
    body.position.y = 1;
    const head = new Mesh(new SphereGeometry(0.4, 8, 8), new MeshStandardMaterial({ color: '#bbbbbb' }));
    head.name = 'Head';
    head.userData.name = 'Head';
    head.position.y = 2.4;
    scene.add(body, head);
    const animations = [new AnimationClip('nod', 1, [new NumberKeyframeTrack('Head.rotation[x]', [0, 1], [0, 0.6])])];
    models.set(url, { scene, animations });
  }
  return models.get(url);
}
