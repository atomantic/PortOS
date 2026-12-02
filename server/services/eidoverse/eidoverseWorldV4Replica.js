/** Authored state for a PortOS replica of the Eidoverse v4 world wire. */

import { ServerError } from '../../lib/errorHandler.js';

export const V4_HELLO = Object.freeze({ dialect: 'eidoverse-log', v: 4, features: [] });
const entityId = /^(?:@world|[a-z0-9-]{1,64})$/;
const componentName = /^(?:[a-z0-9.-]+\/)?[a-z][a-z0-9-]*(?:@[1-9][0-9]*)?(?::[a-z0-9-]{1,64})?$/;
const worldId = /^sha256:[a-f0-9]{64}$/;
const identity = /^u-[a-z2-7]{20}(?:[a-z2-7]{4})?$/;
const record = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function v4StateError() {
  return new ServerError('The Eidoverse v4 world view could not be verified. Refresh to reconnect.', {
    status: 503, code: 'EIDOVERSE_WORLD_REPLICA_INCOMPLETE',
  });
}

function snapshotComponents(entity) {
  if (!record(entity?.c)) throw v4StateError();
  const components = new Map();
  for (const [key, cell] of Object.entries(entity.c)) {
    if (!record(cell)) throw v4StateError();
    if (cell.redacted === true) continue;
    if (!Object.hasOwn(cell, 'v')) throw v4StateError();
    components.set(key, cell.v);
  }
  return components;
}

export function adoptV4Snapshot(message, expectedWorld, previous) {
  if (message.dialect !== V4_HELLO.dialect || message.v !== V4_HELLO.v
    || !Array.isArray(message.requires) || message.requires.length !== 0
    || !worldId.test(message.world) || message.name !== expectedWorld
    || !identity.test(message.actor) || typeof message.you !== 'string'
    || !record(message.yourRights) || message.yourRights.guest === true
    || !Number.isSafeInteger(message.seq) || message.seq < 0 || !record(message.state)
    || (previous && (message.world !== previous.world || message.actor !== previous.actor || message.seq < previous.seq))) {
    throw v4StateError();
  }
  const entities = new Map();
  for (const [id, entity] of Object.entries(message.state)) {
    if (!entityId.test(id) || !Number.isSafeInteger(entity?.born) || entity.born < 0 || entity.born > message.seq) throw v4StateError();
    entities.set(id, { born: entity.born, components: snapshotComponents(entity) });
  }
  if (!entities.has('@world')) throw v4StateError();
  return { world: message.world, name: message.name, actor: message.actor, seq: message.seq, entities };
}

function validateChange(operation) {
  if (!record(operation) || !entityId.test(operation.id)) throw v4StateError();
  const { op, id, comp } = operation;
  if (op === 'create' && id !== '@world') return;
  if (op === 'set' && validV4Component(comp) && Object.hasOwn(operation, 'value')) return;
  if (op === 'delete' && (validV4Component(comp) || (comp === undefined && id !== '@world'))) return;
  throw v4StateError();
}

function foldChange(replica, entry, seq) {
  const operations = entry.op === 'batch' ? entry.body.ops : [{ ...entry.body, op: entry.op }];
  if (!Array.isArray(operations)) throw v4StateError();
  for (const operation of operations) validateChange(operation);
  for (const { op, id, comp, value } of operations) {
    const entity = replica.entities.get(id);
    if (op === 'create' && !entity) replica.entities.set(id, { born: seq, components: new Map() });
    if (op === 'set') entity?.components.set(comp, value);
    if (op === 'delete') {
      if (comp === undefined) replica.entities.delete(id);
      else entity?.components.delete(comp);
    }
  }
}

export function ingestV4Log(replica, message, onSay) {
  // Live batches are scoped by the joined directory name. The runtime
  // removes the stored chain fields from each entry on this wire.
  if (!replica || message.world !== replica.name || message.from !== replica.seq + 1 || !Array.isArray(message.entries)) {
    throw v4StateError();
  }
  for (const entry of message.entries) {
    const seq = replica.seq + 1;
    if (!record(entry?.body) || (entry.world !== undefined && entry.world !== replica.world)) throw v4StateError();
    if (entry.kind === 'change') foldChange(replica, entry, seq);
    else if (entry.kind === 'say') {
      if (!entry.body.to || entry.body.to === replica.actor || entry.actor === replica.actor) onSay(seq, entry.actor, entry.body.text);
    }
    else if (entry.kind !== 'request' && entry.kind !== 'physics') throw v4StateError();
    replica.seq = seq;
  }
}

export function v4Component(replica, id, component) {
  return replica.entities.get(id)?.components.get(component);
}

function validV4Component(value) {
  return typeof value === 'string' && componentName.test(value);
}
