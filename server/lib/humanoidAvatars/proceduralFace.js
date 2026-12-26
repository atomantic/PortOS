/** Sculpt the procedural portrait and its OpenXR facial controls in head-local millimetres. */
import { RIG_MOUTH_TARGETS } from '../voice/riggedAvatar.js';
import { darkenHex, hexToLinearRgb, HumanoidMeshBuilder, MIXAMO_JOINT_INDEX } from './humanoidGlbBuilder.js';

const HEAD = MIXAMO_JOINT_INDEX.head;
const bell = (x) => Math.exp(-x * x);
const saturate = (x) => Math.max(0, Math.min(1, x));

// Sample the surface tangents as well as its position. Radial sphere normals
// erase the nose, cheek and brow relief under the call's frontal lighting.
function patch(mesh, columns, rows, point) {
  const start = mesh.positions.length / 3;
  const step = .0001;
  for (let j = 0; j <= rows; j++) {
    for (let i = 0; i <= columns; i++) {
      const u = i / columns;
      const v = j / rows;
      // Sample just inside the boundary where whole rows can collapse
      // to one position (the poles of the scalp or corners of the mouth).
      const tu = Math.max(step, Math.min(1 - step, u));
      const tv = Math.max(step, Math.min(1 - step, v));
      const [x, y, z] = point(tu, tv);
      const [ax, ay, az] = point(tu + step, tv);
      const [bx, by, bz] = point(tu, tv + step);
      mesh.addVertex(...point(u, v),
        (ay - y) * (bz - z) - (az - z) * (by - y),
        (az - z) * (bx - x) - (ax - x) * (bz - z),
        (ax - x) * (by - y) - (ay - y) * (bx - x), HEAD);
      if (i < columns && j < rows) {
        const index = start + j * (columns + 1) + i;
        mesh.addQuad(index, index + 1, index + columns + 1, index + columns + 2);
      }
    }
  }
}

function sculptHead(head, { face, body }, width) {
  const age = (body.age - 18) / 67;
  const jaw = (y) => width * (1 - (.33 - .26 * face.jawWidth - .1 * age) * saturate((-y - 22) / 75));
  function relief(x, y) {
    const side = Math.abs(x);
    const nose = 8 * bell(x / 10) * bell(y / 26)
      + (10 + 7 * face.noseLength) * bell(x / 10) * bell((y + 17 + 10 * face.noseLength) / 9)
      + 5 * bell((side - 10) / 7) * bell((y + 25) / 6);
    const cheek = (2 + 4 * face.cheekbones + 3 * body.build - 3 * age)
      * bell((side - 44) / 23) * bell((y + 15 + 10 * age) / 20);
    const folds = age ** 2 * (3 * bell((side - 14 + (y + 25) * .55) / 6) * bell((y + 43) / 17)
      + 1.6 * bell((side - 35) / 17) * bell((y + 13) / 5));
    const brow = (3 + 5 * face.browDepth) * bell((side - 32) / 24) * bell((y - 22) / 13);
    const socket = (side - 33) * .36 * bell((side - 33) / 30) * bell((y - 2) / 17);
    return nose + cheek + brow + socket - folds + 8 * bell(x / 35) * bell((y + 57) / 30) + 22 * bell((y + 93) / 32);
  }
  patch(head, 60, 44, (u, v) => {
    // Spend more vertices on the central facial features than on the skull.
    const angle = (u - .5) * Math.PI * 2;
    const yaw = angle - .55 * Math.sin(angle);
    const pitch = (v - .5) * Math.PI;
    const y = Math.sin(pitch) * 110;
    const x = Math.sin(yaw) * Math.cos(pitch) * jaw(y);
    const z = Math.cos(yaw) * Math.cos(pitch) * 94;
    return [x, y, z + saturate(z / 20) * relief(x, y)];
  });
  for (const side of [-1, 1]) {
    head.addEllipsoid(side * width * .98, -9, 0, 13, 23, 10, HEAD);
  }
  return (x, y) => 94 * Math.sqrt(Math.max(0, 1 - (x / jaw(y)) ** 2 - (y / 110) ** 2)) + relief(x, y);
}

function sculptHair(hair, { style, volume }, width) {
  if (style === 'bald') return;
  const short = style === 'buzz';
  const curls = style === 'afro';
  const lift = short ? 3 : (curls ? 28 : 10) + volume * (curls ? 31 : 16);
  patch(hair, curls ? 94 : 64, curls ? 40 : 24, (u, v) => {
    const angle = (u - .5) * Math.PI * 2;
    const front = Math.cos(angle);
    const fringe = short || curls ? 0 : .105 * Math.sin(4 * angle - .45);
    const hairline = -.68 + 1.18 * saturate((front + .7) / 1.6)
      + fringe * saturate(front);
    const pitch = hairline + (Math.PI / 2 - hairline) * v;
    const wave = curls
      ? 5 * Math.sin(angle * 16) * Math.cos(28 * pitch) + 3 * Math.cos(angle * 23 + 16 * pitch)
      : short ? 0 : 1.8 * Math.sin(18 * angle + 13 * v);
    // Tuck the rim under the hairline to keep the face exposed.
    const extra = lift + wave * Math.cos(pitch) - (lift + 7) * bell(v / .075);
    const r = Math.cos(pitch);
    return [Math.sin(angle) * r * (width + extra) - (short || curls ? 0 : 12 * v),
      Math.sin(pitch) * (112 + extra), front * r * (94 + extra)];
  });
  const length = { bob: 115, medium: 187, long: 335 }[style];
  if (length) {
    const bob = style === 'bob';
    patch(hair, 56, 22, (u, v) => {
      const angle = .9 + u * (2 * Math.PI - 1.8);
      const sweep = Math.sin(v * Math.PI * (bob ? 1 : 2) + angle);
      const strand = Math.sin(angle * 14 + sweep * 1.8);
      const radius = width + lift * .75 + 3 * strand - 34 * v ** 6 + 10 * sweep - (bob ? 12 : 2) * (1 - v) ** 6;
      return [Math.sin(angle) * radius, 78 * v - (length + 7 * strand) * (1 - v),
        Math.cos(angle) * radius - (1 - v) * length * .12];
    });
    // Rolled locks frame the face and round off the open edge by each ear.
    for (const side of [-1, 1]) {
      patch(hair, 14, 22, (u, v) => {
        const a = u * 2 * Math.PI;
        const fullness = Math.sin(v * Math.PI);
        const roll = Math.sin((bob ? 1 : 2) * Math.PI * v + side * .75);
        const x = width - 7 + 6 * fullness + 7 * roll - 15 * v ** 5;
        return [side * x + Math.sin(a) * (3 + 14 * fullness), (length + 70) * v - length,
          44 + 9 * roll + 90 * saturate((length * (1 - v) - 133) / 107) + Math.cos(a) * (4 + 21 * fullness)];
      });
    }
  } else if (style === 'ponytail') {
    hair.addTaperedSegment([0, 24, -97], [0, -245, -153], 35, 35, 21, 21, HEAD);
  }
  // Anchor the ends of hanging strands to the neck so head turns don't
  // drag the full length of the hair across the chest.
  if (length || style === 'ponytail') {
    for (let i = 0; i < hair.positions.length / 3; i++) {
      const drape = saturate((-hair.positions[i * 3 + 1] - 80) / 150);
      hair.joints[i * 4 + 1] = MIXAMO_JOINT_INDEX.neck;
      hair.weights[i * 4] = 1 - drape;
      hair.weights[i * 4 + 1] = drape;
    }
  }
}

function material(name, color, roughnessFactor = .58) {
  return { name, pbrMetallicRoughness: { baseColorFactor: hexToLinearRgb(color), metallicFactor: 0, roughnessFactor } };
}

function eyes(spec, depth, part) {
  const radius = 14 + spec.face.eyeSize * 6 + (spec.style === 'stylized' ? 3 : 0);
  const centerY = 3;
  function blink(x, y, _z, move) {
    move(x > 0 ? 'eyes_closed_l' : 'eyes_closed_r', 0, centerY - 1 - y, -2);
  }
  const white = part('EyeSclera', 5, blink);
  const iris = part('EyeIris', 6, blink);
  const pupil = part('Pupils', material('Pupil', '#100e16', .28), blink);
  const light = part('Catchlights', 5, blink);
  const brow = part('Brows', material('Brow', darkenHex(spec.hair.color, .63)));
  const lashes = part('Lashes', material('Lash', '#24181d'), (x, y, _z, move) => {
    const t = (Math.abs(x) - 33) / radius;
    move(x > 0 ? 'eyes_closed_l' : 'eyes_closed_r', 0, -1 - radius * .63 * (1 - t * t), 0);
  });
  const segments = { segU: 10, segV: 8 };
  for (const sign of [-1, 1]) {
    const x = sign * 33;
    const gaze = x - sign * 1.65;
    const z = depth(x, centerY) + 1.6;
    white.addEllipsoid(x, centerY, z, radius, radius * .5, radius * .35, HEAD, segments);
    iris.addEllipsoid(gaze, centerY + .6, z + radius * .30, radius * .48, radius * .48, radius * .17, HEAD, segments);
    pupil.addEllipsoid(gaze, centerY + .6, z + radius * .44, radius * .28, radius * .28, radius * .1, HEAD, segments);
    light.addEllipsoid(gaze - 1.65, centerY + radius * .19, z + radius * .54, 1.72, 1.72, 1, HEAD, segments);
    patch(lashes, 18, 2, (u, v) => {
      const t = 2 * u - 1;
      const off = (1 - t * t) * radius;
      return [x + t * radius, centerY + off * .42 + v * (.7 + off * .1), z + off * .39 + 2];
    });
    patch(brow, 18, 3, (u, v) => {
      const t = sign === 1 ? u : 1 - u;
      const bx = sign * (13 + 42 * t);
      const by = 22 + 5 * Math.sin(Math.PI * t) + (v - .5) * (4 + spec.face.browDepth * 5) * (1 - t ** 3) * (.5 + .5 * saturate(t * 9));
      return [bx, by, depth(bx, by) + 1.4 + Math.sin(Math.PI * v)];
    });
  }
}

// Bands share the same smile curve. Morph the opening and its edges together
// so a vowel opens real space between the lips without detaching the corners.
function mouth(spec, depth, part) {
  const width = 24 + 5 * spec.face.jawWidth;
  const smile = (t) => -49 + 3.4 * t * t;
  function articulate(x, y, _z, move, reveal = 0) {
    const t = x / width;
    const taper = 1 - t * t;
    const bottom = saturate(.5 + (smile(t) - y) / Math.max(.001, 2 * taper));
    move('jaw_drop', -x * .16, (3 - 23 * bottom) * Math.sqrt(taper) - 6 * t * t, (reveal - 6 * bottom) * taper);
    for (const side of ['l', 'r']) {
      const w = saturate(.5 + (side === 'l' ? t : -t) * 2);
      move('lip_pressor_' + side, 0, (bottom * 2 - 1) * taper * w, 0);
      move('lip_pucker_' + side, -x * .48 * w, (bottom * -2 + 1) * taper * w, 10 * w);
      move('lip_stretcher_' + side, x * .37 * w, 0, 0);
      move('lip_corner_puller_' + side, x * .25 * w, 12 * t * t * w, 0);
      move('lip_suck_' + side + 'b', 0, 2 * bottom * taper * w, -3 * bottom * w);
      move('lip_funneler_' + side + 'b', -x * .48 * bottom * w, -6 * taper * bottom * w, 7 * bottom * w);
      move('lip_funneler_' + side + 't', -x * .48 * (1 - bottom) * w, 5 * taper * (1 - bottom) * w, 7 * (1 - bottom) * w);
    }
  }
  const lipColor = material('Lips', spec.skin.tone, .6);
  const [r, g, b] = lipColor.pbrMetallicRoughness.baseColorFactor;
  lipColor.pbrMetallicRoughness.baseColorFactor = [r * .68 + .028, g * .3, b * .48 + .014, 1];
  const lips = part('Lips', lipColor, articulate);
  const teeth = part('Teeth', material('Teeth', '#efe1d5'), (x, y, z, move) => articulate(x, y, z, move, 2));
  const inner = part('Mouth', material('Mouth', '#240f1c', 1), articulate);
  const tongue = part('Tongue', material('Tongue', '#bb5360'), (x, y, z, move) => {
    articulate(x, y, z, move, 2);
    move('tongue_out', 0, 1, 9);
    move('tongue_up', 0, 6, 0);
  });
  function band(mesh, offset, profile) {
    patch(mesh, 28, 4, (u, v) => {
      const t = u * 2 - 1;
      const x = width * t;
      const y = smile(t) + offset(t, v) * (1 - t * t);
      return [x, y, depth(x, y) + profile(v)];
    });
  }
  band(lips, (t, v) => 1 + v * (3.5 + 2 * bell((Math.abs(t) - .3) / .22)), v => 5 + 2 * Math.sin(Math.PI * v) - 5 * v * v);
  band(lips, (_t, v) => -1 - 6 * (1 - v), v => 5 + 2 * Math.sin(Math.PI * v) - 5 * (1 - v) ** 2);
  band(inner, (_t, v) => -1 + 2 * v, () => 4);
  band(teeth, (t, v) => 1 - .45 * (1 - v) * bell(t / .75), () => 3.87);
  band(tongue, (t, v) => -1 + .55 * v * bell(t / .5), () => 3.87);
}

export function buildProceduralFace(spec, center, scale) {
  const parts = [];
  function part(name, surface, morph) {
    const builder = new HumanoidMeshBuilder();
    parts.push({ name, builder, morph, ...(typeof surface === 'number' ? { materialIndex: surface } : { material: surface }) });
    return builder;
  }
  const width = 82 + (spec.face.jawWidth - .5) * 13;
  const head = part('Head', 0, (_x, y, z, move) => {
    const jaw = saturate((-y - 42) / 40) * saturate((z + 55) / 55);
    move('jaw_drop', 0, -16 * jaw, -3 * jaw);
  });
  const depth = sculptHead(head, spec, width);
  eyes(spec, depth, part);
  mouth(spec, depth, part);
  sculptHair(part('Hair', 4), spec.hair, width);

  const unit = scale / 1000;
  for (const part of parts) {
    const { positions } = part.builder;
    if (part.morph) {
      const targets = {};
      for (let i = 0; i < positions.length; i += 3) {
        part.morph(positions[i], positions[i + 1], positions[i + 2], (name, x, y, z) => {
          targets[name] ??= new Float32Array(positions.length);
          targets[name].set([x * unit, y * unit, z * unit], i);
        });
      }
      // The portable voice contract expects one complete face dictionary.
      if (part.builder === head) {
        const stationary = new Float32Array(positions.length);
        for (const name of RIG_MOUTH_TARGETS) targets[name] ??= stationary;
      }
      part.morphTargets = targets;
    }
    for (let i = 0; i < positions.length; i++) positions[i] = center[i % 3] + positions[i] * unit;
  }
  return parts;
}
