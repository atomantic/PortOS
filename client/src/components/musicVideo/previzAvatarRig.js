/** Sample a cloned Mixamo or CC3 avatar at the previz playhead and apply the actor's hand and foot targets. */
import { AnimationClip, AnimationMixer, Box3, Euler, Group, Quaternion, Vector3 } from 'three';
import { FIGURE_HEIGHT, PREVIZ_LIMB_SIDES, previzPoseBody, solvePrevizLimb } from '../../../../server/lib/musicVideo/previzFigure.js';
import { SKELETON_BONE_MAPPINGS } from '../../../../server/lib/rigging/skeletonMapping.js';

const normalize = (name) => name.toLowerCase().replace(/[^a-z0-9]/g, '');
const rad = (degrees = 0) => degrees * Math.PI / 180;

// GLTFLoader sanitizes punctuation in names. Resolve only the bones of a real skin and
// keep the pose state per actor even if several actors are cast from the same model.
function humanoidBones(scene) {
  const names = new Map();
  scene.traverse((node) => {
    if (node.isSkinnedMesh) {
      for (const bone of node.skeleton.bones) names.set(normalize(bone.name), bone);
    }
  });
  for (const mapping of Object.values(SKELETON_BONE_MAPPINGS)) {
    const entries = Object.entries(mapping).map(([key, name]) => [key, names.get(normalize(name))]);
    if (entries.every(([, bone]) => bone)) return Object.fromEntries(entries);
  }
  return null;
}

export function createPrevizAvatarRig(scene, animations = []) {
  const bones = humanoidBones(scene);
  if (!bones) return null;
  const bounds = new Box3().setFromObject(scene);
  const height = bounds.max.y - bounds.min.y;
  if (!Number.isFinite(height) || height < 1e-6) return null;

  const space = new Group();
  space.name = 'Previz Cast Avatar';
  const body = new Group();
  const hip = bones.hips.getWorldPosition(new Vector3());
  const left = bones.leftUpperArm.getWorldPosition(new Vector3());
  const right = bones.rightUpperArm.getWorldPosition(new Vector3());
  const across = left.sub(right);
  const scale = height < 0.75 || height > 3 ? FIGURE_HEIGHT / height : 1;
  const yaw = Math.atan2(across.z, across.x);
  body.rotation.y = yaw;
  body.scale.setScalar(scale);
  body.position.copy(hip.setY(bounds.min.y)).applyAxisAngle(new Vector3(0, 1, 0), yaw).multiplyScalar(-scale);
  space.add(body.add(scene));
  // Bind-pose bounds do not include the full reach of posed hands or feet.
  scene.traverse((node) => { if (node.isSkinnedMesh) node.frustumCulled = false; });

  const point = (bone) => space.worldToLocal(bone.getWorldPosition(new Vector3()));
  const feet = Object.fromEntries(PREVIZ_LIMB_SIDES.map((side) => [side, point(bones[`${side}Foot`])]));
  const hipHeight = point(bones.hips).y;
  const rest = Object.values(bones).map((bone) => [bone, bone.position.clone(), bone.quaternion.clone()]);
  const gaze = new Group();
  space.add(gaze);

  const mixer = new AnimationMixer(scene);
  const boneNames = new Set(Object.values(bones).map((bone) => `${bone.name}.quaternion`));
  // Blocking owns the mark and heading. Ignore clip translations and scales so an imported
  // locomotion clip cannot drift away from the mark or step across the set twice.
  const clips = Object.fromEntries(['idle', 'walk', 'run'].flatMap((kind) => {
    const clip = animations.find((candidate) => new RegExp(`\\b${kind}\\b`, 'i').test(candidate.name.replace(/_/g, ' ')));
    const tracks = clip?.tracks.filter((track) => boneNames.has(track.name));
    return clip?.duration > 0 && tracks?.length ? [[kind, new AnimationClip(kind, clip.duration, tracks)]] : [];
  }));
  let active = null;
  const scratch = new Vector3();
  const up = new Vector3(0, 1, 0);

  function rotate(bone, rotation) {
    const inverse = bone.parent.getWorldQuaternion(new Quaternion()).invert().multiply(space.getWorldQuaternion(new Quaternion()));
    bone.quaternion.premultiply(inverse.clone().multiply(rotation).multiply(inverse.invert()));
  }

  function aim(bone, child, target) {
    const parent = bone.parent;
    const before = parent.worldToLocal(child.getWorldPosition(new Vector3())).sub(bone.position).normalize();
    const after = parent.worldToLocal(space.localToWorld(target)).sub(bone.position).normalize();
    bone.quaternion.premultiply(new Quaternion().setFromUnitVectors(before, after));
  }

  function placeLimb(upper, lower, end, target, pole) {
    const a = point(upper);
    const b = point(lower);
    const c = point(end);
    const upperLength = a.distanceTo(b);
    const lowerLength = b.distanceTo(c);
    if (Math.min(upperLength, lowerLength) < 1e-5) return;
    const solved = solvePrevizLimb(a.toArray(), target.toArray(), pole, upperLength, lowerLength);
    aim(upper, lower, new Vector3(...solved.joint));
    aim(lower, end, new Vector3(...solved.end));
  }

  function sample(actor, time) {
    const { pose, head, hands } = actor;
    const moving = pose === 'walk' || pose === 'run';
    const running = pose === 'run';
    const seated = pose === 'sit' || pose === 'ride';
    const crouched = pose === 'crouch';
    const { body: poseHeight, lift, lean = 0, tilt = 0 } = previzPoseBody(pose);
    space.position.set(0, tilt ? lift : 0, pose === 'ride' ? -0.1 : 0);
    space.rotation.set(0, 0, tilt);

    const clip = clips[pose] || (pose === 'run' ? clips.walk : pose === 'stand' ? clips.idle : null) || null;
    if (clip !== active) {
      mixer.stopAllAction();
      active = clip;
    }
    for (const [bone, position, rotation] of rest) {
      bone.position.copy(position);
      bone.quaternion.copy(rotation);
    }
    if (clip) {
      const action = mixer.clipAction(clip).play();
      action.time = (time * (running && clip === clips.walk ? 1.5 : 1)) % clip.duration;
      mixer.update(0);
    }

    const phase = time * Math.PI * (running ? 3.4 : 2);
    if (!clip && !tilt) {
      // Lower the hips to leave room for knee bend while the foot follows its floor target.
      const hips = point(bones.hips);
      hips.y += seated ? lift - hipHeight
        : crouched ? (poseHeight - FIGURE_HEIGHT) * 0.6
          : moving ? -0.08 + Math.abs(Math.cos(phase)) * 0.035 : 0;
      bones.hips.position.copy(bones.hips.parent.worldToLocal(space.localToWorld(hips)));
      rotate(bones.spine, new Quaternion().setFromEuler(new Euler(lean, 0, Math.sin(time * 2) * 0.015)));
    }

    for (const side of PREVIZ_LIMB_SIDES) {
      const sign = side === 'left' ? 1 : -1;
      const swing = sign * Math.sin(phase);
      const upperLeg = bones[`${side}UpperLeg`];
      const lowerLeg = bones[`${side}LowerLeg`];
      const foot = bones[`${side}Foot`];
      if (!tilt) {
        const ankle = point(foot);
        const target = clip ? ankle.clone() : feet[side].clone();
        if (clip) target.y = Math.max(ankle.y, feet[side].y);
        else if (moving) {
          target.z += swing * (running ? 0.38 : 0.24);
          target.y += Math.max(0, sign * Math.cos(phase)) * (running ? 0.2 : 0.11);
        } else if (seated || crouched) {
          target.z += seated ? 0.32 : 0.1;
          target.x *= seated ? 1.2 : 1.45;
          if (pose === 'ride') target.y += 0.22;
        }
        if (!clip || target.y > ankle.y) {
          const restDirection = foot.getWorldQuaternion(new Quaternion());
          placeLimb(upperLeg, lowerLeg, foot, target, [0.08 * sign, 0, 1]);
          foot.quaternion.copy(foot.parent.getWorldQuaternion(new Quaternion()).invert().multiply(restDirection));
        }
      }

      const upperArm = bones[`${side}UpperArm`];
      const lowerArm = bones[`${side}LowerArm`];
      const hand = bones[`${side}Hand`];
      const handKey = hands?.[side];
      if (!clip || handKey) {
        const shoulder = point(upperArm);
        const elbow = point(lowerArm);
        const wrist = point(hand);
        const span = shoulder.distanceTo(elbow) + elbow.distanceTo(wrist);
        const restTarget = clip ? wrist : shoulder.add(scratch.set(sign * span * 0.2, -span * 0.92, -swing * span * (moving ? 0.5 : 0.015)));
        if (handKey?.target && space.parent) {
          const target = space.worldToLocal(space.parent.localToWorld(new Vector3(...handKey.target)));
          restTarget.lerp(target, handKey.weight ?? 1);
        }
        placeLimb(upperArm, lowerArm, hand, restTarget, [sign * 0.6, -0.5, -0.45]);
      }
    }

    const headRotation = new Quaternion().setFromAxisAngle(up, rad(head?.yaw))
      .multiply(new Quaternion().setFromEuler(new Euler(-rad(head?.pitch), 0, rad(head?.roll))));
    rotate(bones.head, headRotation);
    gaze.position.copy(point(bones.head)).add(scratch.set(0, 0.07, 0));
    gaze.quaternion.copy(headRotation);
    space.updateWorldMatrix(true, true);
  }

  function dispose() {
    mixer.stopAllAction();
    mixer.uncacheRoot(scene);
    active = null;
  }

  return { space, gaze, sample, dispose };
}
