// @vitest-environment node
import { OrthographicCamera } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { expect, it } from 'vitest';
import { parseGlb, serializeGlb } from '../../../../server/lib/humanoidAvatars/metahumanImport.js';
import { buildProceduralHumanoidGlb } from '../../../../server/lib/humanoidAvatars/proceduralHumanoidGlb.js';
import { interpolateVoiceRigPose, weightsForViseme } from '../../lib/voiceRigMotion.js';
import { bindVoiceRig, frameVoiceRig } from './voiceRigModel.js';

it('drives the visible mouth and eyelids separately and splits a shared ARKit funnel across its aliases', async () => {
  const { glb, portraitCamera } = buildProceduralHumanoidGlb({});
  const { doc, bin } = parseGlb(glb);
  const lips = doc.meshes.find(mesh => mesh.name === 'Lips');
  const targets = lips.primitives[0].targets;
  const names = lips.extras.targetNames;
  const funnel = names.filter(name => name.startsWith('lip_funneler'));
  expect(funnel).toHaveLength(4);
  for (const name of funnel) targets[names.indexOf(name)] = targets[names.indexOf(funnel[0])];
  const { scene, asset } = await new GLTFLoader().parseAsync(serializeGlb(doc, bin).buffer, '');
  const model = bindVoiceRig(scene, asset.extras.portraitCamera);
  expect(model.head?.isBone).toBe(true);
  const pose = { ...weightsForViseme(3), eyes_closed_l: 1 };
  for (const { weights, dictionary, scales } of model.parts) {
    interpolateVoiceRigPose(weights, dictionary, pose, 1, scales);
  }
  const weight = (mesh, name) => {
    const node = scene.getObjectByName(mesh);
    return node.morphTargetInfluences[node.morphTargetDictionary[name]];
  };
  expect(funnel.reduce((sum, name) => sum + weight('Lips', name), 0)).toBeCloseTo(.65);
  expect(weight('Mouth', 'jaw_drop')).toBeCloseTo(.37);
  expect(weight('EyeIris', 'eyes_closed_l')).toBe(1);
  expect(weight('EyeIris', 'eyes_closed_r')).toBe(0);
  const camera = new OrthographicCamera();
  frameVoiceRig(camera, model, { target: [.1, 1.6, 0], height: .3 });
  expect(camera.top - camera.bottom).toBeCloseTo(.3);
  expect(camera.position.x).toBeCloseTo(.1);
  frameVoiceRig(camera, model);
  expect(camera.top - camera.bottom).toBeCloseTo(portraitCamera.height);
  expect(camera.position.y).toBeCloseTo(portraitCamera.target[1]);
});
