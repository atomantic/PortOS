// Finds a humanoid skin and applies rest-relative bone rotations, including mirroring and two-bone IK.
import { Quaternion, Vector3 } from 'three';
import { SKELETON_BONE_MAPPINGS } from '../../../../server/lib/rigging/skeletonMapping.js';

const CHAINS = {
  leftHand: ['leftUpperArm', 'leftLowerArm'],
  rightHand: ['rightUpperArm', 'rightLowerArm'],
  leftFoot: ['leftUpperLeg', 'leftLowerLeg'],
  rightFoot: ['rightUpperLeg', 'rightLowerLeg'],
};

export const HUMANOID_POSE_JOINTS = Object.keys(SKELETON_BONE_MAPPINGS.mixamo);

const normalizeBoneName = (name) => String(name || '').replace(/[^a-z0-9]/gi, '').toLowerCase().replace(/^mixamorig\d*/, '');
const jointByName = new Map(Object.values(SKELETON_BONE_MAPPINGS)
  .flatMap((mapping) => Object.entries(mapping).map(([joint, bone]) => [normalizeBoneName(bone), joint])));

function skeletonJoints(skeleton) {
  const joints = new Map();
  for (const bone of skeleton.bones) {
    const joint = jointByName.get(normalizeBoneName(bone.userData?.name || bone.name));
    if (joint && !joints.has(joint)) joints.set(joint, bone);
  }
  return joints;
}

export function findGlbHumanoidRig(scene) {
  const skeletons = new Set();
  scene.traverse((node) => {
    if (node.isSkinnedMesh && node.skeleton) skeletons.add(node.skeleton);
  });
  for (const skeleton of skeletons) {
    const bones = skeletonJoints(skeleton);
    if (bones.size !== HUMANOID_POSE_JOINTS.length) continue;
    const inverseRoot = scene.getWorldQuaternion(new Quaternion()).invert();
    const joints = new Map(HUMANOID_POSE_JOINTS.map((joint) => {
      const bone = bones.get(joint);
      const basis = bone.getWorldQuaternion(new Quaternion()).premultiply(inverseRoot);
      return [joint, { bone, rest: bone.quaternion.clone(), basis }];
    }));
    return { scene, joints };
  }
  return null;
}

export function applyGlbHumanoidPose(rig, rotations) {
  for (const [joint, { bone, rest }] of rig.joints) {
    bone.quaternion.copy(rest);
    const delta = rotations[joint];
    if (delta) bone.quaternion.multiply(new Quaternion().fromArray(delta));
  }
  rig.scene.updateWorldMatrix(true, true);
}

export function mergeGlbPoseRotations(rotations, changes, mirrorRig) {
  const result = { ...rotations, ...changes };
  if (!mirrorRig) return result;
  for (const [joint, rotation] of Object.entries(changes)) {
    const partner = joint.startsWith('left') ? joint.replace(/^left/, 'right') : joint.replace(/^right/, 'left');
    if (partner === joint) continue;
    const { basis } = mirrorRig.joints.get(joint);
    const otherBasis = mirrorRig.joints.get(partner).basis;
    const reflected = basis.clone().multiply(new Quaternion().fromArray(rotation)).multiply(basis.clone().invert());
    // Reflect across the model's sagittal plane. Quaternion rotation axes are
    // axial vectors, so the Y and Z components flip under an X reflection.
    reflected.y *= -1;
    reflected.z *= -1;
    result[partner] = reflected.premultiply(otherBasis.clone().invert()).multiply(otherBasis).normalize().toArray();
  }
  return result;
}

function descendsFrom(bone, parent) {
  for (let node = bone.parent; node; node = node.parent) {
    if (node === parent) return true;
  }
  return false;
}

function limbChain(rig, tip) {
  const names = CHAINS[tip];
  if (!names) return null;
  const [upper, lower] = names.map((joint) => rig.joints.get(joint).bone);
  const end = rig.joints.get(tip).bone;
  // Some CC3 rigs have twist joints between the named joints.
  return descendsFrom(lower, upper) && descendsFrom(end, lower) ? { names, upper, lower, end } : null;
}

export const canDragGlbJoint = (rig, joint) => Boolean(limbChain(rig, joint));

const positionIn = (bone, space) => space.worldToLocal(bone.getWorldPosition(new Vector3()));

function pointChildToward(bone, child, target) {
  const current = positionIn(child, bone.parent).sub(bone.position).normalize();
  const desired = bone.parent.worldToLocal(target).sub(bone.position).normalize();
  bone.quaternion.premultiply(new Quaternion().setFromUnitVectors(current, desired)).normalize();
  bone.updateWorldMatrix(true, true);
}

const projectOff = (vector, axis) => vector.addScaledVector(axis, -vector.dot(axis));

/** Move a limb's tip toward a world-space target while preserving the loaded rig's segment lengths. */
export function solveGlbLimb(rig, tip, target, initialRotations) {
  const chain = limbChain(rig, tip);
  if (!chain) return null;
  applyGlbHumanoidPose(rig, initialRotations);
  const { names, upper, lower, end } = chain;
  const space = upper.parent;
  const joint = positionIn(lower, space).sub(upper.position);
  const endpoint = positionIn(end, space).sub(upper.position);
  const upperLength = joint.length();
  const lowerLength = endpoint.distanceTo(joint);
  if (!upperLength || !lowerLength) return null;
  const toward = space.worldToLocal(target.clone()).sub(upper.position);
  const distance = toward.length();
  const slack = Math.min(upperLength, lowerLength) * 1e-5;
  const reach = Math.max(Math.abs(upperLength - lowerLength) + slack, Math.min(upperLength + lowerLength - slack, distance));
  const restingAxis = endpoint.length() > slack ? endpoint : joint;
  const axis = (distance > slack ? toward : restingAxis).clone().normalize();

  const bend = projectOff(joint.clone(), restingAxis.clone().normalize());
  if (bend.lengthSq() < slack ** 2) {
    // A straight limb has no bend plane yet. Knees point forward and elbows back.
    const modelToSpace = space.getWorldQuaternion(new Quaternion()).invert().multiply(rig.scene.getWorldQuaternion(new Quaternion()));
    bend.set(0, 0, tip.endsWith('Foot') ? 1 : -1).applyQuaternion(modelToSpace);
  }
  projectOff(bend, axis);
  if (bend.lengthSq() < 1e-12) {
    bend.set(...(Math.abs(axis.x) < 0.9 ? [1, 0, 0] : [0, 1, 0]));
    projectOff(bend, axis);
  }
  const along = (upperLength ** 2 - lowerLength ** 2 + reach ** 2) / (2 * reach);
  const height = Math.sqrt(Math.max(0, upperLength ** 2 - along ** 2));
  const mid = upper.position.clone().addScaledVector(axis, along).addScaledVector(bend.normalize(), height);
  const finish = upper.position.clone().addScaledVector(axis, reach);
  pointChildToward(upper, lower, space.localToWorld(mid));
  pointChildToward(lower, end, space.localToWorld(finish));

  return Object.fromEntries(names.map((jointName) => {
    const { bone, rest } = rig.joints.get(jointName);
    return [jointName, rest.clone().invert().multiply(bone.quaternion).normalize().toArray()];
  }));
}

export const resetGlbJoint = () => [0, 0, 0, 1];
