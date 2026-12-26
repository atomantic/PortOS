/** Bind optional shape keys and cloth detail for one cloned call portrait. */
import { PORTRAIT_FIT_KEYS } from '../../../../server/lib/humanoidAvatars/portraitLook.js';

const SHAPES = {
  jawWidth: 'portos_jaw_width',
  neckWidth: 'portos_neck_width',
  hairVolume: 'portos_hair_volume',
  hairLength: 'portos_hair_length',
  collarHeight: 'portos_collar_height',
  lapelWidth: 'portos_lapel_width',
};

// Only explicit targets opt in. A cut, garment or head can span multiple
// meshes. Use all matching primitives, including those without speech shapes.
export function bindPortraitFit(scene, portrait) {
  const slots = new Set(Object.values(portrait?.slots ?? {}));
  const shapes = [];
  const textiles = [];
  const keys = new Set();
  scene.traverse(mesh => {
    if (!mesh.isMesh) return;
    const { morphTargetDictionary: names, morphTargetInfluences: weights, material } = mesh;
    if (weights && names) {
      for (const [key, name] of Object.entries(SHAPES)) {
        const index = names[name];
        if (!Number.isInteger(index) || !mesh.geometry.morphAttributes.position?.[index]) continue;
        shapes.push({ weights, index, key, rest: weights[index] });
        keys.add(key);
      }
    }
    // Studio skin, eyes and brows have their own material lifecycle.
    if (!slots.has(mesh) && material?.isMeshStandardMaterial && material.normalMap
        && material.userData.portosFabric === true && material.normalScale.lengthSq() > 0) {
      textiles.push(mesh);
      keys.add('weave');
    }
  });
  return { keys: PORTRAIT_FIT_KEYS.filter(key => keys.has(key)), shapes, textiles };
}

// SkeletonUtils.clone shares material and texture instances with the GLB
// cache. Own just the material copies for this mount, never the normal map.
export function mountPortraitFit({ shapes, textiles }) {
  const fabrics = textiles.map(mesh => {
    const original = mesh.material;
    const copy = original.clone();
    mesh.material = copy;
    return { original, copy, mesh };
  });
  return {
    update(fit) {
      for (const { weights, index, key, rest } of shapes) {
        weights[index] = rest + (fit?.[key] ?? 0);
      }
      for (const { original, copy } of fabrics) {
        copy.normalScale.copy(original.normalScale).multiplyScalar(1 + (fit?.weave ?? 0));
      }
    },
    dispose() {
      for (const { weights, index, rest } of shapes) weights[index] = rest;
      for (const { mesh, original, copy } of fabrics) {
        mesh.material = original;
        copy.dispose();
      }
    },
  };
}
