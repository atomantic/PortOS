import { describe, expect, it, vi } from 'vitest';
import { adoptV4Snapshot, ingestV4Log } from './eidoverseWorldV4Replica.js';
import { applyV4ProjectionOperation, inventoryV4Projection } from './eidoverseWorldV4Projection.js';

const actor = 'u-aaaaaaaaaaaaaaaaaaaa';
const other = 'u-bbbbbbbbbbbbbbbbbbbb';
const name = 'portos-fixture';
const world = `sha256:${'1'.repeat(64)}`;
const key = 'portos-design-v2-city-surface';
const marker = 'portos.dev/projection';
const translated = 'portos-fixture/portos';
const recipe = { environment: { lights: [] } };
const cell = (v) => ({ v });

function snapshot(state = {}) {
  return {
    dialect: 'eidoverse-log', v: 4, requires: [], world, name, actor, you: 'fixture-cos', seq: 12,
    yourRights: { role: 'owner' },
    state: { '@world': { born: 0, c: { [`roles:${actor}`]: cell({ role: 'owner' }) } }, ...state },
  };
}

function log(replica, entries) {
  ingestV4Log(replica, { world: name, from: replica.seq + 1, entries }, vi.fn());
}

describe('Eidoverse v4 projection ownership and commit evidence', () => {
  it('adopts translated metadata only when its creator and metadata author match the enrolled actor', async () => {
    const foreign = 'portos-design-v2-foreign';
    const copied = 'portos-design-v2-copied';
    const c = { [translated]: cell({ managedBy: 'portos' }), label: cell('Same display label') };
    const replica = adoptV4Snapshot(snapshot({
      [key]: { born: 3, c }, [foreign]: { born: 4, c }, [copied]: { born: 5, c },
    }), name);
    const inspect = vi.fn(async (_verb, { id }) => ({
      born: replica.entities.get(id).born,
      derived: { madeBy: id === foreign ? other : actor },
      touched: { [translated]: { by: id === copied ? other : actor } },
    }));
    const { state, targets } = await inventoryV4Projection({ getReplica: () => replica }, recipe, inspect);
    expect([...targets.keys()]).toEqual([key]);
    expect(Object.keys(state.entities)).toEqual([key]);
  });

  it('reconciles a committed create with a lost reply from an authoritative reconnect', async () => {
    const id = 'minted-opaque-id';
    const replica = adoptV4Snapshot(snapshot(), name);
    const connection = { getReplica: () => replica };
    const args = { id: key, lib: 'eidoverse/assets/models/example.glb' };
    const request = vi.fn(async (_verb, { components }) => {
      log(replica, [{ kind: 'change', op: 'batch', body: { ops: [
        { op: 'create', id },
        ...Object.entries(components).map(([comp, value]) => ({ op: 'set', id, comp, value })),
      ] } }]);
      throw new Error('Connection closed before reply');
    });
    await expect(applyV4ProjectionOperation(connection, new Map(), { verb: 'spawn', args }, request)).rejects.toThrow('before reply');
    const land = replica.entities.get(id);
    const reconnected = adoptV4Snapshot({ ...snapshot({ [id]: {
      born: land.born, c: Object.fromEntries([...land.components].map(([component, value]) => [component, cell(value)])),
    } }), seq: replica.seq }, name);
    const { targets } = await inventoryV4Projection({ getReplica: () => reconnected }, recipe, async () => ({
      born: land.born, derived: { madeBy: actor }, touched: { [marker]: { by: actor } },
    }));
    expect(targets.get(key)?.id).toBe(id);
    expect(request).toHaveBeenCalledExactlyOnceWith('create', expect.objectContaining({
      id: '$projection', components: expect.objectContaining({ [marker]: { key } }),
    }));
  });

  it('requires an explicit grant and rejects a success reply without a matching replica change', async () => {
    const envelope = snapshot();
    delete envelope.state['@world'].c[`roles:${actor}`];
    const denied = adoptV4Snapshot(envelope, name);
    const request = vi.fn(async () => ({ seq: 12 }));
    await expect(inventoryV4Projection({ getReplica: () => denied }, recipe, request))
      .rejects.toMatchObject({ code: 'EIDOVERSE_WORLD_PROJECTION_GRANT_REQUIRED' });
    expect(request).not.toHaveBeenCalled();
    const replica = adoptV4Snapshot(snapshot(), name);
    await expect(applyV4ProjectionOperation({ getReplica: () => replica }, new Map(), {
      verb: 'terrain', args: { kind: 'flat', height: 1 },
    }, request)).rejects.toMatchObject({ code: 'EIDOVERSE_WORLD_REPLICA_INCOMPLETE' });
  });

  it('replaces a managed model in place and clears its old collider', async () => {
    const id = 'minted-opaque-id';
    const metadata = { key };
    const replica = adoptV4Snapshot(snapshot({ [id]: { born: 3, c: {
      [marker]: cell(metadata), collider: cell({ shape: 'box' }), model: cell('store/0123456789abcdef.glb'),
    } } }), name);
    const targets = new Map([[key, { id, entity: replica.entities.get(id), metadata: marker, evidenceValue: metadata }]]);
    const lib = 'store/fedcba9876543210.glb';
    const write = vi.fn(async (_verb, { requests }) => {
      log(replica, [{ kind: 'change', op: 'batch', body: { ops: requests.map(({ verb, args }) => (
        verb === 'delete' ? { op: 'delete', id, comp: args.component }
          : { op: 'set', id, comp: args.component, value: args.value }
      )) } }]);
      return { seq: replica.seq };
    });
    await applyV4ProjectionOperation({ getReplica: () => replica }, targets, {
      verb: 'spawn', args: { id: key, lib },
    }, write);
    expect(write).toHaveBeenCalledExactlyOnceWith('batch', {
      requests: expect.arrayContaining([{ verb: 'delete', args: { id, component: 'collider' } }]),
    });
    expect(replica.entities.get(id).components.get('model')).toBe(lib);
    expect(replica.entities.get(id).components.has('collider')).toBe(false);
    expect(targets.get(key).id).toBe(id);
  });

  it('rejects a gap before shaping the replica and delivers only chat for this actor', () => {
    const replica = adoptV4Snapshot(snapshot(), name);
    const onSay = vi.fn();
    expect(() => ingestV4Log(replica, { world: name, from: 14, entries: [] }, onSay)).toThrow();
    expect(replica.seq).toBe(12);
    ingestV4Log(replica, { world: name, from: 13, entries: [
      { kind: 'say', actor: other, body: { text: 'Private to someone else', to: 'u-cccccccccccccccccccc' } },
      { kind: 'say', actor: other, body: { text: 'For the resident', to: actor } },
    ] }, onSay);
    expect(onSay).toHaveBeenCalledExactlyOnceWith(14, other, 'For the resident');
  });
});
