import { describe, expect, it } from 'vitest';
import {
  Bone,
  BufferGeometry,
  Float32BufferAttribute,
  Group,
  MeshStandardMaterial,
  Skeleton,
  SkinnedMesh,
  Uint16BufferAttribute,
} from 'three';
import { cloneGlbSceneWithOpaqueMaterials } from './GlbViewer.jsx';

describe('cloneGlbSceneWithOpaqueMaterials', () => {
  it('rebinds SkinnedMesh skeletons to cloned bones while forcing opaque materials', () => {
    const root = new Group();
    const hips = new Bone();
    hips.name = 'mixamorig:Hips';
    const spine = new Bone();
    spine.name = 'mixamorig:Spine';
    hips.add(spine);
    root.add(hips);

    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new Float32BufferAttribute([0, 0, 0, 1, 0, 0, 0, 1, 0], 3));
    geometry.setAttribute('skinIndex', new Uint16BufferAttribute([0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], 4));
    geometry.setAttribute('skinWeight', new Float32BufferAttribute([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], 4));

    const material = new MeshStandardMaterial({ transparent: true, opacity: 0.4, alphaTest: 0.2, depthWrite: false });
    const mesh = new SkinnedMesh(geometry, material);
    const skeleton = new Skeleton([hips, spine]);
    mesh.bind(skeleton);
    root.add(mesh);

    const cloned = cloneGlbSceneWithOpaqueMaterials(root);
    let clonedMesh = null;
    const clonedBones = [];
    cloned.traverse((obj) => {
      if (obj.isSkinnedMesh) clonedMesh = obj;
      if (obj.isBone) clonedBones.push(obj);
    });

    expect(clonedMesh).not.toBeNull();
    expect(clonedMesh).not.toBe(mesh);
    expect(clonedBones).toHaveLength(2);
    // Critical: skeleton bones must point to the cloned hierarchy, not the source scene.
    expect(clonedMesh.skeleton.bones[0]).toBe(clonedBones[0]);
    expect(clonedMesh.skeleton.bones[1]).toBe(clonedBones[1]);
    expect(clonedMesh.skeleton.bones[0]).not.toBe(hips);
    expect(clonedMesh.skeleton.bones[1]).not.toBe(spine);

    // Opaque material override must not mutate the source material.
    expect(clonedMesh.material.transparent).toBe(false);
    expect(clonedMesh.material.opacity).toBe(1);
    expect(clonedMesh.material.depthWrite).toBe(true);
    expect(material.transparent).toBe(true);
    expect(material.opacity).toBe(0.4);
  });
});
