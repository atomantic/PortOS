import { describe, expect, it } from 'vitest';
import { autoPlace, checkSceneLayout, worldSceneSchema } from './sceneLayout.js';
import { placedBox } from './sceneBoxes.js';

const room = { widthM: 4, depthM: 3, heightM: 2.5, cameraHeightM: 1.6, fovDeg: 50, shell: null };
const asset = (slug, x, y, zz, type = 'object') => ({ slug, catalogId: `cat-${slug}`, name: slug, type, sizeMeters: { x, y, z: zz } });
const desk = asset('desk', 1.2, 0.6, 0.75);
const lamp = asset('lamp', 0.2, 0.2, 0.5);
const chair = asset('chair', 0.5, 0.5, 0.9);
const layout = (placements, extra = {}) => ({ schema: 1, title: 'Room', room, assets: [desk, lamp, chair], placements, anchors: [], ...extra });
const at = (slug, position, rotationDeg = 0, tip = undefined) => ({ slug, position, rotationDeg, ...(tip && { tip }) });
const codes = (data) => checkSceneLayout(data).map((f) => `${f.code}:${f.target}`);

describe('autoPlace', () => {
  it('places new assets on the floor in rows from the back wall without overlaps, and keeps placements already made', () => {
    const placed = autoPlace(room, [desk, lamp, chair, asset('shelf', 2.5, 0.4, 1.8)], [at('lamp', [1, -1, 0.75], 90)]);
    expect(placed.find((p) => p.slug === 'lamp')).toEqual(at('lamp', [1, -1, 0.75], 90));
    const data = layout(placed, { assets: [desk, lamp, chair, asset('shelf', 2.5, 0.4, 1.8)] });
    expect(codes(data).filter((c) => !c.startsWith('FLOATING:lamp'))).toEqual([]);
    for (const p of placed.filter((q) => q.slug !== 'lamp')) expect(p.position[2]).toBe(0);
    // The shelf did not fit beside the desk and chair, so it starts a second row nearer the front.
    expect(placed.find((p) => p.slug === 'shelf').position[1]).toBeLessThan(placed.find((p) => p.slug === 'desk').position[1]);
  });

  it('places an asset added later clear of an untouched earlier layout, and reports one that no longer fits', () => {
    const first = autoPlace(room, [desk, chair]);
    const shelf = asset('shelf', 1, 0.4, 1.8);
    const later = autoPlace(room, [desk, chair, shelf, lamp], first);
    expect(later.slice(0, 2)).toEqual(first);
    expect(codes(layout(later, { assets: [desk, chair, shelf, lamp] }))).toEqual([]);
    // A turned asset already standing at the back-left still keeps the newcomer off its footprint.
    const turned = autoPlace(room, [desk, lamp], [at('desk', [-1.3, 0.8, 0], 90)]);
    expect(codes(layout(turned, { assets: [desk, lamp] }))).toEqual([]);
    const crowded = autoPlace(room, [asset('wall', 3.3, 2.3, 1), lamp]);
    expect(codes(layout(crowded, { assets: [asset('wall', 3.3, 2.3, 1), lamp] }))).toEqual(['OUT_OF_ROOM:lamp']);
  });

  it('stands the environment shell at the center and drops placements of assets no longer in the scene', () => {
    const shell = asset('room', 4, 3, 2.5, 'place');
    expect(autoPlace({ ...room, shell: 'room' }, [shell, lamp], [at('gone', [0, 0, 0])]))
      .toEqual([at('room', [0, 0, 0]), expect.objectContaining({ slug: 'lamp' })]);
  });

  it('stands new assets together near the middle of an outdoor place, not at its far edge', () => {
    const beach = asset('beach', 60, 40, 5, 'place');
    const wide = { ...room, widthM: 60, depthM: 40, shell: 'beach' };
    const reach = (placed) => Math.max(...placed.filter((p) => p.slug !== 'beach').map((p) => Math.hypot(p.position[0], p.position[1])));
    expect(reach(autoPlace({ ...wide, outdoors: true }, [beach, desk, chair, lamp]))).toBeLessThan(9);
    expect(reach(autoPlace(wide, [beach, desk, chair, lamp]))).toBeGreaterThan(30);
  });
});

describe('checkSceneLayout', () => {
  it('passes a grounded layout with the lamp resting on the desk', () => {
    expect(codes(layout([at('desk', [0, 1, 0]), at('lamp', [0.3, 1, 0.75]), at('chair', [0, 0.2, 0])]))).toEqual([]);
  });

  it('finds unplaced, doubled and unknown placements, buried and floating assets, overlaps and assets outside the room', () => {
    const found = codes(layout([
      at('desk', [0, 1, -0.1]), at('desk', [1, 1, 0]), at('lamp', [-1.5, -1, 0.4]), at('ghost', [0, 0, 0]),
    ]));
    expect(found).toEqual(['PLACED_TWICE:desk', 'UNKNOWN_ASSET:ghost', 'NOT_PLACED:chair', 'BURIED:desk', 'FLOATING:lamp']);
    expect(codes(layout([at('desk', [0, 1, 0]), at('lamp', [1.95, -1, 0]), at('chair', [0.2, 1, 0])])))
      .toEqual(['OUT_OF_ROOM:lamp', 'OVERLAP:desk+chair']);
  });

  it('keeps the environment shell at the center, unturned', () => {
    const shell = asset('room', 4, 3, 2.5, 'place');
    const data = { ...layout([at('room', [0.5, 0, 0]), at('lamp', [0, 0, 0])], { assets: [shell, lamp] }), room: { ...room, shell: 'room' } };
    expect(codes(data)).toEqual(['SHELL_MOVED:room']);
    expect(codes({ ...data, placements: [at('room', [0, 0, 0], 360), at('lamp', [0, 0, 0])] })).toEqual([]);
  });

  it('checks the plain room\'s doors and windows: inside their wall, doors on the floor, no two overlapping, doors kept clear', () => {
    const door = { wall: 'back', kind: 'door', offsetM: 1, widthM: 0.9, heightM: 2.1, sillM: 0 };
    const window = { wall: 'left', kind: 'window', offsetM: 0, widthM: 1.2, heightM: 1, sillM: 0.9 };
    const withRoom = (openings, placements = [at('desk', [-1, 1, 0]), at('lamp', [1.5, -1, 0]), at('chair', [0, -1, 0])]) => ({
      ...layout(placements), room: { ...room, openings, ceiling: true },
    });
    expect(codes(withRoom([door, window]))).toEqual([]);
    expect(codes(withRoom([{ ...door, offsetM: 1.8 }, { ...window, heightM: 2 }, { ...door, sillM: 0.3, offsetM: 0.3, heightM: 1.5 }])))
      .toEqual(['OPENING_OUTSIDE_WALL:opening-1', 'OPENING_OUTSIDE_WALL:opening-2', 'DOOR_RAISED:opening-3']);
    expect(codes(withRoom([door, { ...window, wall: 'back', offsetM: 1.2, sillM: 1 }]))).toEqual(['OPENINGS_OVERLAP:opening-1+opening-2']);
    // The desk moved in front of the door blocks it (a warning, so the layout still saves).
    const blocked = checkSceneLayout(withRoom([door], [at('desk', [1, 1, 0]), at('lamp', [-1.5, -1, 0]), at('chair', [0, -1, 0])]));
    expect(blocked).toEqual([expect.objectContaining({ severity: 'warning', code: 'DOOR_BLOCKED', target: 'desk' })]);
    // An environment model brings its own walls: openings are not checked against it.
    const shelled = withRoom([{ ...door, offsetM: 9 }], [at('desk', [-1, 1, 0]), at('lamp', [1.5, -1, 0]), at('chair', [0, -1, 0]), at('room', [0, 0, 0])]);
    expect(codes({ ...shelled, assets: [...shelled.assets, asset('room', 4, 3, 2.5, 'place')], room: { ...shelled.room, shell: 'room' } })).toEqual([]);
  });

  it('has no walls outdoors: things may stand anywhere, partly in the ground, and only an object with nothing under it is asked about', () => {
    const fish = asset('fish', 1, 0.3, 0.4, 'character');
    const found = (placements, extra = {}, more = {}) => checkSceneLayout({ ...layout(placements, extra), room: { ...room, outdoors: true, ...more } })
      .map((f) => `${f.severity} ${f.code}:${f.target}`);
    const far = { id: 'far_rock', label: 'Far rock', position: [50, 0, 0], facingDeg: 0, slug: null };
    const door = { wall: 'back', kind: 'door', offsetM: 9, widthM: 0.9, heightM: 2.1, sillM: 0 };
    expect(found([at('desk', [80, -40, -0.3]), at('lamp', [0, 0, 0]), at('chair', [9, 9, 0])], { anchors: [far] }, { openings: [door] })).toEqual([]);
    expect(found([at('fish', [0, 0, 3])], { assets: [fish] })).toEqual([]);
    expect(found([at('desk', [0, 0, -2]), at('lamp', [4, 0, 1]), at('chair', [0, 3, 0])])).toEqual(['error BURIED:desk', 'warning FLOATING:lamp']);
    expect(found([at('desk', [0, 0, 0]), at('lamp', [-0.4, 0, 0.75]), at('chair', [0.2, 0, 0])])).toEqual(['error OVERLAP:desk+chair']);
  });

  it('turns an asset\'s footprint with its rotation', () => {
    expect(placedBox(desk, at('desk', [0, 0, 0], 90)).max.map((n) => Number(n.toFixed(3)))).toEqual([0.3, 0.6, 0.75]);
    // Turned a quarter, the desk is 0.6 wide and fits where 1.2 would cross the wall.
    expect(codes(layout([at('desk', [1.65, 0, 0], 90), at('lamp', [0, 0, 0]), at('chair', [-1, 0, 0])]))).toEqual([]);
  });

  it('takes the room something needs as it lies, leans or stands on its head', () => {
    const pole = asset('pole', 0.1, 0.2, 2);
    const size = (toward, deg, rotationDeg = 0) => {
      const { min, max } = placedBox(pole, at('pole', [0, 0, 0], rotationDeg, { toward, deg }));
      expect(min[2]).toBe(0);
      return max.map((n, i) => Number((n - min[i]).toFixed(3)));
    };
    expect(size('back', 90)).toEqual([0.1, 2, 0.2]);
    expect(size('front', 90)).toEqual([0.1, 2, 0.2]);
    expect(size('left', 90)).toEqual([2, 0.2, 0.1]);
    expect(size('back', 90, 90)).toEqual([2, 0.1, 0.2]);
    expect(size('right', 180)).toEqual([0.1, 0.2, 2]);
    expect(size('right', 30)).toEqual([1.087, 0.2, 1.782]);

    const scene = (...placements) => layout(placements, { assets: [desk, lamp, pole] });
    const [deskAt, lampAt] = [at('desk', [0, 1, 0]), at('lamp', [-1.5, 0, 0])];
    // Upright it fits this close to the wall; lying across, it goes through.
    expect(codes(scene(deskAt, lampAt, at('pole', [1.6, 0, 0])))).toEqual([]);
    expect(codes(scene(deskAt, lampAt, at('pole', [1.6, 0, 0], 0, { toward: 'left', deg: 90 })))).toEqual(['OUT_OF_ROOM:pole']);
    // What stands on something lying stands on the side of it that is up.
    const down = at('pole', [0, -0.5, 0], 90, { toward: 'back', deg: 90 });
    expect(codes(scene(deskAt, at('lamp', [0.5, -0.5, 0.2]), down))).toEqual([]);
    expect(codes(scene(deskAt, at('lamp', [0.5, -0.5, 2]), down))).toEqual(['FLOATING:lamp']);
  });

  it('knows what really passes through each other: a gap between two turned or leaning things is a gap', () => {
    const [ladder, crate, plank] = [asset('ladder', 0.5, 0.1, 2), asset('crate', 0.6, 0.6, 0.6), asset('plank', 2, 0.2, 0.1)];
    const between = (...placements) => codes({ ...layout(placements, { assets: [ladder, crate, plank] }), room: { ...room, outdoors: true } });
    const [away, off] = [at('plank', [9, 0, 0]), at('ladder', [-9, 0, 0])];
    // It leans back over the crate and clear of it, unless the crate stands right behind its foot.
    const leaning = at('ladder', [0, -0.5, 0], 0, { toward: 'back', deg: 30 });
    expect(between(away, leaning, at('crate', [0, 0, 0]))).toEqual([]);
    expect(between(away, leaning, at('crate', [0, -0.6, 0]))).toEqual(['OVERLAP:ladder+crate']);
    // Set askew, their outlines overlap from above although they stand apart.
    expect(between(off, at('plank', [0, 0, 0], 45), at('crate', [0.7, -0.4, 0]))).toEqual([]);
    expect(between(off, at('plank', [0, 0, 0], 45), at('crate', [0.6, 0.6, 0]))).toEqual(['OVERLAP:plank+crate']);
    // One fully inside another goes through it all the same.
    const inside = { ...layout([at('desk', [0, 0, 0]), at('lamp', [0, 0, 0], 30)], { assets: [desk, lamp] }), room: { ...room, outdoors: true } };
    expect(codes(inside)).toEqual(['OVERLAP:desk+lamp']);
  });

  it('checks anchors: inside the room, declared once, on a placed asset', () => {
    const anchors = [
      { id: 'desk_chair', label: 'Desk chair', position: [0, 0.5, 0], facingDeg: 180, slug: 'desk' },
      { id: 'desk_chair', label: 'Again', position: [0, 0.4, 0], facingDeg: 0, slug: null },
      { id: 'outside', label: 'Out', position: [5, 0, 0], facingDeg: 0, slug: null },
      { id: 'shelf_front', label: 'Shelf', position: [1, 0, 0], facingDeg: 0, slug: 'shelf' },
    ];
    const placements = [at('desk', [0, 1, 0]), at('lamp', [0.3, 1, 0.75]), at('chair', [0, 0.2, 0])];
    expect(codes(layout(placements, { anchors }))).toEqual(['ANCHOR_TWICE:desk_chair', 'ANCHOR_OUT_OF_ROOM:outside', 'ANCHOR_ASSET_MISSING:shelf_front']);
  });

  it('holds world.json to its schema', () => {
    expect(worldSceneSchema.safeParse(layout([at('desk', [0, 0, 0])])).success).toBe(true);
    expect(worldSceneSchema.safeParse(layout([at('Desk!', [0, 0, 0])])).success).toBe(false);
    expect(worldSceneSchema.safeParse({ ...layout([]), room: { ...room, fovDeg: 200 } }).success).toBe(false);
  });
});
