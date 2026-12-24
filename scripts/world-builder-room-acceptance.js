#!/usr/bin/env node
/**
 * World Builder room-and-book acceptance (#25624), against a real Blender in Trusted local mode.
 *
 * A reader walks to a bookcase, picks up a book, carries it to the desk, sits
 * and reads it, stands and puts it down on the desk. The fixture models in
 * scripts/fixtures/world-builder-room/ stand in for what the concept, build and
 * rig agents make: each is built and checked by the Blender model driver like
 * a built model. The scene is the World Builder's own world starter film with
 * the fixture world.json, rendered by the film driver: once as laid out, once
 * with a direction (warm desk lamp, directed shots) and once outdoors on a hill.
 * A probe film around the starter records each rendered frame's transforms
 * (fixtures/.../probe_film.py).
 *
 * The verdict: every model publishable with its actions; the layout, beats and
 * direction pass PortOS's checks; the reader reaches each anchor; the book stays
 * on the bookcase until the pickup, in the reader's hand from then on (across
 * every cut, whether the shots render in sequence or the next shot renders on
 * its own, matching in position and turn) and on the desk after the release;
 * the direction changes the lights and cameras in the scene and in the stills
 * and leaves the cast and props where the beats put them; on the hill everyone
 * and everything stands as high as the ground is there, and the land goes on to
 * the horizon.
 *
 * Usage: node scripts/world-builder-room-acceptance.js --executable <Blender> --out <new directory>
 *   [--engine CYCLES|BLENDER_EEVEE_NEXT] [--size 320x180] [--samples 4]
 * Writes <out>/evidence.json and the stills; nothing in PortOS's data or settings.
 */
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { runBlenderModelDriver } from '../server/services/blenderModels/driver.js';
import { buildBlenderModelReport, collectBlenderModelFacts } from '../server/services/blenderModels/report.js';
import { runTrustedLocalWorker } from '../server/services/codeAnimation/containedWorker.js';
import { runBlenderDriver } from '../server/services/film/driver.js';
import { starterFiles, starterSourcePath } from '../server/services/film/sources.js';
import { worldManifest } from '../server/services/worldBuilder/assetPack.js';
import { WORLD_SCENE_FPS, checkSceneLayout, worldSceneSchema } from '../server/lib/worldBuilder/sceneLayout.js';
import { planBeats } from '../server/lib/worldBuilder/sceneBeats.js';
import { isDirectlyInvoked } from './lib/directInvocation.js';

const FIXTURE_DIR = fileURLToPath(new URL('./fixtures/world-builder-room/', import.meta.url));
const SHARED_MODEL_FILES = ['room_parts.py'];
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');

// How far the book's pages may sit from where they belong: an anchor (they rest on it) or the hand's middle.
export const PLACE_TOLERANCE_M = 0.02;
export const HAND_TOLERANCE_M = 0.03;
// Two renders of one frame agree to this, whichever shots the process built before it.
export const SAME_FRAME_TOLERANCE_M = 1e-4;
export const SAME_FRAME_TOLERANCE_DEG = 0.01;
// How far the book may turn in the hand from one frame to the next across a cut (the hand swings a little as it walks).
export const CUT_TURN_DEG = 10;
/** How high the ground is at a spot: level in the room, and the slope of fixtures/.../hill.py outdoors. */
const levelGround = () => 0;
export const hillGround = ([x]) => 0.9 + 0.1 * x;

export function parseRoomAcceptanceArgs(args) {
  const { values } = parseArgs({ args, options: {
    executable: { type: 'string' }, out: { type: 'string' },
    engine: { type: 'string', default: 'CYCLES' }, size: { type: 'string', default: '320x180' }, samples: { type: 'string', default: '4' },
  } });
  const size = /^(\d+)x(\d+)$/.exec(values.size);
  const samples = Number(values.samples);
  if (!values.executable || !values.out || !['CYCLES', 'BLENDER_EEVEE_NEXT'].includes(values.engine)
    || !size || Number(size[1]) < 64 || Number(size[2]) < 64 || !Number.isInteger(samples) || samples < 1 || samples > 256) {
    throw new Error('Usage: --executable <Blender 4.2 or newer> --out <new directory> [--engine CYCLES|BLENDER_EEVEE_NEXT] [--size 320x180] [--samples 1-256]');
  }
  return { executable: values.executable, out: values.out, engine: values.engine, width: Number(size[1]), height: Number(size[2]), samples };
}

/** The fixture's world.json (each asset naming its model file), the direction for the second pass and the place of the third. */
export async function loadRoomFixture() {
  const [world, direction, hill] = await Promise.all(['world.json', 'direction.json', 'hill.json']
    .map(async (name) => JSON.parse(await readFile(join(FIXTURE_DIR, name), 'utf8'))));
  return { world, direction, hill };
}

/** world.json as PortOS would save it: each asset's size and actions from its build, no fixture-only fields. With `place`, the scene stands outdoors on it. */
export function sceneData(world, builds, { direction = null, place = null } = {}) {
  const size = place && builds[place.slug].sizeMeters;
  const data = {
    ...world,
    ...(place ? {
      room: { ...world.room, widthM: size.x, depthM: size.y, heightM: size.z, shell: place.slug, outdoors: true },
      placements: [{ slug: place.slug, position: [0, 0, 0], rotationDeg: 0 }, ...world.placements],
    } : {}),
    assets: [...world.assets, ...(place ? [place] : [])].map(({ model: _model, ...asset }) => ({
      ...asset, sizeMeters: builds[asset.slug].sizeMeters, actions: builds[asset.slug].actions,
    })),
    ...(direction ? { direction } : {}),
  };
  return worldSceneSchema.parse(data);
}

const frameBefore = (t, fps) => Math.ceil(t * fps - 1e-9) - 1;
const frameAfter = (t, fps) => Math.floor(t * fps + 1e-9) + 1;

/**
 * The moments the verdict reads: `{ frames, cuts, marks }`. `shots` are the
 * described shots; the cuts are those that fall while the reader holds the book.
 */
export function sampleFrames(data, shots, fps = WORLD_SCENE_FPS) {
  const { beats, end } = planBeats(data);
  const pick = beats.find((beat) => beat.kind === 'pick_up');
  const place = beats.find((beat) => beat.kind === 'place_on');
  const read = beats.find((beat) => beat.kind === 'read');
  const walks = beats.filter((beat) => beat.kind === 'walk_to');
  const pickMid = (pick.start + pick.end) / 2;
  const placeMid = (place.start + place.end) / 2;
  const cuts = shots.map((shot) => Math.round(shot.start * fps)).filter((frame) => frame / fps > pickMid && frame / fps < placeMid);
  const last = Math.ceil(end * fps - 1e-9) - 1;
  const marks = {
    start: 0, beforePickup: frameBefore(pickMid, fps), afterPickup: frameAfter(pickMid, fps),
    ...Object.fromEntries(walks.map((walk) => [`at_${walk.anchor}`, frameAfter(walk.end, fps)])),
    reading: Math.round(((read.start + read.end) / 2) * fps),
    beforeRelease: frameBefore(placeMid, fps), afterRelease: frameAfter(placeMid, fps), last,
  };
  const frames = [...new Set([...Object.values(marks), ...cuts.flatMap((cut) => [cut - 1, cut])])].sort((a, b) => a - b);
  return { frames, cuts, marks, pickMid, placeMid };
}

const distance = (a, b, axes = 3) => Math.hypot(...Array.from({ length: axes }, (_, i) => a[i] - b[i]));

/** Blender's XYZ Euler (degrees) as a rotation matrix: Rz · Ry · Rx. */
function eulerMatrix([x, y, z]) {
  const [cx, sx, cy, sy, cz, sz] = [x, y, z].flatMap((deg) => [Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)]);
  return [
    [cz * cy, cz * sy * sx - sz * cx, cz * sy * cx + sz * sx],
    [sz * cy, sz * sy * sx + cz * cx, sz * sy * cx - cz * sx],
    [-sy, cy * sx, cy * cx],
  ];
}

/** The angle (degrees) between two XYZ Euler rotations, whatever angles each is written with. */
export function turnBetween(a, b) {
  const ma = eulerMatrix(a);
  const mb = eulerMatrix(b);
  let trace = 0;
  for (let i = 0; i < 3; i += 1) for (let k = 0; k < 3; k += 1) trace += ma[k][i] * mb[k][i];
  return (Math.acos(Math.max(-1, Math.min(1, (trace - 1) / 2))) * 180) / Math.PI;
}

const headingApart = (a, b) => Math.abs((((a - b) % 360) + 540) % 360 - 180);

/** How far apart two probe samples of one frame are: `{ meters, degrees }` over every position, the book in the hand and each heading. */
export function samplesApart(a, b) {
  const slugs = [...new Set([...Object.keys(a.roots), ...Object.keys(b.roots)])];
  const missing = slugs.some((slug) => !a.roots[slug] || !b.roots[slug]);
  if (missing) return { meters: Infinity, degrees: Infinity };
  return {
    meters: Math.max(distance(a.pages, b.pages), distance(a.hand, b.hand), distance(a.handCenter, b.handCenter),
      distance(a.pagesInHand.location, b.pagesInHand.location), ...slugs.map((slug) => distance(a.roots[slug].location, b.roots[slug].location))),
    degrees: Math.max(turnBetween(a.pagesInHand.rotationDeg, b.pagesInHand.rotationDeg),
      ...slugs.map((slug) => headingApart(a.roots[slug].headingDeg, b.roots[slug].headingDeg))),
  };
}

/** Each frame's sample from the shot that owns it (the probe also records the frames other shots own). */
export function ownSamples(samples, shots, fps = WORLD_SCENE_FPS) {
  const owner = (frame) => shots.find((shot) => frame >= Math.round(shot.start * fps) && frame < Math.round(shot.end * fps))?.id;
  return new Map(samples.filter((sample) => sample.shot === owner(sample.frame)).map((sample) => [sample.frame, sample]));
}

/**
 * The book and reader checks for one rendered pass: `[{ id, ok, detail }]`.
 * `own` maps a frame to its sample (ownSamples). `alone` lists each shot that
 * follows a cut, rendered in a process of its own: `{ shot, samples }` with
 * `samples` mapping a frame to its sample there. Every sampled frame in such a
 * shot must be in both renders and agree. `ground` says how high the ground is
 * at a spot, which world.json's heights are measured from.
 */
export function judgeChoreography(data, moments, own, alone = [], { fps = WORLD_SCENE_FPS, ground = levelGround } = {}) {
  const checks = [];
  const check = (id, ok, detail) => checks.push({ id, ok: Boolean(ok), detail });
  const anchors = new Map(data.anchors.map((anchor) => [anchor.id, anchor]));
  const missing = moments.frames.filter((frame) => !own.has(frame));
  check('frames-sampled', missing.length === 0, missing.length ? `no sample for frames ${missing.join(', ')}` : `${moments.frames.length} frames`);
  const resting = (frame, anchorId) => {
    const sample = own.get(frame);
    const anchor = anchors.get(anchorId).position;
    if (!sample) return { ok: false, detail: `frame ${frame} not sampled` };
    const off = distance(sample.pages, anchor, 2);
    const above = sample.pages[2] - anchor[2] - ground(anchor);
    return { ok: off <= PLACE_TOLERANCE_M && above > 0 && above <= 0.05, detail: `frame ${frame}: ${off.toFixed(4)} m from ${anchorId}, ${above.toFixed(4)} m above it` };
  };
  const held = (frame) => {
    const sample = own.get(frame);
    if (!sample) return { ok: false, detail: `frame ${frame} not sampled` };
    const off = distance(sample.pages, sample.handCenter);
    return { ok: off <= HAND_TOLERANCE_M, detail: `frame ${frame}: pages ${off.toFixed(4)} m from the hand` };
  };
  for (const frame of moments.frames) {
    const t = frame / fps;
    const result = t < moments.pickMid ? resting(frame, 'book_slot_1') : t < moments.placeMid ? held(frame) : resting(frame, 'desk_surface');
    const phase = t < moments.pickMid ? 'book-on-shelf' : t < moments.placeMid ? 'book-in-hand' : 'book-on-desk';
    check(`${phase}@${frame}`, result.ok, result.detail);
  }
  for (const walk of planBeats(data).beats.filter((beat) => beat.kind === 'walk_to')) {
    const frame = moments.marks[`at_${walk.anchor}`];
    const sample = own.get(frame);
    const off = sample ? distance(sample.roots[walk.actor].location, anchors.get(walk.anchor).position, 2) : Infinity;
    check(`reader-at-${walk.anchor}`, off <= PLACE_TOLERANCE_M, `frame ${frame}: ${off.toFixed(4)} m from the anchor`);
  }
  for (const slug of ['reader', 'desk']) {
    const off = Math.max(0, ...[...own.values()].map(({ roots }) => (roots[slug] ? Math.abs(roots[slug].location[2] - ground(roots[slug].location)) : Infinity)));
    check(`${slug}-on-the-ground`, off <= PLACE_TOLERANCE_M, `at most ${off.toFixed(4)} m off it`);
  }
  for (const cut of moments.cuts) {
    const before = own.get(cut - 1);
    const after = own.get(cut);
    if (!before || !after) { check(`cut@${cut}`, false, 'a frame either side of the cut is missing'); continue; }
    // In the hand, the book moves and turns only as far as the hand does in one frame.
    const moved = distance(before.pagesInHand.location, after.pagesInHand.location);
    const turned = turnBetween(before.pagesInHand.rotationDeg, after.pagesInHand.rotationDeg);
    check(`cut@${cut}`, before.shot !== after.shot && moved <= HAND_TOLERANCE_M && turned <= CUT_TURN_DEG,
      `${before.shot} → ${after.shot}: the book moved ${moved.toFixed(4)} m and turned ${turned.toFixed(2)}° in the hand`);
  }
  const followers = moments.cuts.length;
  check('alone-rendered', alone.length === followers, `${alone.length} of the ${followers} shots after a cut rendered on their own`);
  for (const { shot, samples } of alone) {
    const first = Math.round(shot.start * fps);
    const end = Math.round(shot.end * fps);
    const frames = moments.frames.filter((frame) => frame >= first && frame < end);
    check(`alone-${shot.id}-sampled`, frames.length > 0 && frames.includes(first), `${frames.length} sampled frames, the cut ${frames.includes(first) ? '' : 'not '}among them`);
    for (const frame of frames) {
      const a = own.get(frame);
      const b = samples.get(frame);
      if (!a || !b) { check(`same-alone@${frame}`, false, `${shot.id}: no sample ${a ? 'rendered on its own' : 'in sequence'}`); continue; }
      const apart = samplesApart(a, b);
      check(`same-alone@${frame}`, apart.meters <= SAME_FRAME_TOLERANCE_M && apart.degrees <= SAME_FRAME_TOLERANCE_DEG,
        `${shot.id} rendered on its own differs by ${apart.meters.toExponential(2)} m and ${apart.degrees.toExponential(2)}°`);
    }
  }
  return checks;
}

const lightKey = (sample) => JSON.stringify(sample.lights.map(({ name, type, energy, color }) => [name, type, energy, color]));

/** What the direction pass must change against the plain pass, and what it must keep (the cast and props): `[{ id, ok, detail }]`. */
export function judgeDirection(direction, directedShots, plain, directed) {
  const checks = [];
  const check = (id, ok, detail) => checks.push({ id, ok: Boolean(ok), detail });
  const wanted = direction.shots.map((shot) => shot.id);
  check('directed-shots', JSON.stringify(directedShots.map((shot) => shot.id)) === JSON.stringify(wanted), `shots ${directedShots.map((shot) => shot.id).join(', ')}`);
  const frames = [...plain.keys()].filter((frame) => directed.has(frame));
  const relit = frames.filter((frame) => lightKey(plain.get(frame)) !== lightKey(directed.get(frame)));
  const practicals = directed.size ? directed.values().next().value.lights.filter((light) => light.type === 'POINT').length : 0;
  check('direction-lighting', frames.length > 0 && relit.length === frames.length && practicals >= (direction.lighting.practicals?.length ?? 0),
    `${relit.length} of ${frames.length} frames lit differently, ${practicals} point lights`);
  const reframed = frames.filter((frame) => {
    const a = plain.get(frame).camera;
    const b = directed.get(frame).camera;
    return distance(a.location, b.location) > 0.05 || Math.abs(a.lens - b.lens) > 0.5;
  });
  check('direction-camera', reframed.length > 0, `${reframed.length} of ${frames.length} frames framed differently`);
  const moved = frames.filter((frame) => {
    const apart = samplesApart(plain.get(frame), directed.get(frame));
    return apart.meters > SAME_FRAME_TOLERANCE_M || apart.degrees > SAME_FRAME_TOLERANCE_DEG;
  });
  check('direction-keeps-choreography', frames.length > 0 && moved.length === 0,
    moved.length ? `the cast or props differ at frames ${moved.join(', ')}` : `the cast and props match at ${frames.length} frames`);
  return checks;
}

const serverRequire = createRequire(new URL('../server/package.json', import.meta.url));

/** `{ mean, stdev }` of a still's grey levels, and the mean absolute difference from another (0-255). */
export async function stillStats(path, otherPath = null) {
  const sharp = serverRequire('sharp');
  const grey = async (file) => sharp(file).greyscale().raw().toBuffer({ resolveWithObject: true });
  const { data } = await grey(path);
  const mean = data.reduce((sum, value) => sum + value, 0) / data.length;
  const stdev = Math.sqrt(data.reduce((sum, value) => sum + (value - mean) ** 2, 0) / data.length);
  if (!otherPath) return { mean, stdev };
  const other = (await grey(otherPath)).data;
  const diff = other.length === data.length ? data.reduce((sum, value, i) => sum + Math.abs(value - other[i]), 0) / data.length : Infinity;
  return { mean, stdev, diff };
}

const stillName = (frame, fps) => `t${String(Math.round((frame / fps) * 1000)).padStart(9, '0')}.png`;

async function readSamples(path) {
  const text = await readFile(path, 'utf8').catch((error) => (error.code === 'ENOENT' ? '' : Promise.reject(error)));
  return text.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

/**
 * Run the acceptance into `options.out` (which must not exist yet). `buildModel`
 * and `runDriver` are the Blender model and film drivers; tests replace them.
 */
export async function runRoomAcceptance(options, { buildModel = runBlenderModelDriver, runDriver = runBlenderDriver } = {}) {
  const out = resolve(options.out);
  // Refuse reuse so an earlier run cannot pass as this one's evidence.
  await mkdir(out, { recursive: false });
  const fps = WORLD_SCENE_FPS;
  const tool = { executable: resolve(options.executable), worker: (request) => runTrustedLocalWorker({ ...request, workspaceRoot: join(out, 'workers') }) };
  const evidence = { script: 'world-builder-room-acceptance', startedAt: new Date().toISOString(), engine: options.engine,
    size: `${options.width}x${options.height}`, samples: options.samples, models: {}, passes: {}, checks: [], accepted: false };
  const check = (id, ok, detail) => evidence.checks.push({ id, ok: Boolean(ok), detail });
  try {
    // Fingerprint the executable; never record a machine-local path.
    evidence.executableHash = sha(await readFile(options.executable));
    const { world, direction, hill } = await loadRoomFixture();

    const builds = {};
    for (const asset of [...world.assets, hill]) {
      const base = join(out, 'models', asset.slug);
      await mkdir(join(base, 'src'), { recursive: true });
      await mkdir(join(base, 'out'), { recursive: true });
      await copyFile(join(FIXTURE_DIR, asset.model), join(base, 'src', 'model.py'));
      for (const name of SHARED_MODEL_FILES) await copyFile(join(FIXTURE_DIR, name), join(base, 'src', name));
      const collector = collectBlenderModelFacts();
      const started = Date.now();
      const result = await buildModel({ tool, job: { mode: 'build', workspace: base, src: join(base, 'src'), out: join(base, 'out'), quality: 'draft', sweepSeconds: 120 },
        onEvent: (event) => collector.add(event) });
      const report = buildBlenderModelReport(collector.facts(), { modelId: asset.slug, buildId: 'acceptance', quality: 'draft',
        startedAt: new Date(started).toISOString(), finishedAt: new Date().toISOString(), srcHash: '', glbBytes: 1, bake: null });
      const declared = (report.describe?.actions || []).map((action) => action.id);
      const played = (report.checks?.motion?.actions || []).filter((action) => !action.error && !action.unmet?.length).map((action) => action.id);
      const glb = await readFile(join(base, 'out', 'model.glb')).catch(() => null);
      builds[asset.slug] = { sizeMeters: report.describe?.sizeMeters, actions: played, glb };
      evidence.models[asset.slug] = { ok: result.ok, publishable: report.publishable, actions: played, glbSha256: glb ? sha(glb) : null,
        findings: (report.findings || []).filter((finding) => finding.severity !== 'note').map((finding) => finding.code), seconds: (Date.now() - started) / 1000 };
      check(`model-${asset.slug}`, result.ok && report.publishable && glb && declared.every((id) => played.includes(id)),
        result.ok ? `publishable ${report.publishable}, actions ${played.join(', ') || 'none'} of ${declared.join(', ') || 'none'}` : `build failed: ${result.error}`);
      console.log(`${result.ok && report.publishable ? '✅' : '❌'} model ${asset.slug} ${result.ok ? 'built' : 'failed'} in ${evidence.models[asset.slug].seconds.toFixed(1)}s`);
    }
    if (evidence.checks.some((entry) => !entry.ok)) throw new Error('A fixture model did not build publishable');

    const song = { durationSec: Math.ceil(planBeats(sceneData(world, builds)).end + 1) };
    const passes = {};
    for (const [label, setup, ground] of [['plain', {}], ['directed', { direction }], ['outdoors', { place: hill }, hillGround]]) {
      const data = sceneData(world, builds, setup);
      const errors = checkSceneLayout(data).filter((finding) => finding.severity === 'error');
      check(`${label}-layout`, errors.length === 0, errors.map((finding) => finding.message).join(' ') || 'layout, beats and direction pass');
      const film = join(out, label);
      const src = join(film, 'src');
      // The starter as a scene film gets it, its film.py behind the probe.
      for (const path of await starterFiles('world')) {
        const target = join(src, path === 'film.py' ? 'scene_film.py' : path);
        await mkdir(dirname(target), { recursive: true });
        await copyFile(starterSourcePath(path, 'world'), target);
      }
      await copyFile(join(FIXTURE_DIR, 'probe_film.py'), join(src, 'film.py'));
      await mkdir(join(src, 'models'), { recursive: true });
      for (const asset of data.assets) await writeFile(join(src, 'models', `${asset.slug}.glb`), builds[asset.slug].glb);
      await writeFile(join(src, 'world.json'), `${JSON.stringify(data, null, 2)}\n`);
      const job = (extra) => ({ workspace: film, src, out: join(film, 'renders'), engine: options.engine, width: options.width, height: options.height,
        fps, samples: options.samples, ...extra });
      const described = await runDriver({ tool, job: job({ mode: 'describe', options: {} }), song });
      const shots = described.manifest?.shots || [];
      check(`${label}-describe`, described.ok && shots.length > 1, described.ok ? `${shots.length} shots` : `describe failed: ${described.error}`);
      if (!described.ok || shots.length < 2) throw new Error(`The ${label} scene did not describe its shots`);
      const moments = sampleFrames(data, shots, fps);
      const sequential = await runDriver({ tool, job: job({ mode: 'render', quality: 'still', shots, frames: moments.frames, options: { probe: 'sequential' } }), song });
      check(`${label}-render`, sequential.ok, sequential.ok ? `${shots.length} shots × ${moments.frames.length} frames` : `render failed: ${sequential.error}`);
      // Each shot after a cut, rendered in a process that built no shot before it.
      const after = shots.filter((shot) => moments.cuts.includes(Math.round(shot.start * fps)));
      for (const shot of after) {
        const alone = await runDriver({ tool, job: job({ mode: 'render', quality: 'still', shots: [shot], frames: moments.frames,
          out: join(film, 'alone', shot.id), options: { probe: `alone-${shot.id}` } }), song });
        check(`${label}-render-${shot.id}-alone`, alone.ok, alone.ok ? 'rendered on its own' : `render failed: ${alone.error}`);
      }
      const own = ownSamples(await readSamples(join(film, 'renders', 'probe-sequential.jsonl')), shots, fps);
      const alone = [];
      for (const shot of after) {
        alone.push({ shot, samples: ownSamples(await readSamples(join(film, 'alone', shot.id, `probe-alone-${shot.id}.jsonl`)), shots, fps) });
      }
      for (const entry of judgeChoreography(data, moments, own, alone, { fps, ground })) check(`${label}-${entry.id}`, entry.ok, entry.detail);
      const land = [...own.values()].map((sample) => sample.landM);
      check(`${label}-land`, land.every((reach) => (setup.place ? reach > 1000 : reach === null)), `land out to ${land[0] ?? 'the walls'} m`);
      passes[label] = { data, shots, moments, own };
      evidence.passes[label] = { shots: shots.map(({ id, start, end }) => ({ id, start, end })), cuts: moments.cuts, marks: moments.marks,
        samples: Object.fromEntries([...own].map(([frame, sample]) => [frame, { shot: sample.shot, pages: sample.pages, handCenter: sample.handCenter,
          pagesInHand: sample.pagesInHand, reader: sample.roots.reader, camera: sample.camera, lights: sample.lights.length }])) };
      console.log(`✅ ${label} pass rendered (${shots.length} shots, cuts at frames ${moments.cuts.join(', ') || 'none'})`);
    }

    for (const entry of judgeDirection(direction, passes.directed.shots, passes.plain.own, passes.directed.own)) check(entry.id, entry.ok, entry.detail);
    const stills = [];
    for (const frame of passes.plain.moments.frames.filter((f) => passes.directed.own.has(f) && passes.plain.own.has(f))) {
      const path = (label) => join(out, label, 'renders', passes[label].own.get(frame).shot, 'stills', stillName(frame, fps));
      const stats = await stillStats(path('directed'), path('plain')).catch(() => null);
      stills.push({ frame, ...stats });
      check(`stills@${frame}`, stats && stats.stdev > 2 && stats.diff > 1, stats
        ? `directed still contrast ${stats.stdev.toFixed(1)}, ${stats.diff.toFixed(1)} grey levels from the plain one` : 'a still is missing');
    }
    evidence.stills = stills;

    const manifest = worldManifest({ name: world.title }, passes.directed.data,
      new Map(world.assets.map((asset) => [asset.slug, { name: `models/${asset.slug}.glb`, sha256: sha(builds[asset.slug].glb), bytes: builds[asset.slug].glb.length }])));
    await writeFile(join(out, 'world-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    check('asset-pack-manifest', manifest.anchors.length === world.anchors.length && manifest.beats.length === world.beats.length
      && manifest.assets.every((asset) => asset.file && asset.sizeMeters), `${manifest.assets.length} assets, ${manifest.anchors.length} anchors, ${manifest.beats.length} beats`);
    evidence.accepted = evidence.checks.every((entry) => entry.ok);
  } catch (error) {
    evidence.error = error.message;
  }
  evidence.finishedAt = new Date().toISOString();
  await writeFile(join(out, 'evidence.json'), `${JSON.stringify(evidence, null, 2)}\n`, { flag: 'wx' });
  for (const entry of evidence.checks.filter((item) => !item.ok)) console.log(`❌ ${entry.id}: ${entry.detail}`);
  const log = evidence.accepted ? console.log : console.error;
  log(`${evidence.accepted ? '✅' : '❌'} Room-and-book acceptance ${evidence.accepted ? 'passed' : 'failed'}${evidence.error ? `: ${evidence.error}` : ''}; evidence.json written`);
  return evidence;
}

if (isDirectlyInvoked(import.meta.url)) {
  try {
    const options = parseRoomAcceptanceArgs(process.argv.slice(2));
    console.log('⚠️ Trusted local acceptance: the fixture models and the scene film run as Python with host access.');
    const evidence = await runRoomAcceptance(options);
    process.exitCode = evidence.accepted ? 0 : 1;
  } catch (error) {
    console.error(`❌ Acceptance refused: ${error.message}`);
    process.exitCode = 2;
  }
}
