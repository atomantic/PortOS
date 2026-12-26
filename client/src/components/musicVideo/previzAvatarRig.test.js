import { AnimationClip, Quaternion, QuaternionKeyframeTrack, Vector3, VectorKeyframeTrack } from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { expect, it } from 'vitest';
import { buildProceduralHumanoidGlb } from '../../../../server/lib/humanoidAvatars/proceduralHumanoidGlb.js';
import { createPrevizAvatarRig } from './previzAvatarRig.js';

it('seeks the embedded walk clip while leaving the hips translation to the blocking track', async () => {
  const { glb } = buildProceduralHumanoidGlb({ style: 'stylized' });
  const { scene } = await new GLTFLoader().parseAsync(glb.buffer, '');
  const hips = scene.getObjectByName('mixamorigHips');
  const arm = scene.getObjectByName('mixamorigLeftArm');
  const rotation = new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), 0.5);
  const clip = new AnimationClip('walk_cycle', 1, [
    new QuaternionKeyframeTrack(`${arm.name}.quaternion`, [0, 0.5], [0, 0, 0, 1, ...rotation.toArray()]),
    new VectorKeyframeTrack(`${hips.name}.position`, [0, 0.5], [0, 0, 0, 10, 10, 10]),
  ]);
  const rest = hips.position.clone();
  const rig = createPrevizAvatarRig(scene, [clip]);
  rig.sample({ pose: 'walk' }, 0.5);
  expect(arm.quaternion.angleTo(rotation)).toBeLessThan(0.001);
  expect(hips.position.toArray()).toEqual(rest.toArray());
  rig.sample({ pose: 'walk' }, 0);
  expect(arm.quaternion.angleTo(new Quaternion())).toBeLessThan(0.001);
  rig.dispose();
});
