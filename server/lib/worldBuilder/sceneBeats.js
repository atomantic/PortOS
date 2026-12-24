/**
 * World scene action beats (#25622): what the cast does in src/world.json, and
 * the checks a beat list must pass. Pure.
 *
 * A beat is one thing an actor (a placed cast member) or a prop does from a
 * time on the scene film's timeline: walk to an anchor, sit, lie down, stand up, pick a
 * prop up, place it at an anchor, read it, or play one of its own actions. Each
 * is played with the actions the actor's or prop's rig declares (#25622 rig
 * run); the scene kit (portos_film/actions.py) evaluates the same plan in
 * Blender at any time, so a frame never depends on the one before.
 *
 * `planBeats` mirrors `plan` in portos_film/actions.py: same durations, same
 * order, same positions. A test runs both on one scene.
 */
import { z } from '../schema/index.js';
import { LYING_DEG, TIP_SIDES } from './sceneBoxes.js';

export const sceneSlug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/);
export const sceneAnchorId = z.string().regex(/^[a-z0-9][a-z0-9_]{0,63}$/);
const actionId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,47}$/);
const repeat = z.number().int().min(1).max(200);
const seconds = z.number().finite().positive().max(120);
const start = z.number().finite().min(0).max(3600);

export const MAX_SCENE_BEATS = 200;
// Meters per second an actor walks when the beat gives no speed.
export const WALK_SPEED_MPS = 1.2;
// The shortest walk, so a turn on the spot still takes a moment.
export const MIN_WALK_SECONDS = 0.25;
export const BEAT_DEFAULT_SECONDS = Object.freeze({ sit: 1.5, lie: 2, stand: 1.5, pick_up: 1.2, place_on: 1.2, use: 1.0, act: 1.0, read: 4.0 });
// One repeat of an action shorter than this is a flicker, not a movement.
const MIN_REPEAT_SECONDS = 0.15;
// The rig actions each kind plays (cast actions from the rig run's contract).
export const BEAT_ACTOR_ACTIONS = Object.freeze({
  walk_to: ['walk'], sit: ['sit'], stand: ['sit'], pick_up: ['reach', 'carry'], place_on: ['reach'], read: ['carry'],
});
const DEFAULT_READ_ACTION = 'open';

export const beatSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('walk_to'), actor: sceneSlug, anchor: sceneAnchorId, start, speedMps: z.number().finite().min(0.2).max(4).optional() }).strict(),
  // Sits where it stands, or at a seat anchor (it steps there first).
  z.object({ kind: z.literal('sit'), actor: sceneSlug, anchor: sceneAnchorId.optional(), start, seconds: seconds.optional() }).strict(),
  // Lies down where it is, or on an anchor's surface, on its back unless `toward` names another side.
  z.object({ kind: z.literal('lie'), actor: sceneSlug, anchor: sceneAnchorId.optional(), toward: z.enum(TIP_SIDES).optional(), start, seconds: seconds.optional() }).strict(),
  // Gets up from a seat or from lying, where it is or at an anchor (beside the bed).
  z.object({ kind: z.literal('stand'), actor: sceneSlug, anchor: sceneAnchorId.optional(), start, seconds: seconds.optional() }).strict(),
  z.object({ kind: z.literal('pick_up'), actor: sceneSlug, prop: sceneSlug, start, seconds: seconds.optional() }).strict(),
  z.object({ kind: z.literal('place_on'), actor: sceneSlug, prop: sceneSlug, anchor: sceneAnchorId, start, seconds: seconds.optional() }).strict(),
  // Holds the prop up and plays its action (open by default) at the start, closing it again at the end.
  z.object({ kind: z.literal('read'), actor: sceneSlug, prop: sceneSlug, start, seconds: seconds.optional(), action: actionId.optional() }).strict(),
  // A prop plays one of its actions, `repeat` times within `seconds`; `reverse` plays it back (an open book closing).
  z.object({ kind: z.literal('use'), prop: sceneSlug, action: actionId, start, seconds: seconds.optional(), repeat: repeat.optional(), reverse: z.boolean().optional() }).strict(),
  // A cast member does the same, over whatever else it is doing: a fish talks while it swims.
  z.object({ kind: z.literal('act'), actor: sceneSlug, action: actionId, start, seconds: seconds.optional(), repeat: repeat.optional(), reverse: z.boolean().optional() }).strict(),
]);
export const beatsSchema = z.array(beatSchema).max(MAX_SCENE_BEATS);

const round = (n) => Math.round(n * 1e6) / 1e6;

/** Repeated actions too fast to see, as findings. They play, so only beats being written are held to it. */
export const hurriedBeats = (beats) => beats.flatMap(({ action, repeat: times, seconds: length }, index) => (
  times > 1 && length / times < MIN_REPEAT_SECONDS ? [{
    severity: 'error', code: 'BEAT_TOO_FAST', target: `beat ${index + 1}`,
    message: `Beat ${index + 1} plays ${action} ${times} times in ${length} s, too fast to see. "seconds" is all the repeats together: give it at least ${round(times * MIN_REPEAT_SECONDS)}, or fewer repeats.`,
  }] : []));

/**
 * Every beat with its `end`, in play order (by start, then list order), and
 * the findings `{ severity, code, target, message }` of the list on `data`
 * (world.json). A walk lasts its distance over its speed, from where the actor
 * stands then (its placement, or the anchor its last walk or seat ended at).
 */
export function planBeats(data) {
  const findings = [];
  const add = (code, target, message, severity = 'error') => findings.push({ severity, code, target, message });
  const assets = new Map(data.assets.map((a) => [a.slug, a]));
  const placed = new Map(data.placements.map((p) => [p.slug, p]));
  const anchors = new Map(data.anchors.map((a) => [a.id, a]));
  const actors = new Map();
  const props = new Map();
  const acts = new Map();
  const actorOf = (slug) => {
    if (!actors.has(slug)) {
      const at = placed.get(slug);
      actors.set(slug, { x: at?.position[0] ?? 0, y: at?.position[1] ?? 0, busyUntil: 0, posture: at?.tip?.deg > LYING_DEG ? 'lying' : 'standing', holding: null });
    }
    return actors.get(slug);
  };
  const propOf = (slug) => {
    if (!props.has(slug)) props.set(slug, { heldBy: null, busyUntil: 0 });
    return props.get(slug);
  };
  const actOf = (slug, action) => {
    const key = `${slug} ${action}`;
    if (!acts.has(key)) acts.set(key, { busyUntil: 0 });
    return acts.get(key);
  };
  const needAsset = (slug, type, role, index) => {
    const asset = assets.get(slug);
    if (!asset || !placed.has(slug)) { add('BEAT_UNKNOWN_ASSET', `beat ${index + 1}`, `Beat ${index + 1} names ${slug}, which is not placed in the scene.`); return null; }
    if (asset.type !== type) { add('BEAT_WRONG_ASSET', `beat ${index + 1}`, `Beat ${index + 1}: ${asset.name} is not ${role}.`); return null; }
    return asset;
  };
  const needActions = (asset, ids, index) => {
    const missing = ids.filter((id) => !(asset.actions || []).includes(id));
    if (missing.length) add('BEAT_ACTION_MISSING', `beat ${index + 1}`, `Beat ${index + 1}: ${asset.name} has no ${missing.join(', ')} action. Use one it has, or add it in Assets.`);
  };

  const order = (data.beats || []).map((beat, index) => ({ beat, index })).sort((a, b) => a.beat.start - b.beat.start || a.index - b.index);
  const planned = [];
  for (const { beat, index } of order) {
    let end = beat.start + (beat.seconds ?? BEAT_DEFAULT_SECONDS[beat.kind] ?? 0);
    const anchor = beat.anchor ? anchors.get(beat.anchor) : null;
    if (beat.anchor && !anchor) add('BEAT_UNKNOWN_ANCHOR', `beat ${index + 1}`, `Beat ${index + 1} names the anchor ${beat.anchor}, which is not in the scene.`);
    if (beat.kind === 'use' || beat.kind === 'act') {
      if (!beat.seconds) end = beat.start + BEAT_DEFAULT_SECONDS[beat.kind] * (beat.repeat ?? 1);
      const played = beat.kind === 'act' ? needAsset(beat.actor, 'character', 'a cast member', index) : needAsset(beat.prop, 'object', 'an object', index);
      if (played) {
        needActions(played, [beat.action], index);
        // An act goes on over the actor's other beats, so it only waits for itself.
        const state = beat.kind === 'act' ? actOf(beat.actor, beat.action) : propOf(beat.prop);
        if (beat.start < state.busyUntil - 1e-9) add('BEAT_OVERLAP', `beat ${index + 1}`, `Beat ${index + 1} starts before ${played.name}'s previous ${beat.kind === 'act' ? beat.action : 'beat'} ends.`);
        state.busyUntil = Math.max(state.busyUntil, end);
      }
      planned.push({ ...beat, index, end: round(end) });
      continue;
    }
    const actor = needAsset(beat.actor, 'character', 'a cast member', index);
    const prop = beat.prop ? needAsset(beat.prop, 'object', 'an object', index) : null;
    if (!actor) { planned.push({ ...beat, index, end: round(end) }); continue; }
    if (beat.kind === 'read' && prop) needActions(prop, [beat.action || DEFAULT_READ_ACTION], index);
    const state = actorOf(beat.actor);
    // Whoever has no way to sit still lies down and gets up again.
    needActions(actor, beat.kind === 'stand' && state.posture === 'lying' ? [] : BEAT_ACTOR_ACTIONS[beat.kind] || [], index);
    if (beat.start < state.busyUntil - 1e-9) add('BEAT_OVERLAP', `beat ${index + 1}`, `Beat ${index + 1} starts before ${actor.name}'s previous beat ends.`);
    // A prop is in one beat at a time for the whole of it, so a hand-over waits for the hand-off to finish.
    if (prop) {
      const reserved = propOf(beat.prop);
      if (beat.start < reserved.busyUntil - 1e-9) add('BEAT_OVERLAP', `beat ${index + 1}`, `Beat ${index + 1} starts before ${prop.name}'s previous beat ends.`);
    }
    const needPosture = (...fine) => {
      if (fine.includes(state.posture)) return;
      const is = { standing: 'standing already', seated: 'seated; add a stand beat first', lying: 'lying down; add a stand beat first' }[state.posture];
      add('BEAT_POSTURE', `beat ${index + 1}`, `Beat ${index + 1}: ${actor.name} is ${is}.`);
    };
    const goTo = (spot) => { if (spot) [state.x, state.y] = spot.position; };
    if (beat.kind === 'walk_to') {
      needPosture('standing');
      if (anchor) {
        const distance = Math.hypot(anchor.position[0] - state.x, anchor.position[1] - state.y);
        end = beat.start + Math.max(MIN_WALK_SECONDS, distance / (beat.speedMps ?? WALK_SPEED_MPS));
        goTo(anchor);
      }
    } else if (beat.kind === 'sit') {
      needPosture('standing', 'lying');
      goTo(anchor);
      state.posture = 'seated';
    } else if (beat.kind === 'lie') {
      needPosture('standing', 'seated');
      goTo(anchor);
      state.posture = 'lying';
    } else if (beat.kind === 'stand') {
      needPosture('seated', 'lying');
      goTo(anchor);
      state.posture = 'standing';
    } else if (prop) {
      const held = propOf(beat.prop);
      if (beat.kind === 'pick_up') {
        needPosture('standing');
        if (state.holding) add('BEAT_HANDS_FULL', `beat ${index + 1}`, `Beat ${index + 1}: ${actor.name} already holds ${assets.get(state.holding)?.name ?? state.holding}.`);
        else if (held.heldBy) add('BEAT_PROP_HELD', `beat ${index + 1}`, `Beat ${index + 1}: ${prop.name} is already held.`);
        else { state.holding = beat.prop; held.heldBy = beat.actor; }
      } else if (state.holding !== beat.prop) {
        add('BEAT_NOT_HOLDING', `beat ${index + 1}`, `Beat ${index + 1}: ${actor.name} is not holding ${prop.name}; add a pick_up beat first.`);
      } else if (beat.kind === 'place_on') {
        needPosture('standing');
        state.holding = null;
        held.heldBy = null;
      }
    }
    state.busyUntil = end;
    if (prop) propOf(beat.prop).busyUntil = Math.max(propOf(beat.prop).busyUntil, end);
    planned.push({ ...beat, index, end: round(end) });
  }
  return { beats: planned, findings, end: round(Math.max(0, ...planned.map((b) => b.end))) };
}
