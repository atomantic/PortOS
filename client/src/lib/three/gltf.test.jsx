import { createElement } from 'react';
import { AnimationClip, Bone, BoxGeometry, BufferGeometry, Group, Mesh, MeshBasicMaterial, NumberKeyframeTrack, Skeleton, SkinnedMesh } from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sceneFixture } from '../../test/sceneHostFixture.jsx';
import { clearAsset, preloadAsset, useLoadedAsset } from './assetLoader.js';
import { GltfPrimitive, useAnimations, useClonedGltf, useGLTF } from './gltf.js';

vi.mock('./assetLoader.js', () => ({ useLoadedAsset: vi.fn(), preloadAsset: vi.fn(), clearAsset: vi.fn() }));

// A minimal rigged GLTF scene: Group > SkinnedMesh > Bone("Root") > Bone("Spine").
// SkeletonUtils.clone is the only thing that rebinds a clone's skeleton to the
// CLONED bones; a plain Object3D.clone leaves the copy driven by the cached
// original's skeleton, which is the "second mount renders blank" failure.
function riggedScene() {
  const root = new Group();
  root.name = 'source';
  const rootBone = new Bone();
  rootBone.name = 'Root';
  const spineBone = new Bone();
  spineBone.name = 'Spine';
  rootBone.add(spineBone);
  const mesh = new SkinnedMesh(new BufferGeometry(), new MeshBasicMaterial());
  mesh.name = 'Body';
  mesh.add(rootBone);
  mesh.bind(new Skeleton([rootBone, spineBone]));
  root.add(mesh);
  return root;
}
const skinnedMeshOf = (scene) => {
  let found = null;
  scene.traverse((node) => { if (node.isSkinnedMesh) found = node; });
  return found;
};

beforeEach(() => {
  vi.mocked(useLoadedAsset).mockReset();
});

describe('useGLTF', () => {
  it('shares loader, cache key and local decoders between preload, mount and retry', async () => {
    const url = '/example.glb';
    vi.mocked(useLoadedAsset).mockReturnValue({ scene: new Group(), animations: [] });
    useGLTF.preload(url);
    function Probe() { useGLTF(url); return null; }
    const fixture = await sceneFixture(createElement(Probe));
    const args = vi.mocked(useLoadedAsset).mock.lastCall;
    expect(args.slice(0, 2)).toEqual([GLTFLoader, url]);
    expect(preloadAsset).toHaveBeenCalledWith(...args);
    const loader = new GLTFLoader();
    args[2](loader);
    expect(loader.meshoptDecoder.decodeGltfBufferAsync).toBeTypeOf('function');
    expect(loader.dracoLoader.decoderPaths.wasm).toContain('draco_decoder.wasm');
    expect(loader.dracoLoader.decoderPaths.wasm).not.toMatch(/gstatic|jsdelivr/);
    useGLTF.clear(url);
    expect(clearAsset).toHaveBeenCalledWith(GLTFLoader, url);
    await fixture.unmount();
  });
});

describe('useAnimations', () => {
  it('plays named clips against their own root on the scene clock and releases mixer bindings', async () => {
    const root = new Group();
    const clips = [new AnimationClip('walk', 1, [new NumberKeyframeTrack('.position[x]', [0, 1], [0, 2])])];
    let animation;
    function Probe() { animation = useAnimations(clips, root); return null; }
    const fixture = await sceneFixture(createElement(Probe));
    const { names, actions, mixer } = animation;
    expect(names).toEqual(['walk']);
    actions.walk.play();
    fixture.frame(0.5);
    expect(root.position.x).toBeCloseTo(1);
    await fixture.unmount();
    expect(mixer.existingAction(clips[0], root)).toBe(null);
    expect(root.position.x).toBe(0);
  });
});

describe('useClonedGltf', () => {
  it('clones the cached scene with its own skeleton and binds transformed animations to the clone', async () => {
    const source = riggedScene();
    const sourceAnimations = [new AnimationClip('Walk', 1, [])];
    const transformed = [new AnimationClip('Walk-in-place', 1, [])];
    const transform = vi.fn(() => transformed);
    vi.mocked(useLoadedAsset).mockReturnValue({ scene: source, animations: sourceAnimations });
    let result;
    function Probe() { result = useClonedGltf('/example.glb', transform); return null; }
    const fixture = await sceneFixture(createElement(Probe));
    const { scene } = result;
    expect(scene).not.toBe(source);
    expect(scene.name).toBe('source');
    const sourceMesh = skinnedMeshOf(source);
    const clonedMesh = skinnedMeshOf(scene);
    expect(clonedMesh.skeleton).not.toBe(sourceMesh.skeleton);
    expect(clonedMesh.skeleton.bones.map((bone) => bone.name)).toEqual(['Root', 'Spine']);
    for (const bone of clonedMesh.skeleton.bones) {
      expect(sourceMesh.skeleton.bones).not.toContain(bone);
      expect(scene.getObjectById(bone.id)).toBe(bone);
    }
    expect(transform).toHaveBeenCalledWith(sourceAnimations);
    expect(result.animations).toBe(transformed);
    expect(result.names).toEqual(['Walk-in-place']);
    // Memoized on the cached scene: a rerender must not re-clone and drop running actions.
    await fixture.render(createElement(Probe));
    expect(result.scene).toBe(scene);
    expect(transform).toHaveBeenCalledOnce();
    await fixture.unmount();
  });

  it('attaches shared model resources without disposing them on unmount', async () => {
    const model = new Mesh(new BoxGeometry(), new MeshBasicMaterial());
    const disposals = [vi.spyOn(model.geometry, 'dispose'), vi.spyOn(model.material, 'dispose')];
    const fixture = await sceneFixture(createElement(GltfPrimitive, { object: model }));
    expect(model.parent).toBe(fixture.state().scene);
    await fixture.render(null);
    expect(model.parent).toBe(null);
    for (const dispose of disposals) expect(dispose).not.toHaveBeenCalled();
    await fixture.unmount();
  });
});
