/**
 * The room-and-book acceptance's fixture and verdicts, without Blender: the
 * fixture scene passes PortOS's checks, and the verdict refuses a book that
 * leaves the hand at a cut or differs when the next shot renders on its own.
 * Real-renderer evidence comes only from running the script against Blender.
 */
import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkSceneLayout } from '../server/lib/worldBuilder/sceneLayout.js';
import { planBeats } from '../server/lib/worldBuilder/sceneBeats.js';
import {
  hillGround, judgeChoreography, judgeDirection, loadRoomFixture, ownSamples, parseRoomAcceptanceArgs, runRoomAcceptance, sampleFrames, sceneData,
} from './world-builder-room-acceptance.js';

const FPS = 24;
// What the fixture models declare (scripts/fixtures/world-builder-room/*.py).
const BUILDS = {
  reader: { sizeMeters: { x: 0.45, y: 0.2, z: 1.7 }, actions: ['walk', 'sit', 'reach', 'carry'] },
  bookshelf: { sizeMeters: { x: 0.9, y: 0.3, z: 0.9 }, actions: [] },
  book: { sizeMeters: { x: 0.16, y: 0.23, z: 0.029 }, actions: ['open'] },
  desk: { sizeMeters: { x: 1.2, y: 0.6, z: 0.75 }, actions: [] },
  chair: { sizeMeters: { x: 0.45, y: 0.45, z: 0.9 }, actions: [] },
  hill: { sizeMeters: { x: 14, y: 12, z: 1.6 }, actions: [] },
};
// The world starter's three undirected shots over the fixture's 15 s song.
const SHOTS = [{ id: 's010', start: 0, end: 5 }, { id: 's020', start: 5, end: 10 }, { id: 's030', start: 10, end: 15 }];

async function scene({ directed = false, outdoors = false } = {}) {
  const fixture = await loadRoomFixture();
  return { fixture, data: sceneData(fixture.world, BUILDS, { direction: directed ? fixture.direction : null, place: outdoors ? fixture.hill : null }) };
}

/** A probe sample where the beats put the book: on its anchor, or in the reader's hand. */
function sample(data, moments, frame, shot) {
  const anchors = new Map(data.anchors.map((anchor) => [anchor.id, anchor.position]));
  const t = frame / FPS;
  const hand = [0.3, 0.2, 1.0];
  const pages = t < moments.pickMid ? [...anchors.get('book_slot_1').slice(0, 2), 0.912]
    : t < moments.placeMid ? [hand[0], hand[1], hand[2] - 0.0025] : [...anchors.get('desk_surface').slice(0, 2), 0.762];
  const walk = planBeats(data).beats.filter((beat) => beat.kind === 'walk_to' && beat.end <= t + 1e-9).at(-1);
  const reader = walk ? [...anchors.get(walk.anchor).slice(0, 2), 0] : [0, -0.5, 0];
  return {
    shot, t, frame, hand, handCenter: hand, pages, pagesInHand: { location: [0, 0.0145, 0], rotationDeg: [90, 0, 0] },
    roots: { reader: { location: reader, headingDeg: 0 }, desk: { location: [1, 1.2, 0], headingDeg: 0 } },
    camera: { location: [0, -5, 1.6], lens: 31 }, lights: [{ name: 'Ceiling', type: 'AREA', energy: 1680, color: [1, 1, 1] }],
  };
}

/** Every sampled frame from every shot, as the probe writes them (each shot records them all). */
function probe(data, moments, shots = SHOTS) {
  return shots.flatMap((shot) => moments.frames.map((frame) => sample(data, moments, frame, shot.id)));
}

describe('room-and-book acceptance', () => {
  it('refuses missing or malformed arguments before touching the disk', () => {
    const args = ['--executable', '/example/Blender', '--out', '/example/out'];
    expect(parseRoomAcceptanceArgs(args)).toMatchObject({ engine: 'CYCLES', width: 320, height: 180, samples: 4 });
    for (const bad of [[], ['--out', '/example/out'], [...args, '--engine', 'WORKBENCH'], [...args, '--size', '32x32'], [...args, '--samples', '0']]) {
      expect(() => parseRoomAcceptanceArgs(bad)).toThrow(/Usage/);
    }
  });

  it('lays out a scene PortOS accepts, with the anchors and beats the issue names', async () => {
    for (const setup of [{}, { directed: true }, { outdoors: true }]) {
      const { data } = await scene(setup);
      expect(checkSceneLayout(data).filter((finding) => finding.severity === 'error')).toEqual([]);
      expect(data.room.outdoors).toBe(setup.outdoors);
      expect(data.anchors.map((anchor) => anchor.id)).toEqual(['bookshelf_front', 'book_slot_1', 'desk_chair', 'desk_surface']);
      expect(planBeats(data).beats.map((beat) => beat.kind)).toEqual(['walk_to', 'pick_up', 'walk_to', 'sit', 'read', 'stand', 'place_on']);
    }
  });

  it('samples either side of the pickup, the release and every cut while the book is held', async () => {
    const { data } = await scene();
    const moments = sampleFrames(data, SHOTS, FPS);
    expect(moments.cuts).toEqual([120, 240]);
    expect(moments.frames).toEqual(expect.arrayContaining([0, 119, 120, 239, 240, moments.marks.beforePickup, moments.marks.afterPickup,
      moments.marks.beforeRelease, moments.marks.afterRelease, moments.marks.at_bookshelf_front, moments.marks.at_desk_chair]));
    expect(moments.marks.beforePickup / FPS).toBeLessThan(moments.pickMid);
    expect(moments.marks.afterPickup / FPS).toBeGreaterThan(moments.pickMid);
  });

  it('accepts a book that follows the beats, and refuses one that leaves the hand at a cut or differs on its own', async () => {
    const { data } = await scene();
    const moments = sampleFrames(data, SHOTS, FPS);
    const own = ownSamples(probe(data, moments), SHOTS, FPS);
    expect([...own.values()].every((entry) => entry.shot === SHOTS.find((shot) => entry.t >= shot.start && entry.t < shot.end).id)).toBe(true);
    const direct = ownSamples(probe(data, moments, SHOTS.slice(1)), SHOTS, FPS);
    const alone = (samples = direct) => SHOTS.slice(1).map((shot) => ({ shot, samples: new Map([...samples].filter(([, entry]) => entry.shot === shot.id)) }));
    const failures = (ownMap, aloneList) => judgeChoreography(data, moments, ownMap, aloneList).filter((check) => !check.ok).map((check) => check.id);
    const passing = judgeChoreography(data, moments, own, alone());
    expect(passing.filter((check) => !check.ok)).toEqual([]);
    expect(passing.map((check) => check.id)).toEqual(expect.arrayContaining(['cut@120', 'cut@240', 'same-alone@120', 'reader-at-desk_chair']));

    // The book left at the reader's feet once the shot after the cut is built (the bug a cut can show).
    const dropped = new Map(own);
    const atCut = dropped.get(120);
    dropped.set(120, { ...atCut, pages: [0.3, 0.2, 0.1], pagesInHand: { location: [0, 0.9, 0], rotationDeg: [0, 0, 0] } });
    expect(failures(dropped, alone())).toEqual(expect.arrayContaining(['book-in-hand@120', 'cut@120', 'same-alone@120']));

    // Flipped about its middle at the cut: every position still matches, the turn does not.
    const flipped = new Map(own);
    flipped.set(120, { ...atCut, pagesInHand: { ...atCut.pagesInHand, rotationDeg: [-90, 0, 180] } });
    expect(failures(flipped, alone())).toEqual(['cut@120', 'same-alone@120']);

    // Rendered on its own, the next shot finds the book somewhere else, or turned, or the reader facing elsewhere.
    const elsewhere = new Map(direct);
    elsewhere.set(124, { ...direct.get(124), pages: [0.31, 0.2, 0.9975] });
    expect(failures(own, alone(elsewhere))).toEqual(['same-alone@124']);
    const turned = new Map(direct);
    turned.set(124, { ...direct.get(124), pagesInHand: { ...direct.get(124).pagesInHand, rotationDeg: [90, 0, 30] } });
    expect(failures(own, alone(turned))).toEqual(['same-alone@124']);
    const facing = new Map(direct);
    facing.set(124, { ...direct.get(124), roots: { ...direct.get(124).roots, reader: { ...direct.get(124).roots.reader, headingDeg: 90 } } });
    expect(failures(own, alone(facing))).toEqual(['same-alone@124']);
    // The same heading written another way is the same heading.
    const wrapped = new Map(direct);
    wrapped.set(124, { ...direct.get(124), roots: { ...direct.get(124).roots, reader: { ...direct.get(124).roots.reader, headingDeg: 360 } } });
    expect(failures(own, alone(wrapped))).toEqual([]);

    // A shot that rendered on its own but left no probe evidence, or was never rendered alone, fails.
    const empty = failures(own, SHOTS.slice(1).map((shot) => ({ shot, samples: new Map() })));
    expect(empty).toEqual(expect.arrayContaining(['same-alone@120', 'same-alone@240']));
    expect(failures(own, [])).toEqual(['alone-rendered']);
    expect(failures(own, alone().slice(0, 1))).toEqual(['alone-rendered']);

    // Still on the shelf after the pickup, and never on the desk.
    const stuck = new Map([...own].map(([frame, entry]) => [frame, { ...entry, pages: [-1.4, 1.5, 0.912] }]));
    const stuckFailures = failures(stuck, alone());
    expect(stuckFailures).toEqual(expect.arrayContaining([`book-in-hand@${moments.marks.afterPickup}`, `book-on-desk@${moments.marks.last}`]));
  });

  it('wants everyone as high as the hill is where they stand', async () => {
    const { data } = await scene({ outdoors: true });
    const moments = sampleFrames(data, SHOTS, FPS);
    const flat = ownSamples(probe(data, moments), SHOTS, FPS);
    const failures = (own) => judgeChoreography(data, moments, own, SHOTS.slice(1).map((shot) => ({ shot, samples: own })), { ground: hillGround })
      .filter((check) => !check.ok).map((check) => check.id);
    // As if the hill were not there: feet, furniture and the book on it are all in the ground.
    expect(failures(flat)).toEqual(expect.arrayContaining(['reader-on-the-ground', 'desk-on-the-ground', 'book-on-shelf@0', `book-on-desk@${moments.marks.last}`]));
    const raised = ([x, y, z]) => [x, y, z + hillGround([x])];
    const onHill = new Map([...flat].map(([frame, entry]) => [frame, {
      ...entry, pages: raised(entry.pages), hand: raised(entry.hand), handCenter: raised(entry.handCenter),
      roots: Object.fromEntries(Object.entries(entry.roots).map(([slug, root]) => [slug, { ...root, location: raised(root.location) }])),
    }]));
    expect(failures(onHill)).toEqual([]);
  });

  it('requires the direction to relight and reframe the scene', async () => {
    const { data, fixture } = await scene({ directed: true });
    const moments = sampleFrames(data, SHOTS, FPS);
    const plain = ownSamples(probe(data, moments), SHOTS, FPS);
    const shots = fixture.direction.shots.map(({ id }) => ({ id }));
    const relit = new Map([...plain].map(([frame, entry]) => [frame, { ...entry,
      lights: [{ name: 'Key', type: 'AREA', energy: 300, color: [1, 0.8, 0.6] }, { name: 'Lamp 1 desk', type: 'POINT', energy: 60, color: [1, 0.7, 0.4] }],
      camera: { location: [1, 0.2, 1.2], lens: 40 } }]));
    expect(judgeDirection(fixture.direction, shots, plain, relit).filter((check) => !check.ok)).toEqual([]);
    const unchanged = judgeDirection(fixture.direction, shots.slice(1), plain, plain).filter((check) => !check.ok).map((check) => check.id);
    expect(unchanged).toEqual(['directed-shots', 'direction-lighting', 'direction-camera']);
    // Lighting and cameras may change; where the cast and props are may not.
    const moved = new Map(relit);
    moved.set(124, { ...relit.get(124), pages: [0.5, 0.2, 0.9975] });
    expect(judgeDirection(fixture.direction, shots, plain, moved).filter((check) => !check.ok).map((check) => check.id)).toEqual(['direction-keeps-choreography']);
  });

  it('records a failed model build as a refused verdict, without rendering the scene', async () => {
    const root = await mkdtemp(join(tmpdir(), 'room-acceptance-'));
    try {
      const options = parseRoomAcceptanceArgs(['--executable', process.execPath, '--out', join(root, 'run')]);
      let rendered = false;
      const quiet = [vi.spyOn(console, 'log').mockImplementation(() => {}), vi.spyOn(console, 'error').mockImplementation(() => {})];
      const evidence = await runRoomAcceptance(options, {
        buildModel: async () => ({ ok: false, error: 'Blender exited with code 1' }),
        runDriver: async () => { rendered = true; return { ok: true, manifest: { shots: [] } }; },
      });
      for (const spy of quiet) spy.mockRestore();
      expect(evidence.accepted).toBe(false);
      expect(evidence.error).toMatch(/did not build publishable/);
      expect(rendered).toBe(false);
      await expect(runRoomAcceptance(options)).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
