/**
 * Postgres round-trip for the provider connection graph (#6367).
 *
 * The reconciliation POLICY is pinned without a database in
 * `server/lib/provider/providerGraphRecords.test.js`; what needs a real Postgres is the
 * part only Postgres enforces — the two partial unique indexes that keep
 * duplicate bindings out (a plain UNIQUE over a nullable `harness_id` would not,
 * because NULL never equals NULL), the `(binding_id, mode)` uniqueness, the
 * foreign keys that refuse an orphan, and the JSONB round-trip of a projection
 * snapshot.
 *
 * Runs via `npm run test:db` (→ `portos_test`) ONLY; the guards in
 * `server/lib/db.js` refuse all access to a non-test database. Skips cleanly
 * when no database is reachable.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { checkHealth, close, ensureSchema, query } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';

let dbReady = false;
let skipReason = '';
{
  const health = await checkHealth().catch((err) => ({ connected: false, error: err?.message }));
  if (!health.connected) {
    skipReason = `Postgres not reachable (${health.error || 'no connection'})`;
  } else {
    await ensureSchema().catch(() => {});
    const probe = await query(
      "SELECT EXISTS(SELECT 1 FROM information_schema.tables WHERE table_name = 'ai_route_bindings') AS ok",
    ).catch(() => ({ rows: [{ ok: false }] }));
    if (probe.rows?.[0]?.ok) dbReady = true;
    else skipReason = 'ai_route_bindings table not present';
  }
}

const runDb = requireDbOrSkip('services/provider/providerGraphStore.db.test', dbReady, skipReason);

const connection = (overrides = {}) => ({
  id: randomUUID(),
  revision: 1,
  kind: 'ollama',
  label: 'Example local daemon',
  transports: { anthropic: { baseUrl: 'http://127.0.0.1:11434' } },
  credentials: { ANTHROPIC_AUTH_TOKEN: 'example-token' },
  catalog: { state: 'known', models: ['example-model'] },
  ...overrides,
});

const binding = (connectionId, overrides = {}) => ({
  id: randomUUID(),
  revision: 1,
  connectionId,
  harnessId: 'claude',
  variantKey: 'default',
  label: 'Claude',
  enabled: true,
  selectedModels: ['example-model'],
  ...overrides,
});

const route = (bindingId, providerId, overrides = {}) => ({
  providerId,
  bindingId,
  mode: 'cli',
  modelMap: { 'example-model': 'example-model' },
  projected: { fields: {}, envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434' }, hasEnvVars: true },
  pending: null,
  pendingRevision: null,
  ...overrides,
});

describe.skipIf(!runDb)('ai_* connection graph store', () => {
  let store;

  beforeAll(async () => {
    store = await import('./providerGraphStore.js');
  });

  beforeEach(async () => {
    await query('DELETE FROM ai_route_bindings');
    await query('DELETE FROM ai_harness_bindings');
    await query('DELETE FROM ai_connections');
  });

  afterAll(async () => {
    await query('DELETE FROM ai_route_bindings').catch(() => {});
    await query('DELETE FROM ai_harness_bindings').catch(() => {});
    await query('DELETE FROM ai_connections').catch(() => {});
    await close();
  });

  it('stores an explicitly trusted custom origin and clears it only on an explicit revocation', async () => {
    const conn = connection({
      kind: 'api', definitionId: 'openai-compatible', slug: 'custom-preview', plan: 'free',
      transports: { openai: { baseUrl: 'https://gateway.example.com/v1' } },
      credentials: { apiKey: 'example-key' }, trustedEndpointOrigin: 'https://gateway.example.com',
    });
    await store.writeGraph({ connections: [conn], bindings: [], routes: [] });
    let graph = await store.readGraph();
    expect(graph.connections.find((row) => row.id === conn.id)?.trustedEndpointOrigin).toBe('https://gateway.example.com');
    const { trustedEndpointOrigin: omit, ...unrelated } = conn;
    expect(omit).toBe('https://gateway.example.com');
    await store.saveConnectionSettings({ ...unrelated, label: 'Custom preview renamed' });
    graph = await store.readGraph();
    expect(graph.connections.find((row) => row.id === conn.id)?.trustedEndpointOrigin).toBe('https://gateway.example.com');
    await store.saveConnectionSettings({ ...conn, trustedEndpointOrigin: null, credentials: {} });
    graph = await store.readGraph();
    expect(graph.connections.find((row) => row.id === conn.id)?.trustedEndpointOrigin).toBeUndefined();
  });

  it('clears revoked or absent custom trust on a full graph upsert', async () => {
    const conn = connection({
      kind: 'api', definitionId: 'openai-compatible',
      trustedEndpointOrigin: 'https://gateway.example.com',
    });
    for (const revoked of [null, undefined]) {
      await store.writeGraph({ connections: [conn], bindings: [], routes: [] });
      expect((await store.readGraph()).connections.find(row => row.id === conn.id)?.trustedEndpointOrigin).toBe(conn.trustedEndpointOrigin);
      await store.writeGraph({ connections: [{ ...conn, trustedEndpointOrigin: revoked }], bindings: [], routes: [] });
      expect((await store.readGraph()).connections.find(row => row.id === conn.id)?.trustedEndpointOrigin).toBeUndefined();
    }
  });

  it('round-trips a whole graph, JSONB snapshots included', async () => {
    const conn = connection();
    const bind = binding(conn.id);
    await store.writeGraph({ connections: [conn], bindings: [bind], routes: [route(bind.id, 'claude-ollama')] });

    const read = await store.readGraph();
    expect(read.connections[0]).toMatchObject({
      id: conn.id, kind: 'ollama', transports: conn.transports, credentials: conn.credentials, catalog: conn.catalog,
    });
    expect(read.bindings[0]).toMatchObject({ id: bind.id, connectionId: conn.id, harnessId: 'claude', enabled: true });
    expect(read.routes[0]).toMatchObject({
      providerId: 'claude-ollama', bindingId: bind.id, mode: 'cli', pending: null,
    });
    // The projection snapshot must survive verbatim — it is the value a crash
    // recovery compares the provider file against.
    expect(read.routes[0].projected).toEqual(route(bind.id, 'x').projected);
  });

  it('keeps a hand-authored alias when an unrelated repair re-upserts the route', async () => {
    const conn = connection();
    const bind = binding(conn.id);
    await store.writeGraph({ connections: [conn], bindings: [bind], routes: [route(bind.id, 'claude-ollama')] });
    // No writer remains in code; installs that hand-authored aliases while the editor existed keep them.
    await query('UPDATE ai_route_bindings SET model_alias_overrides = $1::jsonb WHERE provider_id = $2',
      [JSON.stringify({ 'hand-written': 'example-model' }), 'claude-ollama']);

    // An import, a reconciliation re-import and a binding split all carry no
    // overrides. If the conflict update took them from EXCLUDED, this would
    // silently delete a correction the user typed (#6369).
    await store.writeGraph({ connections: [], bindings: [], routes: [route(bind.id, 'claude-ollama')] });

    const read = await store.readGraph();
    expect(read.routes[0].modelAliasOverrides).toEqual({ 'hand-written': 'example-model' });
  });

  it('refuses two routes on one binding in the same mode', async () => {
    const conn = connection();
    const bind = binding(conn.id);
    await store.writeGraph({ connections: [conn], bindings: [bind], routes: [route(bind.id, 'claude-ollama')] });

    await expect(store.writeGraph({
      connections: [], bindings: [], routes: [route(bind.id, 'claude-ollama-duplicate')],
    })).rejects.toThrow(/uq_ai_route_bindings_binding_mode|duplicate key/i);
  });

  it('refuses a duplicate default binding for one harness on one connection', async () => {
    const conn = connection();
    await store.writeGraph({ connections: [conn], bindings: [binding(conn.id)], routes: [] });
    await query('INSERT INTO ai_harness_bindings (id, connection_id, harness_id, variant_key) VALUES ($1, $2, $3, $4)',
      [randomUUID(), conn.id, 'claude', 'variant:other']); // a distinct variant is fine

    await expect(query(
      'INSERT INTO ai_harness_bindings (id, connection_id, harness_id, variant_key) VALUES ($1, $2, $3, $4)',
      [randomUUID(), conn.id, 'claude', 'default'],
    )).rejects.toThrow(/uq_ai_harness_bindings_variant|duplicate key/i);
  });

  it('refuses a duplicate default API binding, which a nullable UNIQUE would allow', async () => {
    // NULL != NULL in a plain UNIQUE constraint, so without the partial index
    // an install could accumulate unlimited duplicate direct-API bindings.
    const conn = connection();
    await store.writeGraph({ connections: [conn], bindings: [], routes: [] });
    await query('INSERT INTO ai_harness_bindings (id, connection_id, harness_id, variant_key) VALUES ($1, $2, NULL, $3)',
      [randomUUID(), conn.id, 'default']);

    await expect(query(
      'INSERT INTO ai_harness_bindings (id, connection_id, harness_id, variant_key) VALUES ($1, $2, NULL, $3)',
      [randomUUID(), conn.id, 'default'],
    )).rejects.toThrow(/uq_ai_harness_bindings_api_variant|duplicate key/i);
  });

  it('refuses to delete a connection a binding still names, and allows the orphan', async () => {
    const conn = connection();
    const bind = binding(conn.id);
    await store.writeGraph({ connections: [conn], bindings: [bind], routes: [] });

    expect(await store.deleteConnection(conn.id)).toEqual({ deleted: false, reason: 'referenced-by-binding' });
    await query('DELETE FROM ai_harness_bindings WHERE id = $1', [bind.id]);
    expect(await store.deleteConnection(conn.id)).toEqual({ deleted: true });
  });

  it('folds a duplicate service: the binding moves on its freed variant key and the emptied row goes', async () => {
    // Both rows carry a `default` Claude binding, so the move must land on the
    // variant key the planner freed or the partial unique index refuses it.
    const keeper = connection();
    const twin = connection();
    const kept = binding(keeper.id);
    const moved = binding(twin.id);
    await store.writeGraph({ connections: [keeper, twin], bindings: [kept, moved], routes: [route(moved.id, 'claude-ollama')] });

    await store.mergeServiceInstances({
      keeper: { ...keeper, label: 'Ollama', catalog: { state: 'known', models: ['example-model', 'other-model'] } },
      absorbedIds: [twin.id],
      bindingMoves: [{ bindingId: moved.id, variantKey: `variant:${moved.id}` }],
    });

    const read = await store.readGraph();
    expect(read.connections.map((row) => row.id)).toEqual([keeper.id]);
    expect(read.connections[0]).toMatchObject({ label: 'Ollama', revision: 2, catalog: { models: ['example-model', 'other-model'] } });
    expect(read.bindings.find((row) => row.id === moved.id)).toMatchObject({ connectionId: keeper.id, variantKey: `variant:${moved.id}` });
    expect(read.routes[0]).toMatchObject({ providerId: 'claude-ollama', bindingId: moved.id });
  });

  it('saves the row and stages its projection, then acknowledges it', async () => {
    const conn = connection();
    const bind = binding(conn.id);
    await store.writeGraph({ connections: [conn], bindings: [bind], routes: [route(bind.id, 'claude-ollama')] });
    const owned = { fields: {}, envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:12345' }, hasEnvVars: true };

    await store.saveConnectionSettings({ ...conn, label: 'Edited' }, [{ providerId: 'claude-ollama', owned }]);
    let read = await store.readGraph();
    expect(read.connections[0]).toMatchObject({ label: 'Edited', revision: 2 });
    expect(read.routes[0].pending).toEqual(owned);
    // Staging bumps the binding revision so a concurrent link sees a stale one.
    expect(read.bindings[0].revision).toBe(2);
    expect(read.routes[0].pendingRevision).toBe(2);

    await store.acknowledgeProjection(['claude-ollama']);
    read = await store.readGraph();
    expect(read.routes[0].pending).toBeNull();
    expect(read.routes[0].projected).toEqual(owned);
  });

  it('keeps the old row and stages nothing when one projection cannot be staged', async () => {
    const conn = connection();
    const bind = binding(conn.id);
    await store.writeGraph({
      connections: [conn],
      bindings: [bind],
      routes: [route(bind.id, 'claude-ollama'), route(bind.id, 'claude-ollama-tui', { mode: 'tui' })],
    });
    const before = await store.readGraph();

    await expect(store.saveConnectionSettings({ ...conn, credentials: {} }, [
      { providerId: 'claude-ollama', owned: { fields: {}, envVars: {}, hasEnvVars: true } },
      { providerId: 'claude-ollama-tui', owned: { unstorable: 1n } },
    ])).rejects.toThrow(/BigInt/);

    expect(await store.readGraph()).toEqual(before);
  });

  it('applies a reconciliation plan atomically: remove, clone, re-snapshot, import', async () => {
    const conn = connection();
    const bind = binding(conn.id);
    await store.writeGraph({
      connections: [conn],
      bindings: [bind],
      routes: [route(bind.id, 'claude-ollama'), route(bind.id, 'claude-ollama-tui', { mode: 'tui' })],
    });

    const cloned = connection({ transports: { anthropic: { baseUrl: 'http://127.0.0.1:12345' } } });
    const importedConnection = connection({ kind: 'api', credentials: {} });
    const importedBinding = binding(importedConnection.id, { harnessId: null, label: 'Remote' });
    const moved = { fields: {}, envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:12345' }, hasEnvVars: true };

    await store.applyReconciliation({
      removals: ['claude-ollama-tui'],
      regroups: [{
        routeIds: ['claude-ollama'], bindingId: bind.id, binding: null,
        connectionAction: 'clone', connection: cloned,
      }],
      snapshots: [{ providerId: 'claude-ollama', owned: moved }],
      acknowledgements: [],
      conflicts: [],
      imports: {
        connections: [importedConnection],
        bindings: [importedBinding],
        routes: [route(importedBinding.id, 'remote-ollama', { mode: 'api' })],
      },
    });

    const read = await store.readGraph();
    expect(read.routes.map((row) => row.providerId).sort()).toEqual(['claude-ollama', 'remote-ollama']);
    expect(read.bindings.find((row) => row.id === bind.id).connectionId).toBe(cloned.id);
    expect(read.routes.find((row) => row.providerId === 'claude-ollama').projected).toEqual(moved);
    // The original connection row is kept for explicit cleanup, not deleted.
    expect(read.connections.map((row) => row.id)).toContain(conn.id);
  });

  it('rolls the whole plan back when one statement fails', async () => {
    const conn = connection();
    const bind = binding(conn.id);
    await store.writeGraph({ connections: [conn], bindings: [bind], routes: [route(bind.id, 'claude-ollama')] });

    await expect(store.applyReconciliation({
      removals: [],
      regroups: [],
      snapshots: [],
      acknowledgements: [],
      conflicts: [],
      // A binding pointing at a connection that does not exist: the FK rejects
      // it, and the route insert before it must not survive.
      imports: {
        connections: [],
        bindings: [binding(randomUUID(), { id: randomUUID() })],
        routes: [],
      },
    })).rejects.toThrow();

    const read = await store.readGraph();
    expect(read.bindings).toHaveLength(1);
  });

  describe('service-instance columns (#7563)', () => {
    it('round-trips the columns and refuses two rows on one slug', async () => {
      const conn = connection({ slug: 'ollama', definitionId: 'ollama', plan: 'local', enabled: false, credentialVia: 'env' });
      await store.writeGraph({ connections: [conn], bindings: [], routes: [] });
      const [read] = (await store.readGraph()).connections;
      expect(read).toMatchObject({ slug: 'ollama', definitionId: 'ollama', plan: 'local', enabled: false, credentialVia: 'env' });

      await expect(store.writeGraph({ connections: [connection({ slug: 'ollama' })], bindings: [], routes: [] }))
        .rejects.toThrow(/uq_ai_connections_slug|duplicate key/i);
    });

    it('reads a row written without the columns with their defaults, and backfills it exactly once', async () => {
      const conn = connection();
      await store.writeGraph({ connections: [conn], bindings: [], routes: [] });
      let [read] = (await store.readGraph()).connections;
      // A pre-#7563 row: unnamed, on the column defaults — nothing else changed.
      expect(read).toMatchObject({ slug: null, definitionId: null, plan: 'paid', enabled: true, credentialVia: 'stored', revision: 1 });
      expect(read.transports).toEqual(conn.transports);
      expect(read.credentials).toEqual(conn.credentials);
      expect(read.catalog).toEqual(conn.catalog);

      await store.applyServiceColumnBackfill([{ id: conn.id, slug: 'ollama', definitionId: 'ollama', plan: 'local' }]);
      [read] = (await store.readGraph()).connections;
      expect(read).toMatchObject({ slug: 'ollama', definitionId: 'ollama', plan: 'local', revision: 1 });
      expect(read.credentials).toEqual(conn.credentials);

      // A re-run must not rename a row that is already named.
      await store.applyServiceColumnBackfill([{ id: conn.id, slug: 'ollama-9', definitionId: 'ollama', plan: 'local' }]);
      [read] = (await store.readGraph()).connections;
      expect(read.slug).toBe('ollama');
      // And an empty table plans and creates nothing.
      await store.applyServiceColumnBackfill([]);
    });

    it('preserves the instance columns when a regroup re-upserts the row without them', async () => {
      const conn = connection({ slug: 'ollama', definitionId: 'ollama', plan: 'local', enabled: false, credentialVia: 'bootstrap' });
      await store.writeGraph({ connections: [conn], bindings: [], routes: [] });
      // What `planGraphReconciliation` hands `applyReconciliation` for an
      // in-place update: the connection-owned values and nothing about the slug.
      const { slug, definitionId, plan, enabled, credentialVia, ...bare } = conn;
      await store.writeGraph({ connections: [{ ...bare, label: 'Renamed by reconcile' }], bindings: [], routes: [] });
      const [read] = (await store.readGraph()).connections;
      expect(read).toMatchObject({ label: 'Renamed by reconcile', slug: 'ollama', definitionId: 'ollama', plan: 'local', enabled: false, credentialVia: 'bootstrap' });
    });

    it('writes plan, enabled and credential mode through the settings save, and leaves them alone when unnamed', async () => {
      const conn = connection({ slug: 'ollama', definitionId: 'ollama', plan: 'local' });
      await store.writeGraph({ connections: [conn], bindings: [], routes: [] });
      await store.saveConnectionSettings({ ...conn, plan: 'local', enabled: false, credentialVia: 'cli-login' });
      let [read] = (await store.readGraph()).connections;
      expect(read).toMatchObject({ enabled: false, credentialVia: 'cli-login', revision: 2 });
      await store.saveConnectionSettings({ ...conn, label: 'Only the label' });
      [read] = (await store.readGraph()).connections;
      expect(read).toMatchObject({ label: 'Only the label', enabled: false, credentialVia: 'cli-login', plan: 'local' });
    });
  });

  describe('batched SQL writes', () => {
    const countQueries = async (fn) => {
      const spy = vi.spyOn(pg.Client.prototype, 'query');
      try {
        const result = await fn();
        return { result, count: spy.mock.calls.length };
      } finally {
        spy.mockRestore();
      }
    };

    it('batches multi-row writeGraph in constant queries and preserves service columns on conflict', async () => {
      const connections = Array.from({ length: 4 }, (_, i) => connection({
        label: `Conn ${i}`,
        slug: `conn-${i}`,
        definitionId: 'ollama',
        plan: 'local',
        enabled: i % 2 === 0,
        credentialVia: 'env',
      }));
      const bindings = connections.flatMap((conn, i) => [
        binding(conn.id, { variantKey: `v-${i}-a`, label: `Bind ${i}a` }),
        binding(conn.id, { variantKey: `v-${i}-b`, label: `Bind ${i}b` }),
      ]);
      const routes = bindings.flatMap((bind, i) => [
        route(bind.id, `route-${i}-cli`, { mode: 'cli', pending: null }),
        route(bind.id, `route-${i}-tui`, { mode: 'tui', pending: { fields: {}, envVars: { K: `p-${i}` }, hasEnvVars: true }, pendingRevision: 1 }),
      ]);

      const first = await countQueries(() => store.writeGraph({ connections, bindings, routes }));
      expect(first.result).toEqual({ connections: 4, bindings: 8, routes: 16 });
      // BEGIN + upsertConnections + upsertBindings + upsertRoutes + COMMIT
      expect(first.count).toBe(5);

      // Re-upsert a mix of existing (with omitted service columns) + new rows with unique keys
      const { slug, definitionId, plan, enabled, credentialVia, ...bareConn0 } = connections[0];
      expect(slug).toBe('conn-0');
      const freshConn = connection({ label: 'Fresh', slug: 'conn-fresh', definitionId: 'ollama', plan: 'free' });
      const freshBind = binding(freshConn.id, { variantKey: 'fresh-v', label: 'Fresh bind' });
      const freshRoute = route(freshBind.id, 'route-fresh-cli', { mode: 'cli' });
      const second = await countQueries(() => store.writeGraph({
        connections: [
          { ...bareConn0, label: 'Updated existing' },
          freshConn,
        ],
        bindings: [
          { ...bindings[0], label: 'Updated bind' },
          freshBind,
        ],
        routes: [
          { ...routes[0], projected: { fields: {}, envVars: { K: 'updated' }, hasEnvVars: true } },
          freshRoute,
        ],
      }));
      expect(second.count).toBe(5);

      const read = await store.readGraph();
      expect(read.connections).toHaveLength(5);
      expect(read.connections.find((c) => c.id === connections[0].id)).toMatchObject({
        label: 'Updated existing',
        revision: 2,
        slug: 'conn-0',
        definitionId: 'ollama',
        plan: 'local',
        enabled: true,
        credentialVia: 'env',
      });
      expect(read.connections.find((c) => c.id === freshConn.id)).toMatchObject({
        label: 'Fresh',
        slug: 'conn-fresh',
        plan: 'free',
        revision: 1,
      });
      expect(read.bindings.find((b) => b.id === bindings[0].id)).toMatchObject({ label: 'Updated bind', revision: 2 });
      expect(read.routes.find((r) => r.providerId === routes[0].providerId).projected).toEqual({
        fields: {}, envVars: { K: 'updated' }, hasEnvVars: true,
      });
      expect(read.routes.find((r) => r.providerId === routes[1].providerId).pending).toEqual({
        fields: {}, envVars: { K: 'p-0' }, hasEnvVars: true,
      });
    });

    it('preserves sequential partial-field, alias-override, and revision semantics on duplicate keys in writeGraph', async () => {
      // Seed an existing connection with default/null service columns (revision 1)
      const existingConn = connection({ label: 'Initial' });
      const existingBind = binding(existingConn.id, { variantKey: 'v-dup', label: 'Initial bind' });
      await store.writeGraph({ connections: [existingConn], bindings: [existingBind], routes: [] });

      // Fresh connection and fresh route that do not exist in DB yet
      const freshConn = connection({ label: 'Fresh first', slug: 'fresh-chosen', definitionId: 'ollama', plan: 'local', enabled: false, credentialVia: 'env' });
      const { slug: _fs, definitionId: _fd, plan: _fp, enabled: _fe, credentialVia: _fc, ...bareFreshConn } = freshConn;
      const { slug: _es, definitionId: _ed, plan: _ep, enabled: _ee, credentialVia: _ec, ...bareExistingConn } = existingConn;
      const freshBind = binding(freshConn.id, { variantKey: 'v-fresh', label: 'Fresh bind' });

      await store.writeGraph({
        connections: [
          // Earlier upsert sets slug/plan/enabled/credentialVia; later upsert omits them
          { ...bareExistingConn, label: 'First update', slug: 'chosen-slug', definitionId: 'ollama', plan: 'local', enabled: false, credentialVia: 'env' },
          { ...bareExistingConn, label: 'Second update' },
          freshConn,
          { ...bareFreshConn, label: 'Fresh second' },
        ],
        bindings: [
          { ...existingBind, label: 'Bind pass 1' },
          { ...existingBind, label: 'Bind pass 2' },
          freshBind,
        ],
        routes: [
          // First insert carries modelAliasOverrides; second duplicate omits them
          route(freshBind.id, 'dup-route', {
            modelAliasOverrides: { 'hand-written': 'example-model' },
            projected: { fields: {}, envVars: { K: 'first' }, hasEnvVars: true },
          }),
          route(freshBind.id, 'dup-route', {
            projected: { fields: {}, envVars: { K: 'second' }, hasEnvVars: true },
          }),
        ],
      });

      const read = await store.readGraph();
      // Existing row preserves earlier upsert's service columns and bumps revision twice (1 -> 2 -> 3)
      expect(read.connections.find((c) => c.id === existingConn.id)).toMatchObject({
        label: 'Second update',
        slug: 'chosen-slug',
        definitionId: 'ollama',
        plan: 'local',
        enabled: false,
        credentialVia: 'env',
        revision: 3,
      });
      // Fresh row keeps first insert's service columns and bumps revision once on second upsert (1 -> 2)
      expect(read.connections.find((c) => c.id === freshConn.id)).toMatchObject({
        label: 'Fresh second',
        slug: 'fresh-chosen',
        definitionId: 'ollama',
        plan: 'local',
        enabled: false,
        credentialVia: 'env',
        revision: 2,
      });
      // Existing binding bumps revision once per duplicate occurrence (1 -> 2 -> 3)
      expect(read.bindings.find((b) => b.id === existingBind.id)).toMatchObject({
        label: 'Bind pass 2',
        revision: 3,
      });
      // Fresh route keeps modelAliasOverrides from the first INSERT while taking projected from the second UPDATE
      expect(read.routes.find((r) => r.providerId === 'dup-route')).toMatchObject({
        modelAliasOverrides: { 'hand-written': 'example-model' },
        projected: { fields: {}, envVars: { K: 'second' }, hasEnvVars: true },
      });
    });

    it('preserves first-nonnull-wins semantics on duplicate ids in applyServiceColumnBackfill', async () => {
      const unnamed = connection({ label: 'Unnamed dup target' });
      await store.writeGraph({ connections: [unnamed], bindings: [], routes: [] });

      await store.applyServiceColumnBackfill([
        { id: unnamed.id, slug: null, definitionId: 'ignored', plan: 'free' },
        { id: unnamed.id, slug: 'first-nonnull', definitionId: 'ollama', plan: 'local' },
        { id: unnamed.id, slug: 'second-nonnull', definitionId: 'other', plan: 'paid' },
      ]);

      const [read] = (await store.readGraph()).connections;
      expect(read).toMatchObject({
        slug: 'first-nonnull',
        definitionId: 'ollama',
        plan: 'local',
        revision: 1,
      });
    });

    it('preserves sequential revision increments on duplicate keys in mergeServiceInstances and stageProjections', async () => {
      const keeper = connection({ slug: 'keeper-dup', definitionId: 'ollama', plan: 'local' });
      const absorbed = connection({ slug: 'absorbed-dup', definitionId: 'ollama', plan: 'local' });
      const bind = binding(absorbed.id, { variantKey: 'orig' });
      const rt = route(bind.id, 'dup-stage-route', { mode: 'cli' });
      await store.writeGraph({ connections: [keeper, absorbed], bindings: [bind], routes: [rt] });

      await store.mergeServiceInstances({
        keeper,
        absorbedIds: [absorbed.id],
        bindingMoves: [
          { bindingId: bind.id, variantKey: 'variant:step-1' },
          { bindingId: bind.id, variantKey: 'variant:step-2' },
        ],
      });

      let read = await store.readGraph();
      expect(read.bindings.find((b) => b.id === bind.id)).toMatchObject({
        connectionId: keeper.id,
        variantKey: 'variant:step-2',
        revision: 3, // 1 -> 2 -> 3
      });

      await store.saveConnectionSettings({ ...keeper, label: 'Dup staged' }, [
        { providerId: rt.providerId, owned: { fields: {}, envVars: { K: 'stage-1' }, hasEnvVars: true } },
        { providerId: rt.providerId, owned: { fields: {}, envVars: { K: 'stage-2' }, hasEnvVars: true } },
      ]);

      read = await store.readGraph();
      expect(read.bindings.find((b) => b.id === bind.id).revision).toBe(5); // 3 -> 4 -> 5
      expect(read.routes.find((r) => r.providerId === rt.providerId)).toMatchObject({
        pending: { fields: {}, envVars: { K: 'stage-2' }, hasEnvVars: true },
        pendingRevision: 5,
      });
    });

    it('batches multi-row applyReconciliation across removals, regroups, snapshots, acknowledgements and imports', async () => {
      const conn = connection({ slug: 'base', definitionId: 'ollama', plan: 'local' });
      const bindA = binding(conn.id, { variantKey: 'a' });
      const bindB = binding(conn.id, { variantKey: 'b' });
      const bindC = binding(conn.id, { variantKey: 'c' });
      const ackPending1 = { fields: {}, envVars: { K: 'ack-1' }, hasEnvVars: true };
      const ackPending2 = { fields: {}, envVars: { K: 'ack-2' }, hasEnvVars: true };
      await store.writeGraph({
        connections: [conn],
        bindings: [bindA, bindB, bindC],
        routes: [
          route(bindA.id, 'rm-1', { mode: 'cli' }),
          route(bindA.id, 'rm-2', { mode: 'tui' }),
          route(bindB.id, 'split-1', { mode: 'cli' }),
          route(bindB.id, 'split-2', { mode: 'tui' }),
          route(bindC.id, 'ack-1', { mode: 'cli', pending: ackPending1, pendingRevision: 2 }),
          route(bindC.id, 'ack-2', { mode: 'tui', pending: ackPending2, pendingRevision: 2 }),
        ],
      });

      const splitConn = connection({ slug: 'split-conn', definitionId: 'ollama', plan: 'local' });
      const splitBind = binding(splitConn.id, { variantKey: 'split-v' });
      const cloneConnA = connection({ slug: 'clone-a', definitionId: 'ollama', plan: 'local' });
      const cloneConnC = connection({ slug: 'clone-c', definitionId: 'ollama', plan: 'local' });
      const impConn1 = connection({ slug: 'imp-1', definitionId: 'ollama', plan: 'paid' });
      const impConn2 = connection({ slug: 'imp-2', definitionId: 'ollama', plan: 'paid' });
      const impBind1 = binding(impConn1.id, { variantKey: 'imp-1' });
      const impBind2 = binding(impConn2.id, { variantKey: 'imp-2' });
      const snap1 = { fields: {}, envVars: { K: 'snap-1' }, hasEnvVars: true };
      const snap2 = { fields: {}, envVars: { K: 'snap-2' }, hasEnvVars: true };

      const { count } = await countQueries(() => store.applyReconciliation({
        removals: ['rm-1', 'rm-2'],
        regroups: [
          { routeIds: ['split-1', 'split-2'], bindingId: splitBind.id, binding: splitBind, connectionAction: 'create', connection: splitConn },
          { routeIds: [], bindingId: bindA.id, binding: null, connectionAction: 'clone', connection: cloneConnA },
          { routeIds: [], bindingId: bindC.id, binding: null, connectionAction: 'clone', connection: cloneConnC },
        ],
        snapshots: [
          { providerId: 'split-1', owned: snap1 },
          { providerId: 'split-2', owned: snap2 },
        ],
        acknowledgements: [{ providerId: 'ack-1' }, { providerId: 'ack-2' }],
        conflicts: [],
        imports: {
          connections: [impConn1, impConn2],
          bindings: [impBind1, impBind2],
          routes: [route(impBind1.id, 'imp-r1'), route(impBind2.id, 'imp-r2')],
        },
      }));

      // BEGIN + removals + regroup(conns, binds, routeReassign, cloneMoves) + snapshots + acks + imports(conns, binds, routes) + COMMIT
      expect(count).toBe(12);

      const read = await store.readGraph();
      expect(read.routes.map((r) => r.providerId).sort()).toEqual(['ack-1', 'ack-2', 'imp-r1', 'imp-r2', 'split-1', 'split-2']);
      expect(read.routes.find((r) => r.providerId === 'split-1')).toMatchObject({ bindingId: splitBind.id, projected: snap1 });
      expect(read.routes.find((r) => r.providerId === 'split-2')).toMatchObject({ bindingId: splitBind.id, projected: snap2 });
      expect(read.bindings.find((b) => b.id === bindA.id)).toMatchObject({ connectionId: cloneConnA.id, revision: 2 });
      expect(read.bindings.find((b) => b.id === bindC.id)).toMatchObject({ connectionId: cloneConnC.id, revision: 2 });
      expect(read.routes.find((r) => r.providerId === 'ack-1')).toMatchObject({ projected: ackPending1, pending: null, pendingRevision: null });
      expect(read.routes.find((r) => r.providerId === 'ack-2')).toMatchObject({ projected: ackPending2, pending: null, pendingRevision: null });
    });

    it('batches multi-row stageProjections in two SQL statements and bumps each binding revision once', async () => {
      const conn = connection({ slug: 'staged', definitionId: 'ollama', plan: 'local' });
      const bindings = [
        binding(conn.id, { variantKey: 'v1' }),
        binding(conn.id, { variantKey: 'v2' }),
        binding(conn.id, { variantKey: 'v3' }),
      ];
      const routes = bindings.flatMap((bind, i) => [
        route(bind.id, `stage-${i}-cli`, { mode: 'cli' }),
        route(bind.id, `stage-${i}-tui`, { mode: 'tui' }),
      ]);
      await store.writeGraph({ connections: [conn], bindings, routes });

      const projections = [
        ...routes.map((r, i) => ({ providerId: r.providerId, owned: { fields: {}, envVars: { K: `v-${i}` }, hasEnvVars: true } })),
        { providerId: 'non-existent-route', owned: { fields: {}, envVars: { K: 'missing' }, hasEnvVars: true } },
      ];

      const { count } = await countQueries(() => store.saveConnectionSettings({ ...conn, label: 'Batch Staged' }, projections));
      // BEGIN + UPDATE ai_connections + UPDATE pending + CTE(bump bindings + pending_revision) + COMMIT
      expect(count).toBe(5);

      const read = await store.readGraph();
      for (const bind of bindings) {
        expect(read.bindings.find((b) => b.id === bind.id).revision).toBe(2);
      }
      for (let i = 0; i < routes.length; i++) {
        expect(read.routes.find((r) => r.providerId === routes[i].providerId)).toMatchObject({
          pending: { fields: {}, envVars: { K: `v-${i}` }, hasEnvVars: true },
          pendingRevision: 2,
        });
      }
    });

    it('batches multi-row mergeServiceInstances in constant queries', async () => {
      const keeper = connection({ slug: 'keeper', definitionId: 'ollama', plan: 'local' });
      const absorbed = Array.from({ length: 3 }, (_, i) => connection({ slug: `dup-${i}`, definitionId: 'ollama', plan: 'local' }));
      const keptBind = binding(keeper.id, { variantKey: 'default' });
      const movedBinds = absorbed.map((c, i) => binding(c.id, { variantKey: `orig-${i}` }));
      await store.writeGraph({
        connections: [keeper, ...absorbed],
        bindings: [keptBind, ...movedBinds],
        routes: [],
      });

      const { count } = await countQueries(() => store.mergeServiceInstances({
        keeper: { ...keeper, label: 'Merged Keeper' },
        absorbedIds: absorbed.map((c) => c.id),
        bindingMoves: movedBinds.map((b, i) => ({ bindingId: b.id, variantKey: `variant:${i}` })),
      }));
      // BEGIN + upsertConnections(keeper) + batched bindingMoves + DELETE absorbed + COMMIT
      expect(count).toBe(5);

      const read = await store.readGraph();
      expect(read.connections.map((c) => c.id)).toEqual([keeper.id]);
      expect(read.connections[0]).toMatchObject({ label: 'Merged Keeper', revision: 2 });
      for (let i = 0; i < movedBinds.length; i++) {
        expect(read.bindings.find((b) => b.id === movedBinds[i].id)).toMatchObject({
          connectionId: keeper.id,
          variantKey: `variant:${i}`,
          revision: 2,
        });
      }
    });

    it('batches multi-row applyServiceColumnBackfill in one UPDATE without bumping revisions', async () => {
      const unnamed = Array.from({ length: 4 }, (_, i) => connection({ label: `Unnamed ${i}` }));
      const named = connection({ label: 'Already named', slug: 'existing-slug', definitionId: 'ollama', plan: 'local' });
      await store.writeGraph({ connections: [...unnamed, named], bindings: [], routes: [] });

      const { count } = await countQueries(() => store.applyServiceColumnBackfill([
        ...unnamed.map((c, i) => ({ id: c.id, slug: `backfill-${i}`, definitionId: 'ollama', plan: 'local' })),
        { id: named.id, slug: 'must-not-overwrite', definitionId: 'other', plan: 'free' },
      ]));
      // BEGIN + single UPDATE FROM unnest + COMMIT
      expect(count).toBe(3);

      const read = await store.readGraph();
      for (let i = 0; i < unnamed.length; i++) {
        expect(read.connections.find((c) => c.id === unnamed[i].id)).toMatchObject({
          slug: `backfill-${i}`,
          definitionId: 'ollama',
          plan: 'local',
          revision: 1,
        });
      }
      expect(read.connections.find((c) => c.id === named.id)).toMatchObject({
        slug: 'existing-slug',
        definitionId: 'ollama',
        plan: 'local',
        revision: 1,
      });
    });
  });
});
