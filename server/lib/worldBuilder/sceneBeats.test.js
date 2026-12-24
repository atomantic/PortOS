import { describe, expect, it } from 'vitest';
import { beatSchema, planBeats } from './sceneBeats.js';
import { checkSceneLayout, worldSceneSchema } from './sceneLayout.js';
import { beatScene } from './__fixtures__/beatScene.js';

const codes = (data) => planBeats(data).findings.map((f) => f.code);
const withBeats = (beats, edit = (data) => data) => edit({ ...beatScene(), beats });

describe('scene beats (#25622)', () => {
  it('plays a whole reading scene: walks last their distance, the rest their default length', () => {
    const plan = planBeats(beatScene());
    expect(plan.findings).toEqual([]);
    expect(plan.beats.map((b) => [b.kind, b.end])).toEqual([
      ['walk_to', Number((Math.hypot(3, 1.4) / 1.2).toFixed(6))],
      ['pick_up', 4.2],
      ['walk_to', Number((4.5 + Math.hypot(1, 0.4) / 1.2).toFixed(6))],
      ['sit', 7],
      ['read', 11],
      ['stand', 13],
      ['walk_to', Number((13 + Math.hypot(4, 2) / 1.2).toFixed(6))],
      ['place_on', 18.2],
    ]);
    expect(plan.end).toBe(18.2);
    // The scene schema keeps the beats and each asset's actions.
    expect(worldSceneSchema.parse(beatScene()).beats).toHaveLength(8);
    expect(worldSceneSchema.parse(beatScene()).assets[0].actions).toEqual(['walk', 'sit', 'reach', 'carry']);
  });

  it('refuses beats that cannot play: overlaps, posture, hands, holding, rig actions, names', () => {
    expect(codes(withBeats([{ kind: 'walk_to', actor: 'reader', anchor: 'shelf', start: 0 }, { kind: 'sit', actor: 'reader', start: 1 }]))).toEqual(['BEAT_OVERLAP']);
    expect(codes(withBeats([{ kind: 'sit', actor: 'reader', start: 0 }, { kind: 'walk_to', actor: 'reader', anchor: 'shelf', start: 2 }]))).toEqual(['BEAT_POSTURE']);
    expect(codes(withBeats([{ kind: 'stand', actor: 'reader', start: 0 }]))).toEqual(['BEAT_POSTURE']);
    expect(codes(withBeats([{ kind: 'read', actor: 'reader', prop: 'book', start: 0 }]))).toEqual(['BEAT_NOT_HOLDING']);
    expect(codes(withBeats([{ kind: 'place_on', actor: 'reader', prop: 'book', anchor: 'shelf', start: 0 }]))).toEqual(['BEAT_NOT_HOLDING']);
    expect(codes(withBeats([
      { kind: 'pick_up', actor: 'reader', prop: 'book', start: 0 },
      { kind: 'pick_up', actor: 'reader', prop: 'chair', start: 2 },
    ]))).toEqual(['BEAT_HANDS_FULL']);
    // The chair has no rig, so it cannot be used.
    expect(codes(withBeats([{ kind: 'use', prop: 'chair', action: 'open', start: 0 }]))).toEqual(['BEAT_ACTION_MISSING']);
    expect(codes(withBeats([{ kind: 'walk_to', actor: 'reader', anchor: 'nowhere', start: 0 }]))).toEqual(['BEAT_UNKNOWN_ANCHOR']);
    expect(codes(withBeats([{ kind: 'walk_to', actor: 'book', anchor: 'shelf', start: 0 }]))).toEqual(['BEAT_WRONG_ASSET']);
    expect(codes(withBeats([{ kind: 'sit', actor: 'ghost', start: 0 }]))).toEqual(['BEAT_UNKNOWN_ASSET']);
    // An actor rigged before sitting was part of the cast contract.
    expect(codes(withBeats([{ kind: 'sit', actor: 'reader', start: 0 }], (data) => ({
      ...data, assets: data.assets.map((a) => (a.slug === 'reader' ? { ...a, actions: ['walk'] } : a)),
    })))).toEqual(['BEAT_ACTION_MISSING']);
    // A prop is in one beat at a time: a second actor cannot take it mid hand-off, nor use it mid read.
    const second = (data) => ({
      ...data,
      assets: [...data.assets, { ...data.assets[0], slug: 'friend', catalogId: 'cast-2', name: 'Friend' }],
      placements: [...data.placements, { slug: 'friend', position: [0, -1, 0], rotationDeg: 0 }],
    });
    expect(codes(withBeats([
      { kind: 'pick_up', actor: 'reader', prop: 'book', start: 0 },
      { kind: 'place_on', actor: 'reader', prop: 'book', anchor: 'shelf', start: 2, seconds: 2 },
      { kind: 'pick_up', actor: 'friend', prop: 'book', start: 2.5, seconds: 0.5 },
    ], second))).toEqual(['BEAT_OVERLAP']);
    expect(codes(withBeats([
      { kind: 'pick_up', actor: 'reader', prop: 'book', start: 0 },
      { kind: 'place_on', actor: 'reader', prop: 'book', anchor: 'shelf', start: 2, seconds: 2 },
      { kind: 'pick_up', actor: 'friend', prop: 'book', start: 4 },
    ], second))).toEqual([]);
    expect(codes(withBeats([
      { kind: 'pick_up', actor: 'reader', prop: 'book', start: 0 },
      { kind: 'read', actor: 'reader', prop: 'book', start: 2 },
      { kind: 'use', prop: 'book', action: 'open', start: 3, reverse: true },
    ]))).toEqual(['BEAT_OVERLAP']);
    // A use of the same prop may not overlap another.
    expect(codes(withBeats([
      { kind: 'use', prop: 'book', action: 'open', start: 0, seconds: 2 },
      { kind: 'use', prop: 'book', action: 'open', start: 1, reverse: true },
    ]))).toEqual(['BEAT_OVERLAP']);
  });

  it('lets a cast member play its own action over its other beats, as often as asked, and once at a time', () => {
    const swim = { kind: 'walk_to', actor: 'fish', anchor: 'shelf', start: 0 };
    const talk = { kind: 'act', actor: 'fish', action: 'talk', start: 0.5, repeat: 3 };
    const fish = (beats) => withBeats(beats, (data) => ({
      ...data,
      assets: [...data.assets, { ...data.assets[0], slug: 'fish', catalogId: 'cast-2', name: 'Fish', actions: ['walk', 'talk'] }],
      placements: [...data.placements, { slug: 'fish', position: [0, -1, 0], rotationDeg: 0 }],
    }));
    expect(planBeats(fish([swim, talk]))).toMatchObject({ findings: [], beats: [{ kind: 'walk_to' }, { kind: 'act', end: 3.5 }] });
    expect(planBeats(fish([{ ...talk, seconds: 1.2 }])).end).toBe(1.7);
    expect(codes(fish([talk, { ...talk, start: 3 }]))).toEqual(['BEAT_OVERLAP']);
    expect(codes(fish([talk, { ...talk, start: 3.5 }]))).toEqual([]);
    expect(codes(fish([{ ...talk, action: 'sing' }]))).toEqual(['BEAT_ACTION_MISSING']);
    expect(codes(fish([{ ...talk, actor: 'book', action: 'open' }]))).toEqual(['BEAT_WRONG_ASSET']);
    // It has no hands, so it cannot pick anything up.
    expect(codes(fish([{ kind: 'pick_up', actor: 'fish', prop: 'book', start: 0 }]))).toEqual(['BEAT_ACTION_MISSING']);
    expect(planBeats(withBeats([{ kind: 'use', prop: 'book', action: 'open', start: 1, repeat: 4 }])).end).toBe(5);
  });

  it('lets a cast member lie down and get up, and asks whoever lies to stand up before anything done on their feet', () => {
    const bed = (data) => ({ ...data, anchors: [...data.anchors, { id: 'bed', label: 'On the bed', position: [2, 0, 0.5], facingDeg: 0, slug: null }] });
    const lie = { kind: 'lie', actor: 'reader', anchor: 'bed', start: 0 };
    const plan = planBeats(withBeats([lie, { kind: 'stand', actor: 'reader', anchor: 'chair_seat', start: 3 }, { kind: 'walk_to', actor: 'reader', anchor: 'book_spot', start: 5 }], bed));
    // The walk starts where they got up.
    expect(plan).toMatchObject({ findings: [], beats: [{ end: 2 }, { end: 4.5 }, { end: Number((5 + Math.hypot(1, 0.4) / 1.2).toFixed(6)) }] });
    expect(codes(withBeats([lie, { kind: 'sit', actor: 'reader', start: 2 }, { ...lie, toward: 'left', start: 4 }, { kind: 'stand', actor: 'reader', start: 6 }], bed))).toEqual([]);
    for (const next of [{ kind: 'walk_to', actor: 'reader', anchor: 'shelf' }, { kind: 'pick_up', actor: 'reader', prop: 'book' }, lie]) {
      expect(codes(withBeats([lie, { ...next, start: 2 }], bed)), next.kind).toEqual(['BEAT_POSTURE']);
    }
    expect(planBeats(withBeats([lie, { kind: 'walk_to', actor: 'reader', anchor: 'shelf', start: 2 }], bed)).findings[0].message).toBe('Beat 2: Reader is lying down; add a stand beat first.');
    // One who lies there from the start gets up first; one who only leans just goes.
    const from = (deg) => (data) => ({ ...data, placements: data.placements.map((p) => (p.slug === 'reader' ? { ...p, tip: { toward: 'back', deg } } : p)) });
    const go = { kind: 'walk_to', actor: 'reader', anchor: 'shelf', start: 2 };
    expect(codes(withBeats([go], from(90)))).toEqual(['BEAT_POSTURE']);
    expect(codes(withBeats([{ kind: 'stand', actor: 'reader', start: 0 }, go], from(90)))).toEqual([]);
    expect(codes(withBeats([go], from(20)))).toEqual([]);
    // Lying down takes no action of the rig: a fish without a way to sit rolls over and back.
    const fish = (data) => ({ ...data, assets: data.assets.map((a) => (a.slug === 'reader' ? { ...a, actions: ['walk'] } : a)) });
    expect(codes(withBeats([{ kind: 'lie', actor: 'reader', toward: 'left', start: 0 }, { kind: 'stand', actor: 'reader', start: 3 }], fish))).toEqual([]);
  });

  it('plays beats in time order whatever order the list holds them in', () => {
    const shuffled = beatScene();
    shuffled.beats = [...shuffled.beats].reverse();
    expect(planBeats(shuffled).findings).toEqual([]);
    expect(planBeats(shuffled).end).toBe(planBeats(beatScene()).end);
  });

  it('is part of the layout checks, so a layout that drops an anchor a beat uses is caught', () => {
    const data = beatScene();
    expect(checkSceneLayout(data).filter((f) => f.code.startsWith('BEAT_'))).toEqual([]);
    const moved = { ...data, anchors: data.anchors.filter((a) => a.id !== 'shelf') };
    expect(checkSceneLayout(moved).filter((f) => f.code.startsWith('BEAT_')).map((f) => f.code)).toEqual(['BEAT_UNKNOWN_ANCHOR', 'BEAT_UNKNOWN_ANCHOR']);
  });

  it('takes only the kinds and fields it knows', () => {
    expect(beatSchema.safeParse({ kind: 'dance', actor: 'reader', start: 0 }).success).toBe(false);
    expect(beatSchema.safeParse({ kind: 'sit', actor: 'reader', start: 0, mood: 'sad' }).success).toBe(false);
    expect(beatSchema.safeParse({ kind: 'walk_to', actor: 'reader', anchor: 'shelf', start: -1 }).success).toBe(false);
    expect(beatSchema.safeParse({ kind: 'lie', actor: 'reader', toward: 'up', start: 0 }).success).toBe(false);
  });
});
