// @vitest-environment node
import { Bone, BoxGeometry, Float32BufferAttribute, Group, Matrix4, MeshStandardMaterial, OrthographicCamera, Quaternion, Skeleton, SkinnedMesh, Texture, Vector3 } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone } from 'three/addons/utils/SkeletonUtils.js';
import { expect, it } from 'vitest';
import { parseGlb, serializeGlb } from '../../../../server/lib/humanoidAvatars/glbContainer.js';
import { buildProceduralHumanoidGlb } from '../../../../server/lib/humanoidAvatars/proceduralHumanoidGlb.js';
import { RIG_MOUTH_TARGETS } from '../../../../server/lib/voice/riggedAvatar.js';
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
  expect(model.portrait).toBeNull();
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

it('frames the cloned editor skin and original call skin in metres, and turns both independent head joints together', () => {
  const scene = new Group();
  const joint = name => {
    const bone = new Bone();
    bone.name = name;
    scene.add(bone);
    return bone;
  };
  joint('head');
  const face = joint('head_1');
  const skeleton = new Skeleton([face]);
  const part = (name, mapName, x, y, size) => {
    const geometry = new BoxGeometry(size, size, size).translate(x, y, 0);
    const count = geometry.attributes.position.count;
    geometry.setAttribute('skinIndex', new Float32BufferAttribute(new Float32Array(count * 4), 4));
    geometry.setAttribute('skinWeight', new Float32BufferAttribute(Float32Array.from({ length: count * 4 }, (_, i) => Number(i % 4 === 0)), 4));
    const material = new MeshStandardMaterial({ map: new Texture() });
    material.name = name + '_shader';
    material.map.name = mapName;
    const mesh = new SkinnedMesh(geometry, material);
    mesh.scale.setScalar(.01);
    mesh.bind(skeleton, new Matrix4());
    scene.add(mesh);
    return mesh;
  };
  const skin = part('head', 'Head_Basecolor', 0, 1.6, .22);
  skin.morphTargetDictionary = Object.fromEntries(RIG_MOUTH_TARGETS.map((name, i) => [name, i]));
  skin.morphTargetInfluences = RIG_MOUTH_TARGETS.map(() => 0);
  part('eyeLeft', 'Eyes_Color', .032, 1.6, .028);
  part('eyeRight', 'Eyes_Color', -.032, 1.6, .028);
  const editor = bindVoiceRig(clone(scene));
  const handset = bindVoiceRig(scene);
  expect(editor.portrait.camera).toEqual(handset.portrait.camera);
  expect(editor.portrait.camera.target[1]).toBeCloseTo(1.5725);
  expect(editor.portrait.camera.height).toBeCloseTo(.339);
  editor.turnHead(0, .13, 0, 1);
  const forward = new Vector3(0, 0, 1);
  for (const name of ['head', 'head_1']) {
    const q = editor.scene.getObjectByName(name).getWorldQuaternion(new Quaternion());
    expect(forward.clone().applyQuaternion(q).x).toBeCloseTo(Math.sin(.13));
  }
  expect(face.rotation.y).toBe(0);
  const camera = new OrthographicCamera();
  frameVoiceRig(camera, editor, editor.portrait.camera, 45, 2);
  expect(camera.right / camera.top).toBeCloseTo(2);
  expect(camera.top * 2).toBeCloseTo(editor.portrait.camera.height);
  expect(camera.position.x).toBeCloseTo(camera.position.z);
  frameVoiceRig(camera, editor, editor.portrait.camera, 0, .5);
  expect(camera.right * 2).toBeCloseTo(editor.portrait.camera.height);
  expect(camera.rotation.y).toBeCloseTo(0);
});
