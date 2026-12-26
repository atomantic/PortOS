/** Bind all moving parts of a call portrait and frame them in the same square as the handset. */
import { Box3, Vector3 } from 'three';
import { isRigCamera, RIG_MOUTH_TARGETS } from '../../../../server/lib/voice/riggedAvatar.js';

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
  let head;
  scene.traverse(node => {
    if (node.isBone && /^(?:(?:mixamorig\d*|CC_Base|DHIhead|DHIbody)[:_]?)?head$/i.test(node.name)) head ??= node;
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
  const bounds = new Box3().setFromObject(scene);
  const size = bounds.getSize(new Vector3());
  const framing = isRigCamera(portraitCamera) ? portraitCamera : {
    height: Math.max(size.y, size.x) * 1.05, target: bounds.getCenter(new Vector3()).toArray(),
  };
  if (!isRigCamera(framing) || !Number.isFinite(size.z)) throw new Error('Rig geometry has invalid bounds.');
  return { scene, parts, head, rest: head?.rotation.clone(), framing, depth: size.z };
}

export function frameVoiceRig(camera, model, override) {
  const { height, target: [x, y, z] } = isRigCamera(override) ? override : model.framing;
  const half = height / 2;
  const distance = Math.max(model.depth * 2, height * 2, .01);
  camera.left = camera.bottom = -half;
  camera.right = camera.top = half;
  camera.near = distance * .001;
  camera.far = distance * 10;
  camera.position.set(x, y, z + distance);
  camera.updateProjectionMatrix();
}
