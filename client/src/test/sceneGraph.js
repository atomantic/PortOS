// Describes a Three.js scene graph as plain rounded data (object types, names, transforms, geometry, material and light parameters) so a scene can be compared with a recorded one.
//
// The scene-parity suites compare these descriptions with goldens recorded
// from the react-three-fiber renderer the owned host replaced
// (`sceneParity/`). Identifiers (uuids, ids) never appear; long
// strings such as shader sources collapse to their length and a hash; buffer
// attributes collapse to `count/itemSize/checksum` with a position-weighted
// checksum.
import { Material } from 'three';

const PRECISION = 1e4;
const LONG_STRING = 96;

function hash(text) {
  let value = 2166136261;
  for (let index = 0; index < text.length; index++) {
    value ^= text.charCodeAt(index);
    value = Math.imul(value, 16777619);
  }
  return (value >>> 0).toString(16);
}

const round = (value) => (Math.round(value * PRECISION) / PRECISION) || 0;

export function plain(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? round(value) : String(value);
  if (typeof value === 'string') return value.length > LONG_STRING ? `<${value.length} chars ${hash(value)}>` : value;
  if (typeof value === 'function') return '<function>';
  if (Array.isArray(value) || ArrayBuffer.isView(value)) return Array.from(value, plain);
  if (!value || typeof value !== 'object') return value;
  if (value.isColor) return `#${value.getHexString()}`;
  if (value.isVector2 || value.isVector3 || value.isVector4 || value.isQuaternion || value.isMatrix3 || value.isMatrix4) return plain(value.toArray());
  if (value.isEuler) return plain([value.x, value.y, value.z]);
  if (value.isTexture) return { texture: value.constructor.name, colorSpace: value.colorSpace };
  if (value.isObject3D) return `<${value.type}>`;
  // A geometry built from another (edges, wireframe) holds its source as a parameter.
  if (value.isBufferGeometry) return describeGeometry(value);
  if (typeof value.toJSON === 'function') return plain(value.toJSON());
  const out = {};
  for (const [key, entry] of Object.entries(value)) if (key !== 'uuid') out[key] = plain(entry);
  return out;
}

// `count/itemSize/checksum` for one buffer attribute.
function attributeSummary(attribute) {
  let checksum = 0;
  const { array, itemSize, count } = attribute;
  for (let index = 0; index < array.length; index++) checksum += array[index] * ((index % 7) + 1);
  return `${count}/${itemSize}/${round(checksum)}`;
}

function describeGeometry(geometry) {
  const node = { type: geometry.type };
  if (geometry.parameters) node.parameters = plain(geometry.parameters);
  node.attributes = Object.fromEntries(Object.entries(geometry.attributes).map(([name, attribute]) => [name, attributeSummary(attribute)]));
  if (geometry.index) node.index = geometry.index.count;
  if (geometry.groups.length) node.groups = plain(geometry.groups);
  return node;
}

const IGNORED_MATERIAL_KEYS = new Set(['uuid', 'metadata', 'images', 'textures', 'type']);
const defaultsByClass = new Map();

function materialDefaults(material) {
  let defaults = defaultsByClass.get(material.constructor);
  if (!defaults) {
    defaults = plain(new material.constructor().toJSON());
    defaultsByClass.set(material.constructor, defaults);
  }
  return defaults;
}

function describeMaterial(material) {
  // Texture serialization reads image pixels, which a DOM shim cannot; record textures separately.
  const textures = {};
  for (const [key, value] of Object.entries(material)) {
    if (value?.isTexture) {
      textures[key] = value;
      material[key] = null;
    }
  }
  let data;
  try {
    data = material.toJSON();
  } finally {
    Object.assign(material, textures);
  }
  for (const [key, texture] of Object.entries(textures)) data[key] = texture;
  if (material.onBeforeCompile !== Material.prototype.onBeforeCompile) data.onBeforeCompile = '<custom>';
  // Only what differs from a fresh material of the same class, so a record lists what a scene set.
  const defaults = materialDefaults(material);
  const node = { type: material.type };
  for (const [key, value] of Object.entries(plain(data))) {
    if (!IGNORED_MATERIAL_KEYS.has(key) && JSON.stringify(value) !== JSON.stringify(defaults[key])) node[key] = value;
  }
  return node;
}

function describeLight(light) {
  const node = { color: plain(light.color), intensity: round(light.intensity) };
  for (const key of ['distance', 'decay', 'angle', 'penumbra']) if (key in light) node[key] = round(light[key]);
  if (light.groundColor) node.groundColor = plain(light.groundColor);
  if (light.castShadow) node.castShadow = true;
  if (light.target) node.target = { position: plain(light.target.position), attached: Boolean(light.target.parent) };
  return node;
}

/** The plain description of `object` and its subtree. */
export function describeScene(object) {
  const node = { type: object.type };
  if (object.name) node.name = object.name;
  // Identity transforms are left out, so a record lists only what a scene set.
  const position = plain(object.position);
  const rotation = plain(object.rotation);
  const scale = plain(object.scale);
  if (position.some(Boolean)) node.position = position;
  if (rotation.some(Boolean)) node.rotation = rotation;
  if (scale.some((value) => value !== 1)) node.scale = scale;
  if (!object.visible) node.visible = false;
  if (object.renderOrder) node.renderOrder = object.renderOrder;
  if (!object.frustumCulled) node.frustumCulled = false;
  if (object.castShadow) node.castShadow = true;
  if (object.receiveShadow) node.receiveShadow = true;
  if (object.layers.mask !== 1) node.layers = object.layers.mask;
  if (Object.keys(object.userData).length) node.userData = plain(object.userData);
  if (Object.hasOwn(object, 'raycast')) node.raycast = '<custom>';
  if (object.isLight) node.light = describeLight(object);
  if (object.isInstancedMesh) node.instances = { count: object.count, matrices: attributeSummary(object.instanceMatrix) };
  if (object.geometry) node.geometry = describeGeometry(object.geometry);
  if (object.material) node.material = Array.isArray(object.material) ? object.material.map(describeMaterial) : describeMaterial(object.material);
  if (object.children.length) node.children = canonicalOrder(object.children.map(describeScene));
  return node;
}

// Children are compared in a canonical order, not attach order: three sorts
// draws by render order, material, depth and object id, so the order objects
// joined their parent changes nothing on screen, while an object mounted after
// its siblings joins the end of the list rather than its JSX position.
// Siblings sort by what they are (type, name, geometry, material classes),
// which stays put while they move, then by their full description.
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
function canonicalOrder(nodes) {
  return nodes
    .map((node) => [JSON.stringify([node.type, node.name ?? '', node.geometry ?? null, [node.material].flat().map((material) => material?.type ?? null)]), JSON.stringify(node), node])
    .sort(([kindA, fullA], [kindB, fullB]) => compare(kindA, kindB) || compare(fullA, fullB))
    .map(([, , node]) => node);
}

/** The scene's own settings plus its object graph, for one recorded state. */
export function describeSceneState(scene) {
  const node = describeScene(scene);
  if (scene.background) node.background = plain(scene.background);
  if (scene.fog) node.fog = { type: scene.fog.type, color: plain(scene.fog.color), near: round(scene.fog.near), far: round(scene.fog.far) };
  if (scene.environment) node.environment = plain(scene.environment);
  return node;
}

/** A deterministic `Math.random` replacement, so recorded random layouts replay identically. */
export function seededRandom(seed = 1) {
  let state = seed | 0;
  // mulberry32
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}
