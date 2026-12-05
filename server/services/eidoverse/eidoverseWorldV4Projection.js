/** Plan and confirm v4 projection writes using world-scoped entity IDs and verified authorship. */

import { createHash } from 'node:crypto';
import { EIDOVERSE_MANAGED_PREFIX } from '../../lib/eidoverse/eidoverseWorldDesign.js';
import { ServerError } from '../../lib/errorHandler.js';
import { canonicalStringify } from '../../lib/objects.js';
import { v4Component, v4StateError } from './eidoverseWorldV4Replica.js';

const KEY = 'portos.dev/projection';
const SIGNAL = 'portos.dev/signal';
const LABEL = 'portos.dev/label';
const ROOT = '@world';
const same = (left, right) => canonicalStringify(left) === canonicalStringify(right);
const round = (value) => Number(value.toFixed(6));
const degreesToRadians = (value) => value * Math.PI / 180;
const nativeColor = (value) => /^#[a-f0-9]{6}$/i.test(value) ? Number.parseInt(value.slice(1), 16) : value;
const legacyKey = (id) => typeof id === 'string' && /^[a-z0-9-]{1,64}$/.test(id)
  && (id.startsWith(EIDOVERSE_MANAGED_PREFIX) || id.startsWith('portos-projection-'));

function projectionError(message, code = 'EIDOVERSE_WORLD_V4_PROJECTION_CONFLICT') {
  return new ServerError(message, { status: 409, code });
}

export function requireV4ProjectionOwner(replica) {
  if (v4Component(replica, ROOT, `roles:${replica.actor}`)?.role !== 'owner') {
    throw projectionError('Refresh World requires an explicit Eidoverse owner grant for the enrolled resident.',
      'EIDOVERSE_WORLD_PROJECTION_GRANT_REQUIRED');
  }
}

export function recipeForV4(recipe) {
  const { terrain, sky } = recipe.environment;
  const seed = typeof terrain.seed === 'string' ? createHash('sha256').update(terrain.seed).digest().readUInt32BE() : terrain.seed;
  return { ...recipe, environment: {
    ...recipe.environment,
    terrain: {
      ...terrain, ...(seed === undefined ? {} : { seed }),
      ...(terrain.layers ? { layers: terrain.layers.map((layer) => ({ ...layer, color: nativeColor(layer.color) })) } : {}),
    },
    sky: { ...sky, ...(sky.azimuth === undefined ? {} : { azimuth: degreesToRadians(sky.azimuth % 360) }) },
  } };
}

function legacyMotion(value) {
  if (value?.type !== 'oscillate') return value;
  const { amp, period, phase } = value;
  return { type: 'bob', amp, period, phase };
}

export function viewV4Entity(components, signal = null) {
  const transform = components.get('transform');
  const q = transform?.q || [0, 0, 0, 1];
  const light = components.get('light');
  const scale = transform?.scale || [1, 1, 1];
  const label = components.get(LABEL);
  return {
    pos: transform?.pos,
    yaw: round(Math.atan2(2 * (q[3] * q[1] + q[0] * q[2]), 1 - 2 * (q[1] ** 2 + q[0] ** 2))),
    scale: scale[0],
    lib: components.get('model'),
    parent: components.get('parent'),
    ...(light ? {
      kind: 'light', color: light.color, intensity: light.intensity, range: light.range,
      keep: light.important === true || light.keep === true, day: light.daytime !== 'full' && light.day !== false,
    } : {}),
    comp: {
      ...Object.fromEntries(['structure', 'physics'].filter((name) => components.has(name)).map((name) => [name, components.get(name)])),
      ...(components.has('motion') ? { motion: legacyMotion(components.get('motion')) } : {}),
      ...(typeof label?.name === 'string' && components.get('label') === label.name.slice(0, 80) ? { label } : {}),
      ...(signal ? { portos: signal } : {}),
    },
  };
}

export async function inventoryV4Projection(connection, recipe, request) {
  const replica = connection.getReplica();
  requireV4ProjectionOwner(replica);
  const lights = new Set(recipe.environment.lights.map(({ id }) => id));
  const targets = new Map();
  const state = { entities: Object.create(null), terrain: v4Component(replica, ROOT, 'terrain'),
    sky: v4Component(replica, ROOT, 'sky'), grass: v4Component(replica, ROOT, 'grass') ?? { clear: true } };
  for (const [id, entity] of replica.entities) {
    const components = entity.components;
    const marker = components.get(KEY);
    const translated = [...components.keys()].find((name) => name.endsWith('/portos') && components.get(name)?.managedBy === 'portos');
    const translatedLight = lights.has(id) && components.has('light');
    const key = marker?.key ?? ((translated || translatedLight) ? id : null);
    if (!legacyKey(key ?? '')) continue;
    const evidence = await request('inspect', { id });
    if (evidence.derived?.madeBy !== replica.actor || evidence.born !== entity.born
      || (marker && evidence.touched?.[KEY]?.by !== replica.actor)
      || (!marker && translated && evidence.touched?.[translated]?.by !== replica.actor)) continue;
    if (targets.has(key)) throw projectionError('More than one verified Eidoverse entity claims the same PortOS projection key.');
    targets.set(key, { id, entity, metadata: marker ? KEY : translated, evidenceValue: marker ?? components.get(translated) });
    // Carried metadata proves management but can predate PortOS's aggregate
    // disclosure rules. Never use it to populate new projection entries.
    const signal = evidence.touched?.[SIGNAL]?.by === replica.actor ? components.get(SIGNAL) : null;
    state.entities[key] = viewV4Entity(components, signal);
  }
  return { state, targets };
}

const set = (id, component, value) => ({ verb: 'set', args: { id, component, value } });
const remove = (id, component) => ({ verb: 'delete', args: { id, ...(component ? { component } : {}) } });
const transform = (args, prior) => ({
  pos: args.pos ?? prior?.pos ?? [0, 0, 0],
  q: args.yaw === undefined ? prior?.q ?? [0, 0, 0, 1] : [0, Math.sin(args.yaw / 2), 0, Math.cos(args.yaw / 2)],
  scale: args.scale === undefined ? prior?.scale ?? [1, 1, 1] : [args.scale, args.scale, args.scale],
});
const light = (args) => ({
  kind: 'point', color: args.color, intensity: args.intensity, range: args.range,
  important: args.keep === true, daytime: args.day === false ? 'full' : 'dim',
});
const create = (key, components) => ({
  verb: 'create', args: { id: '$projection', components: { ...components, [KEY]: { key } } },
});

function subset(actual, expected) {
  if (!expected || typeof expected !== 'object' || Array.isArray(expected)) return same(actual, expected);
  return Boolean(actual) && Object.entries(expected).every(([key, value]) => subset(actual[key], value));
}

function matchesComponent(name, actual, expected) {
  if (name === 'transform') {
    if (!actual) return false;
    return ['pos', 'q', 'scale'].every((field) => actual[field]?.length === expected[field]?.length
      && expected[field].every((value, index) => Math.abs(value - actual[field][index]) <= (field === 'pos' ? 0.0005 : 0.000001)));
  }
  return subset(actual, expected);
}

function componentChanges(id, type, data, components) {
  if (type === 'portos') return [set(id, SIGNAL, data)];
  if (type === 'label') {
    const native = data?.name ? [set(id, 'label', data.name.slice(0, 80))] : [];
    return data === null ? ['label', LABEL].filter((key) => components.has(key)).map((key) => remove(id, key))
      : [set(id, LABEL, data), ...native];
  }
  if (data === null) return components.has(type) ? [remove(id, type)] : [];
  const value = type === 'motion' && data.type === 'bob' ? { ...data, type: 'oscillate', axis: [0, 1, 0] } : data;
  return [set(id, type, value)];
}

function mappedRequests(operation, target, replica) {
  const { verb, args } = operation;
  const id = target?.id;
  const components = target?.entity.components;
  if (verb === 'terrain' || verb === 'sky' || verb === 'grass') {
    if (verb === 'grass' && args.clear) return v4Component(replica, ROOT, 'grass') === undefined ? [] : [remove(ROOT, 'grass')];
    return [set(ROOT, verb, args)];
  }
  if (verb === 'spawn') {
    const collider = args.collide ? { shape: args.collide === 'exact' ? 'mesh' : args.collide } : null;
    const fields = { transform: transform(args), model: args.lib, ...(collider ? { collider } : {}) };
    if (!id) return [create(args.id, fields)];
    const replacement = Object.entries(fields).map(([key, value]) => set(id, key, value));
    if (!collider && components.has('collider')) replacement.push(remove(id, 'collider'));
    return replacement;
  }
  if (verb === 'light') {
    const fields = { transform: transform(args), light: light(args) };
    return id ? Object.entries(fields).map(([key, value]) => set(id, key, value)) : [create(args.id, fields)];
  }
  if (!id) throw v4StateError();
  if (verb === 'place') return [set(id, 'transform', transform(args, components.get('transform')))];
  if (verb === 'comp') return componentChanges(id, args.type, args.data, components);
  if (verb === 'remove') {
    if ([...replica.entities.values()].some((entity) => entity.components.get('parent')?.to === id)) {
      throw projectionError('A managed Eidoverse object has attached objects. Refresh left the assembly intact.');
    }
    return [remove(id)];
  }
  throw v4StateError();
}

function confirmRequest(replica, request, result) {
  const { verb, args } = request;
  if (verb === 'create') {
    const id = result.ids?.[args.id];
    const entity = replica.entities.get(id);
    if (entity?.born !== result.seq
      || !Object.entries(args.components).every(([key, value]) => matchesComponent(key, entity.components.get(key), value))) throw v4StateError();
    return { id, entity, metadata: KEY, evidenceValue: entity.components.get(KEY) };
  }
  if (verb === 'set' && !matchesComponent(args.component, v4Component(replica, args.id, args.component), args.value)) throw v4StateError();
  if (verb === 'delete' && (args.component
    ? replica.entities.get(args.id)?.components.has(args.component) : replica.entities.has(args.id))) throw v4StateError();
  return null;
}

export async function applyV4ProjectionOperation(connection, targets, operation, request) {
  const replica = connection.getReplica();
  requireV4ProjectionOwner(replica);
  const key = operation.args.id;
  const target = targets.get(key);
  if (target && (replica.entities.get(target.id) !== target.entity
    || !same(target.evidenceValue, target.entity.components.get(target.metadata)))) throw v4StateError();
  const requests = mappedRequests(operation, target, replica);
  if (!requests.length) return;
  const result = requests.length === 1 ? await request(requests[0].verb, requests[0].args)
    : await request('batch', { requests });
  const latest = connection.getReplica();
  if (!Number.isSafeInteger(result.seq) || latest.seq < result.seq) throw v4StateError();
  for (const mapped of requests) {
    const created = confirmRequest(latest, mapped, result);
    if (created) targets.set(key, created);
  }
  if (operation.verb === 'remove') targets.delete(key);
}
