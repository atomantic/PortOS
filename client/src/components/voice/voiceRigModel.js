/** Bind all moving parts of a call portrait and frame them in the same square as the handset. */
import { Box3, Euler, Quaternion, Vector3 } from 'three';
import { isRigCamera, RIG_MOUTH_TARGETS } from '../../../../server/lib/voice/riggedAvatar.js';
import { bindPortraitFit } from './portraitFit.js';
import { detectMetaHumanPortrait } from './metaHumanPortrait.js';

// MetaHuman imports can expose one ARKit shape (e.g. mouthFunnel) under
// four OpenXR names. GLTFLoader reuses the POSITION accessor by identity.
// Split its weight across those aliases so they cannot move the lips 4x.
function sharedMorphScales(mesh, names) {
  const positions = mesh.geometry.morphAttributes.position;
  const groups = new Map();
  for (const name of names) {
    const delta = positions?.[mesh.morphTargetDictionary[name]];
    if (!delta) continue;
    if (!groups.has(delta)) groups.set(delta, []);
    groups.get(delta).push(name);
  }
  const scales = {};
  for (const aliases of groups.values()) {
    if (aliases.length > 1) for (const name of aliases) scales[name] = 1 / aliases.length;
  }
  return scales;
}

export function bindVoiceRig(scene, portraitCamera) {
  const parts = [];
  let complete = false;
  const heads = [];
  scene.traverse(node => {
    if (node.isBone && /^(?:(?:mixamorig\d*|CC_Base|DHIhead|DHIbody)[:_]?)?head(?:_\d+)?$/i.test(node.name)) heads.push(node);
    if (!node.isMesh) return;
    node.frustumCulled = false;
    const { morphTargetDictionary: dictionary, morphTargetInfluences: weights } = node;
    if (!dictionary || !weights) return;
    const names = RIG_MOUTH_TARGETS.filter(name => Object.hasOwn(dictionary, name));
    if (!names.length) return;
    if (names.length === RIG_MOUTH_TARGETS.length) complete = true;
    parts.push({ dictionary, weights, scales: sharedMorphScales(node, names) });
  });
  if (!complete) throw new Error('Rig face is missing required mouth and eyelid controls.');
  // SkeletonUtils.clone rebinds a skinned mesh before it has a parent.
  // Refresh bindMatrixInverse before Box3 caches the first skinned bounds.
  scene.updateMatrixWorld(true);
  const bounds = new Box3().setFromObject(scene);
  const size = bounds.getSize(new Vector3());
  const framing = isRigCamera(portraitCamera) ? portraitCamera : {
    height: Math.max(size.y, size.x) * 1.05, target: bounds.getCenter(new Vector3()).toArray(),
  };
  if (!isRigCamera(framing) || !Number.isFinite(size.z)) throw new Error('Rig geometry has invalid bounds.');
  const portrait = detectMetaHumanPortrait(scene);
  // Blender exports body and face on separate skeletons, both with a head
  // joint. GLTFLoader renames the second to head_1. Keep the two in register
  // even if their local axes differ. Do not animate numbered child bones.
  const head = heads.find(bone => !/_\d+$/.test(bone.name)) ?? heads[0];
  const joints = (portrait ? heads : head ? [head] : []).filter(bone => {
    for (let p = bone.parent; p; p = p.parent) if (heads.includes(p)) return false;
    return true;
  }).map(bone => ({
    bone, parentInverse: bone.parent.getWorldQuaternion(new Quaternion()).invert(),
    rest: bone.getWorldQuaternion(new Quaternion()),
  }));
  const angles = new Euler();
  const rotation = new Quaternion();
  function turnHead(pitch, yaw, roll, ease) {
    angles.set(pitch, yaw, roll);
    for (const { bone, parentInverse, rest } of joints) {
      rotation.setFromEuler(angles).premultiply(parentInverse).multiply(rest);
      bone.quaternion.slerp(rotation, ease);
    }
  }
  const fit = bindPortraitFit(scene, portrait);
  return { scene, parts, head, turnHead, portrait, fit, fitKeys: fit.keys, framing, depth: size.z };
}

export function frameVoiceRig(camera, model, override, angle = 0, aspect = 1) {
  const { height, target: [x, y, z] } = isRigCamera(override) ? override : model.framing;
  const half = height / 2;
  const distance = Math.max(model.depth * 2, height * 2, .01);
  // A wide editor can reveal the shoulders beyond the exact square that
  // goes on air. Expanding the long axis keeps the call crop undistorted.
  camera.right = half * Math.max(1, aspect);
  camera.top = half * Math.max(1, 1 / aspect);
  camera.left = -camera.right;
  camera.bottom = -camera.top;
  camera.near = distance * .001;
  camera.far = distance * 10;
  const radians = angle * Math.PI / 180;
  camera.position.set(x + Math.sin(radians) * distance, y, z + Math.cos(radians) * distance);
  camera.lookAt(x, y, z);
  camera.updateProjectionMatrix();
}
