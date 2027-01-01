/** Fingerprint the rendered geometry and material inputs of a GLB, excluding labels and unrelated file metadata. */

import { createHash } from 'node:crypto';
import { Matrix4 } from 'three/src/math/Matrix4.js';
import { Quaternion } from 'three/src/math/Quaternion.js';
import { Vector3 } from 'three/src/math/Vector3.js';
import { parseGlb } from './glbContainer.js';

const COMPONENT_BYTES = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const ELEMENT_COUNT = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

// Record rendering values in stable key order. Asset generator, DCC labels,
// extras, accessor bounds and unreferenced binary bytes are not appearance.
function renderingValues(value) {
  if (Array.isArray(value)) return value.map(renderingValues);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).filter(key => key !== 'name' && key !== 'extras')
    .sort().map(key => [key, renderingValues(value[key])]));
}

export function glbAppearanceFingerprint(input) {
  const { doc, bin } = parseGlb(input);
  const accessorHashes = new Map();
  const accessor = index => {
    if (!accessorHashes.has(index)) {
      const a = doc.accessors[index];
      if (!a) throw new Error('Invalid appearance accessor');
      const b = doc.bufferViews[a.bufferView];
      const component = COMPONENT_BYTES[a.componentType];
      const matrixWidth = a.type.startsWith('MAT') ? Math.sqrt(ELEMENT_COUNT[a.type]) : null;
      const element = matrixWidth
        ? Math.ceil(matrixWidth * component / 4) * 4 * matrixWidth
        : ELEMENT_COUNT[a.type] * component;
      const stride = b.byteStride || element;
      const start = (b.byteOffset || 0) + (a.byteOffset || 0);
      const hash = createHash('sha256');
      if (stride === element) hash.update(bin.subarray(start, start + a.count * element));
      else for (let i = 0; i < a.count; i++) hash.update(bin.subarray(start + i * stride, start + i * stride + element));
      accessorHashes.set(index, { type: a.type, componentType: a.componentType, normalized: a.normalized === true,
        count: a.count, values: hash.digest('hex') });
    }
    return accessorHashes.get(index);
  };

  const textureCache = new Map();
  const texture = index => {
    if (textureCache.has(index)) return textureCache.get(index);
    const t = doc.textures?.[index];
    if (!t) throw new Error('Invalid appearance texture');
    const source = t.extensions?.KHR_texture_basisu?.source ?? t.extensions?.EXT_texture_webp?.source ?? t.source;
    const image = doc.images?.[source];
    const view = doc.bufferViews[image?.bufferView];
    if (!view) throw new Error('Invalid embedded appearance image');
    const start = view.byteOffset || 0;
    const result = { image: digest(bin.subarray(start, start + view.byteLength)), mimeType: image.mimeType,
      sampler: renderingValues(doc.samplers?.[t.sampler]) };
    textureCache.set(index, result);
    return result;
  };
  const material = value => {
    if (Array.isArray(value)) return value.map(material);
    if (value === null || typeof value !== 'object') return value;
    return Object.fromEntries(Object.keys(value).filter(key => key !== 'name' && key !== 'extras').sort().map(key => {
      const v = value[key];
      if (key.endsWith('Texture') && Number.isInteger(v?.index)) {
        const { index, ...info } = v;
        return [key, { ...renderingValues(info), texture: texture(index) }];
      }
      return [key, material(v)];
    }));
  };
  const mesh = (node, m) => {
    const weights = node.weights || m.weights || [];
    return m.primitives.map(p => ({
      mode: p.mode ?? 4,
      attributes: Object.fromEntries(Object.keys(p.attributes || {}).sort().map(key => [key, accessor(p.attributes[key])])),
      indices: p.indices === undefined ? null : accessor(p.indices),
      material: material(doc.materials?.[p.material]),
      // Only morphs that affect the neutral pose contribute to its appearance.
      posedTargets: (p.targets || []).flatMap((target, index) => weights[index] ? [{
        weight: weights[index], attributes: Object.fromEntries(Object.keys(target).sort().map(key => [key, accessor(target[key])])),
      }] : []),
    }));
  };

  // Only reachable rendered mesh instances and their skin transforms count.
  // Adding an empty node, changing a scene name, or appending unused buffers
  // must not turn an unchanged base into an apparent customized model.
  const worldByNode = new Map();
  const rendered = [];
  const walk = (index, parent) => {
    const node = doc.nodes[index];
    if (!node || worldByNode.has(index)) throw new Error('Invalid appearance scene graph');
    const local = node.matrix ? new Matrix4().fromArray(node.matrix)
      : new Matrix4().compose(new Vector3().fromArray(node.translation || [0, 0, 0]),
        new Quaternion().fromArray(node.rotation || [0, 0, 0, 1]), new Vector3().fromArray(node.scale || [1, 1, 1]));
    const world = parent.clone().multiply(local);
    worldByNode.set(index, world.elements);
    if (node.mesh !== undefined) rendered.push({ node, world: world.elements });
    for (const child of node.children || []) walk(child, world);
  };
  const roots = doc.scenes?.[doc.scene ?? 0]?.nodes;
  if (!Array.isArray(roots) || !roots.length) throw new Error('GLB has no default appearance scene');
  const identity = new Matrix4();
  for (const root of roots) walk(root, identity);
  if (!rendered.length) throw new Error('GLB has no rendered mesh');
  const appearances = rendered.map(({ node, world }) => {
    const skin = doc.skins?.[node.skin];
    return JSON.stringify(renderingValues({
      world, mesh: mesh(node, doc.meshes[node.mesh]),
      ...(skin && { skin: {
        joints: skin.joints.map(index => worldByNode.get(index) || null),
        inverseBindMatrices: skin.inverseBindMatrices === undefined ? null : accessor(skin.inverseBindMatrices),
      } }),
    }));
  });
  return digest(JSON.stringify(appearances.sort()));
}
