/** A generated face sheet as a GLB: a nose, eyelid creases, lips, face controls and facial joints, and no one's likeness. */
import { serializeGlb } from '../../lib/humanoidAvatars/glbContainer.js';

const bell = value => Math.exp(-value * value);
const at = (x, y, cx, cy, width, height = width) => bell((x - cx) / width) * bell((y - cy) / height);
// Metres, like a native head: 160 mm wide, 200 mm high.
const WIDTH = 0.16;
const HEIGHT = 0.2;
export const FACE = Object.freeze({ noseTip: [0, -0.01], bridge: [0, 0.025], wing: [0.014, -0.014], eyelid: [0.032, 0.03], lip: [0, -0.045], cheek: [0.045, -0.015], chin: [0, -0.08] });

const relief = (x, y) => 0.09 * Math.sqrt(Math.max(0, 1 - (x / 0.1) ** 2 - (y / 0.13) ** 2))
  + 0.02 * at(x, y, 0, -0.01, 0.01, 0.012) + 0.009 * at(x, y, 0, 0.02, 0.009, 0.025)
  + 0.006 * (at(x, y, 0.014, -0.014, 0.007) + at(x, y, -0.014, -0.014, 0.007))
  - 0.004 * (at(x, y, 0.032, 0.03, 0.016, 0.004) + at(x, y, -0.032, 0.03, 0.016, 0.004))
  + 0.005 * (at(x, y, 0, -0.041, 0.022, 0.004) + at(x, y, 0, -0.05, 0.02, 0.004));

const CONTROLS = {
  jawOpen: (x, y) => [0, -0.02 * bell(x / 0.05) / (1 + Math.exp((y + 0.05) / 0.006)), 0],
  eyeBlinkLeft: (x, y) => [0, -0.005 * at(x, y, ...FACE.eyelid, 0.018, 0.008), 0.001 * at(x, y, ...FACE.eyelid, 0.018, 0.008)],
  eyeBlinkRight: (x, y) => [0, -0.005 * at(x, y, -0.032, 0.03, 0.018, 0.008), 0.001 * at(x, y, -0.032, 0.03, 0.018, 0.008)],
  mouthPucker: (x, y) => [-0.25 * x * at(x, y, 0, -0.045, 0.025, 0.012), 0, 0.006 * at(x, y, 0, -0.045, 0.018, 0.01)],
  mouthSmileLeft: (x, y) => [0.005 * at(x, y, 0.024, -0.045, 0.013), 0.004 * at(x, y, 0.024, -0.045, 0.013), 0],
  mouthSmileRight: (x, y) => [-0.005 * at(x, y, -0.024, -0.045, 0.013), 0.004 * at(x, y, -0.024, -0.045, 0.013), 0],
  noseSneerLeft: (x, y) => [0, 0.003 * at(x, y, 0.014, -0.014, 0.008), 0],
  cheekPuff: (x, y) => [0, 0, 0.008 * (at(x, y, 0.045, -0.015, 0.018) + at(x, y, -0.045, -0.015, 0.018))],
};
const JOINTS = { head: null, FACIAL_C_NoseBridge: [...FACE.bridge, 0.01], FACIAL_C_Chin: [...FACE.chin, 0.018] };

/**
 * `move(x, y, [x, y, z], column, row)` returns a vertex's new position, and
 * `control(name, offset, x, y)` a face control's new offset. `columns` and
 * `rows` set the density, `joints: false` leaves out the named facial joints,
 * and `edit(doc)` changes the document before it is written. `upper`, a second
 * `move`, makes the top half a part of its own with its own copy of the vertices.
 */
export function syntheticFaceGlb({ columns = 64, rows = 80, move = (_x, _y, point) => point, control = (_name, offset) => offset, joints = true, upper = null, reverse = false, edit = () => {} } = {}) {
  const names = Object.keys(CONTROLS);
  const rig = joints ? Object.keys(JOINTS) : ['head'];
  const count = (columns + 1) * (rows + 1);
  const points = new Float32Array(count * 3);
  const upperPoints = new Float32Array(upper ? count * 3 : 0);
  const targets = names.map(() => new Float32Array(count * 3));
  const jointIds = new Uint8Array(count * 4);
  const weights = new Float32Array(count * 4);
  const indices = new Uint32Array(columns * rows * 6);
  let corner = 0;
  for (let row = 0; row <= rows; row++) {
    for (let column = 0; column <= columns; column++) {
      const vertex = row * (columns + 1) + column;
      const [x, y] = [(column / columns - 0.5) * WIDTH, (row / rows - 0.5) * HEIGHT];
      points.set(move(x, y, [x, y, relief(x, y)], column, row), vertex * 3);
      if (upper) upperPoints.set(upper(x, y, [x, y, relief(x, y)], column, row), vertex * 3);
      for (const [slot, name] of names.entries()) targets[slot].set(control(name, CONTROLS[name](x, y), x, y), vertex * 3);
      const owner = rig.findIndex(name => JOINTS[name] && Math.hypot(x - JOINTS[name][0], y - JOINTS[name][1]) < JOINTS[name][2]);
      jointIds[vertex * 4] = Math.max(0, owner);
      weights[vertex * 4] = 1;
      if (row < rows && column < columns) {
        const [right, above] = [vertex + 1, vertex + columns + 1];
        indices.set(reverse ? [right, vertex, above, above + 1, right, above] : [vertex, right, above, right, above + 1, above], corner);
        corner += 6;
      }
    }
  }
  const streams = [[points, 'VEC3', 5126], [indices, 'SCALAR', 5125], [jointIds, 'VEC4', 5121], [weights, 'VEC4', 5126], ...targets.map(list => [list, 'VEC3', 5126]), ...(upper ? [[upperPoints, 'VEC3', 5126]] : [])];
  let length = 0;
  const views = streams.map(([list]) => { const view = { buffer: 0, byteOffset: length, byteLength: list.byteLength }; length += Math.ceil(list.byteLength / 4) * 4; return view; });
  const bin = new Uint8Array(length);
  streams.forEach(([list], index) => bin.set(new Uint8Array(list.buffer), views[index].byteOffset));
  const doc = {
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0, 1] }],
    nodes: [{ mesh: 0, skin: 0 }, { name: rig[0], children: rig.slice(1).map((_, index) => index + 2) }, ...rig.slice(1).map(name => ({ name }))],
    skins: [{ joints: rig.map((_, index) => index + 1) }],
    materials: [{ pbrMetallicRoughness: { roughnessFactor: 0.6 } }],
    meshes: [{ name: 'Face', extras: { targetNames: names }, primitives: [{
      attributes: { POSITION: 0, JOINTS_0: 2, WEIGHTS_0: 3 }, indices: 1, material: 0, targets: names.map((_, index) => ({ POSITION: index + 4 })),
    }] }],
    bufferViews: views,
    accessors: streams.map(([list, type, componentType], index) => ({ bufferView: index, componentType, type, count: list.length / { SCALAR: 1, VEC3: 3, VEC4: 4 }[type] })),
  };
  if (upper) {
    const [whole] = doc.meshes[0].primitives;
    const half = { ...doc.accessors[1], count: indices.length / 2 };
    doc.accessors.push(half, { ...half, byteOffset: indices.byteLength / 2 });
    const added = doc.accessors.length;
    doc.meshes[0].primitives = [{ ...whole, indices: added - 2 }, { ...whole, attributes: { ...whole.attributes, POSITION: added - 3 }, indices: added - 1 }];
  }
  edit(doc);
  return serializeGlb(doc, bin);
}
