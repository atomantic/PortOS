import { query, withTransaction } from '../../lib/db.js';
import { toPgJson } from '../../lib/pgJson.js';
import { createGraphReadCache } from '../../lib/provider/graphReadCache.js';

/**
 * Postgres adapter for the provider connection graph — `ai_connections`,
 * `ai_harness_bindings`, `ai_route_bindings` (#6367).
 *
 * Storage: `db-primary` — machine-local, never federated: rows name this host's endpoints,
 * credentials and execution environment (no `sync_sequence`, tombstones or schema-version
 * entry; hard deletes refused while referenced). db-primary because the uniqueness rules are
 * graph integrity constraints JSON files cannot hold; `data/providers.json` stays the fully
 * materialized execution contract, so a downgrade runs with these tables idle.
 *
 * This module is only row I/O and revision checks. The projection engine, the
 * reconciliation policy and the serialization against legacy provider writes
 * all live in `providerGraph.js`; the pure planning lives in
 * `server/lib/provider/providerGraphRecords.js`. Keeping the split means the interesting
 * decisions are testable without a database.
 *
 * Every write here runs inside one transaction, so a graph revision and its
 * pending projection snapshot commit together or not at all — that atomicity is
 * what makes an interrupted file write recoverable rather than ambiguous.
 *
 * The store also owns the one cached graph read ({@link readGraphCached}) and
 * drops it after every committing write, so no caller has to remember to.
 */

const connectionRow = (row) => ({
  id: row.id,
  revision: row.revision,
  kind: row.kind,
  label: row.label,
  transports: row.transports || {},
  credentials: row.credentials || {},
  catalog: row.catalog || { state: 'unknown', models: [] },
  // Service-instance columns (#7563). `slug` / `definitionId` are null on a
  // row the boot backfill has not reached; the rest carry column defaults.
  slug: row.slug ?? null,
  definitionId: row.definition_id ?? null,
  plan: row.plan ?? 'paid',
  enabled: row.enabled !== false,
  credentialVia: row.credential_via ?? 'stored',
  ...(row.trusted_endpoint_origin ? { trustedEndpointOrigin: row.trusted_endpoint_origin } : {}),
});

const bindingRow = (row) => ({
  id: row.id,
  revision: row.revision,
  connectionId: row.connection_id,
  harnessId: row.harness_id,
  variantKey: row.variant_key,
  label: row.label,
  enabled: row.enabled,
  selectedModels: row.selected_models || [],
});

const routeRow = (row) => ({
  providerId: row.provider_id,
  bindingId: row.binding_id,
  mode: row.mode,
  modelMap: row.model_map || {},
  modelAliasOverrides: row.model_alias_overrides || {},
  projected: row.projected || {},
  pending: row.pending ?? null,
  pendingRevision: row.pending_revision ?? null,
});

/** The whole graph. Small by nature — one row per configured route. */
export async function readGraph() {
  const [connections, bindings, routes] = await Promise.all([
    query('SELECT * FROM ai_connections ORDER BY created_at, id'),
    query('SELECT * FROM ai_harness_bindings ORDER BY created_at, id'),
    query('SELECT * FROM ai_route_bindings ORDER BY provider_id'),
  ]);
  return {
    connections: connections.rows.map(connectionRow),
    bindings: bindings.rows.map(bindingRow),
    routes: routes.rows.map(routeRow),
  };
}

export const { readGraphCached, invalidateGraphCache } = createGraphReadCache(readGraph);

// Detect duplicate primary keys so batched `unnest(...)` statements (which
// require unique target keys to avoid PostgreSQL error 21000) can fall back
// to the exact sequential per-row SQL path without altering partial-field
// COALESCE, alias-override, first-nonnull backfill, or revision semantics.
const hasDuplicateKeys = (items, keyFn) => {
  if (items.length <= 1) return false;
  const seen = new Set();
  for (const item of items) {
    const key = keyFn(item);
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
};

// The service columns (#7563) are PRESERVED on conflict when the caller did not
// name them: a reconciliation regroup rebuilds a connection from its routes and
// knows nothing about the slug a human addresses it by, and `plan` / `enabled`
// / `credential_via` are NOT NULL, so the insert half substitutes the column
// default rather than a NULL the constraint would refuse before the conflict
// clause could run.
const upsertConnection = (client, connection) => client.query(
  `INSERT INTO ai_connections
     (id, revision, kind, label, transports, credentials, catalog, slug, definition_id, plan, enabled, credential_via, trusted_endpoint_origin, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, COALESCE($10, 'paid'), COALESCE($11, true), COALESCE($12, 'stored'), $13, NOW())
   ON CONFLICT (id) DO UPDATE SET
     revision = ai_connections.revision + 1,
     kind = EXCLUDED.kind, label = EXCLUDED.label,
     transports = EXCLUDED.transports, credentials = EXCLUDED.credentials,
     catalog = EXCLUDED.catalog,
     slug = COALESCE($8, ai_connections.slug),
     definition_id = COALESCE($9, ai_connections.definition_id),
     plan = COALESCE($10, ai_connections.plan),
     enabled = COALESCE($11, ai_connections.enabled),
     credential_via = COALESCE($12, ai_connections.credential_via),
     trusted_endpoint_origin = EXCLUDED.trusted_endpoint_origin,
     updated_at = NOW()`,
  [connection.id, connection.revision ?? 1, connection.kind, connection.label ?? '',
    toPgJson(connection.transports || {}), toPgJson(connection.credentials || {}),
    toPgJson(connection.catalog || { state: 'unknown', models: [] }),
    connection.slug ?? null, connection.definitionId ?? null, connection.plan ?? null,
    typeof connection.enabled === 'boolean' ? connection.enabled : null, connection.credentialVia ?? null, connection.trustedEndpointOrigin ?? null],
);

const upsertConnections = async (client, connections) => {
  if (connections.length === 0) return;
  if (connections.length === 1 || hasDuplicateKeys(connections, (c) => c.id)) {
    for (const connection of connections) await upsertConnection(client, connection);
    return;
  }
  await client.query(
    `WITH incoming AS (
       SELECT * FROM unnest(
         $1::uuid[], $2::integer[], $3::text[], $4::text[],
         $5::jsonb[], $6::jsonb[], $7::jsonb[],
         $8::text[], $9::text[], $10::text[], $11::boolean[], $12::text[], $13::text[]
       ) AS v(id, revision, kind, label, transports, credentials, catalog, slug, definition_id, plan, enabled, credential_via, trusted_endpoint_origin)
     ),
     updated AS (
       UPDATE ai_connections AS c
          SET revision = c.revision + 1,
              kind = i.kind,
              label = i.label,
              transports = i.transports,
              credentials = i.credentials,
              catalog = i.catalog,
              slug = COALESCE(i.slug, c.slug),
              definition_id = COALESCE(i.definition_id, c.definition_id),
              plan = COALESCE(i.plan, c.plan),
              enabled = COALESCE(i.enabled, c.enabled),
              credential_via = COALESCE(i.credential_via, c.credential_via),
              trusted_endpoint_origin = i.trusted_endpoint_origin,
              updated_at = NOW()
         FROM incoming AS i
        WHERE c.id = i.id
       RETURNING c.id
     )
     INSERT INTO ai_connections
       (id, revision, kind, label, transports, credentials, catalog, slug, definition_id, plan, enabled, credential_via, trusted_endpoint_origin, updated_at)
     SELECT
       i.id, i.revision, i.kind, i.label, i.transports, i.credentials, i.catalog,
       i.slug, i.definition_id,
       COALESCE(i.plan, 'paid'), COALESCE(i.enabled, true), COALESCE(i.credential_via, 'stored'),
       i.trusted_endpoint_origin, NOW()
       FROM incoming AS i
      WHERE NOT EXISTS (SELECT 1 FROM updated AS u WHERE u.id = i.id)`,
    [
      connections.map((c) => c.id),
      connections.map((c) => c.revision ?? 1),
      connections.map((c) => c.kind),
      connections.map((c) => c.label ?? ''),
      connections.map((c) => toPgJson(c.transports || {})),
      connections.map((c) => toPgJson(c.credentials || {})),
      connections.map((c) => toPgJson(c.catalog || { state: 'unknown', models: [] })),
      connections.map((c) => c.slug ?? null),
      connections.map((c) => c.definitionId ?? null),
      connections.map((c) => c.plan ?? null),
      connections.map((c) => (typeof c.enabled === 'boolean' ? c.enabled : null)),
      connections.map((c) => c.credentialVia ?? null),
      connections.map((c) => c.trustedEndpointOrigin ?? null),
    ],
  );
};

const upsertBinding = (client, binding) => client.query(
  `INSERT INTO ai_harness_bindings
     (id, revision, connection_id, harness_id, variant_key, label, enabled, selected_models, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
   ON CONFLICT (id) DO UPDATE SET
     revision = ai_harness_bindings.revision + 1,
     connection_id = EXCLUDED.connection_id, harness_id = EXCLUDED.harness_id,
     variant_key = EXCLUDED.variant_key, label = EXCLUDED.label,
     enabled = EXCLUDED.enabled, selected_models = EXCLUDED.selected_models, updated_at = NOW()`,
  [binding.id, binding.revision ?? 1, binding.connectionId, binding.harnessId ?? null,
    binding.variantKey, binding.label ?? '', binding.enabled === true,
    toPgJson(binding.selectedModels || [])],
);

const upsertBindings = async (client, bindings) => {
  if (bindings.length === 0) return;
  if (bindings.length === 1 || hasDuplicateKeys(bindings, (b) => b.id)) {
    for (const binding of bindings) await upsertBinding(client, binding);
    return;
  }
  await client.query(
    `INSERT INTO ai_harness_bindings
       (id, revision, connection_id, harness_id, variant_key, label, enabled, selected_models, updated_at)
     SELECT
       v.id, v.revision, v.connection_id, v.harness_id, v.variant_key, v.label, v.enabled, v.selected_models, NOW()
       FROM unnest(
         $1::uuid[], $2::integer[], $3::uuid[], $4::text[],
         $5::text[], $6::text[], $7::boolean[], $8::jsonb[]
       ) AS v(id, revision, connection_id, harness_id, variant_key, label, enabled, selected_models)
     ON CONFLICT (id) DO UPDATE SET
       revision = ai_harness_bindings.revision + 1,
       connection_id = EXCLUDED.connection_id, harness_id = EXCLUDED.harness_id,
       variant_key = EXCLUDED.variant_key, label = EXCLUDED.label,
       enabled = EXCLUDED.enabled, selected_models = EXCLUDED.selected_models, updated_at = NOW()`,
    [
      bindings.map((b) => b.id),
      bindings.map((b) => b.revision ?? 1),
      bindings.map((b) => b.connectionId),
      bindings.map((b) => b.harnessId ?? null),
      bindings.map((b) => b.variantKey),
      bindings.map((b) => b.label ?? ''),
      bindings.map((b) => b.enabled === true),
      bindings.map((b) => toPgJson(b.selectedModels || [])),
    ],
  );
};

// `model_alias_overrides` is set on INSERT and deliberately absent from the
// conflict update: an import, a reconciliation re-import and a binding split
// all carry no overrides, so updating the column from EXCLUDED would delete a
// human's hand-authored aliases as a side effect of an unrelated repair. No code
// writes it now; values saved while the alias editor existed are preserved.
const upsertRoute = (client, route) => client.query(
  `INSERT INTO ai_route_bindings
     (provider_id, binding_id, mode, model_map, model_alias_overrides, projected, pending, pending_revision, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
   ON CONFLICT (provider_id) DO UPDATE SET
     binding_id = EXCLUDED.binding_id, mode = EXCLUDED.mode, model_map = EXCLUDED.model_map,
     projected = EXCLUDED.projected, pending = EXCLUDED.pending,
     pending_revision = EXCLUDED.pending_revision, updated_at = NOW()`,
  [route.providerId, route.bindingId, route.mode, toPgJson(route.modelMap || {}),
    toPgJson(route.modelAliasOverrides || {}),
    toPgJson(route.projected || {}),
    route.pending == null ? null : toPgJson(route.pending),
    route.pendingRevision ?? null],
);

const upsertRoutes = async (client, routes) => {
  if (routes.length === 0) return;
  if (routes.length === 1 || hasDuplicateKeys(routes, (r) => r.providerId)) {
    for (const route of routes) await upsertRoute(client, route);
    return;
  }
  await client.query(
    `INSERT INTO ai_route_bindings
       (provider_id, binding_id, mode, model_map, model_alias_overrides, projected, pending, pending_revision, updated_at)
     SELECT
       v.provider_id, v.binding_id, v.mode, v.model_map, v.model_alias_overrides, v.projected, v.pending, v.pending_revision, NOW()
       FROM unnest(
         $1::text[], $2::uuid[], $3::text[], $4::jsonb[],
         $5::jsonb[], $6::jsonb[], $7::jsonb[], $8::integer[]
       ) AS v(provider_id, binding_id, mode, model_map, model_alias_overrides, projected, pending, pending_revision)
     ON CONFLICT (provider_id) DO UPDATE SET
       binding_id = EXCLUDED.binding_id, mode = EXCLUDED.mode, model_map = EXCLUDED.model_map,
       projected = EXCLUDED.projected, pending = EXCLUDED.pending,
       pending_revision = EXCLUDED.pending_revision, updated_at = NOW()`,
    [
      routes.map((r) => r.providerId),
      routes.map((r) => r.bindingId),
      routes.map((r) => r.mode),
      routes.map((r) => toPgJson(r.modelMap || {})),
      routes.map((r) => toPgJson(r.modelAliasOverrides || {})),
      routes.map((r) => toPgJson(r.projected || {})),
      routes.map((r) => (r.pending == null ? null : toPgJson(r.pending))),
      routes.map((r) => r.pendingRevision ?? null),
    ],
  );
};

/**
 * Insert a freshly built graph in one transaction.
 *
 * Writes exactly what it is handed — a fragment with no routes is legitimate
 * (an emptied binding kept for explicit cleanup), so this must not short-circuit
 * on an empty route list.
 */
export async function writeGraph({ connections, bindings, routes }) {
  await withTransaction(async (client) => {
    await upsertConnections(client, connections);
    await upsertBindings(client, bindings);
    await upsertRoutes(client, routes);
  });
  invalidateGraphCache();
  return { connections: connections.length, bindings: bindings.length, routes: routes.length };
}

/**
 * Apply one reconciliation plan atomically.
 *
 * Ordering inside the transaction is load-bearing: connections before the
 * bindings that reference them, bindings before their routes, and route
 * REMOVALS before anything else so a deleted provider's row can never collide
 * with a re-import of the same id.
 *
 * Conflicts are deliberately not applied — a route whose file value matches
 * neither snapshot keeps its `pending` row untouched, which is exactly what
 * marks its binding blocked on the next read.
 */
export async function applyReconciliation(plan) {
  await withTransaction(async (client) => {
    if (plan.removals.length > 0) {
      await client.query('DELETE FROM ai_route_bindings WHERE provider_id = ANY($1::text[])', [plan.removals]);
    }

    const regroupConnections = [];
    const regroupBindings = [];
    const routeReassignments = [];
    const clonedBindingMoves = [];
    for (const regroup of plan.regroups) {
      if (regroup.connectionAction !== 'unchanged') regroupConnections.push(regroup.connection);
      const bindingId = regroup.binding?.id ?? regroup.bindingId;
      if (regroup.binding) {
        regroupBindings.push({ ...regroup.binding, connectionId: regroup.connection.id });
        for (const providerId of regroup.routeIds) routeReassignments.push({ providerId, bindingId });
      } else if (regroup.connectionAction === 'clone') {
        clonedBindingMoves.push({ bindingId, connectionId: regroup.connection.id });
      }
    }

    await upsertConnections(client, regroupConnections);
    await upsertBindings(client, regroupBindings);

    if (routeReassignments.length > 0) {
      if (hasDuplicateKeys(routeReassignments, (m) => m.providerId)) {
        for (const { providerId, bindingId } of routeReassignments) {
          await client.query(
            'UPDATE ai_route_bindings SET binding_id = $1, updated_at = NOW() WHERE provider_id = $2',
            [bindingId, providerId],
          );
        }
      } else {
        await client.query(
          `UPDATE ai_route_bindings AS r
              SET binding_id = v.binding_id, updated_at = NOW()
             FROM unnest($1::text[], $2::uuid[]) AS v(provider_id, binding_id)
            WHERE r.provider_id = v.provider_id`,
          [routeReassignments.map((m) => m.providerId), routeReassignments.map((m) => m.bindingId)],
        );
      }
    }

    if (clonedBindingMoves.length > 0) {
      if (hasDuplicateKeys(clonedBindingMoves, (m) => m.bindingId)) {
        for (const { bindingId, connectionId } of clonedBindingMoves) {
          await client.query(
            'UPDATE ai_harness_bindings SET connection_id = $1, revision = revision + 1, updated_at = NOW() WHERE id = $2',
            [connectionId, bindingId],
          );
        }
      } else {
        await client.query(
          `UPDATE ai_harness_bindings AS b
              SET connection_id = v.connection_id, revision = b.revision + 1, updated_at = NOW()
             FROM unnest($1::uuid[], $2::uuid[]) AS v(id, connection_id)
            WHERE b.id = v.id`,
          [clonedBindingMoves.map((m) => m.bindingId), clonedBindingMoves.map((m) => m.connectionId)],
        );
      }
    }

    if (plan.snapshots.length > 0) {
      if (hasDuplicateKeys(plan.snapshots, (s) => s.providerId)) {
        for (const { providerId, owned } of plan.snapshots) {
          await client.query(
            'UPDATE ai_route_bindings SET projected = $1, updated_at = NOW() WHERE provider_id = $2',
            [toPgJson(owned), providerId],
          );
        }
      } else {
        await client.query(
          `UPDATE ai_route_bindings AS r
              SET projected = v.projected, updated_at = NOW()
             FROM unnest($1::text[], $2::jsonb[]) AS v(provider_id, projected)
            WHERE r.provider_id = v.provider_id`,
          [plan.snapshots.map((s) => s.providerId), plan.snapshots.map((s) => toPgJson(s.owned))],
        );
      }
    }

    if (plan.acknowledgements.length > 0) {
      if (hasDuplicateKeys(plan.acknowledgements, (ack) => ack.providerId)) {
        for (const { providerId } of plan.acknowledgements) {
          await client.query(
            `UPDATE ai_route_bindings
                SET projected = pending, pending = NULL, pending_revision = NULL, updated_at = NOW()
              WHERE provider_id = $1`,
            [providerId],
          );
        }
      } else {
        await client.query(
          `UPDATE ai_route_bindings
              SET projected = pending, pending = NULL, pending_revision = NULL, updated_at = NOW()
            WHERE provider_id = ANY($1::text[])`,
          [plan.acknowledgements.map((ack) => ack.providerId)],
        );
      }
    }

    await upsertConnections(client, plan.imports.connections);
    await upsertBindings(client, plan.imports.bindings);
    await upsertRoutes(client, plan.imports.routes);
  });
  invalidateGraphCache();
}

/**
 * Stage a projection: bump the named rows' revisions and record the snapshot
 * each route is ABOUT to receive. The file write happens after the caller's
 * transaction commits; {@link acknowledgeProjection} closes the loop.
 */
async function stageProjections(client, projections) {
  if (projections.length === 0) return;
  // Serialize every payload before issuing SQL so an unserializable value
  // (e.g. BigInt) throws inside the transaction and rolls back the whole edit.
  const serialized = projections.map(({ providerId, owned }) => ({ providerId, ownedJson: toPgJson(owned) }));

  if (hasDuplicateKeys(serialized, (p) => p.providerId)) {
    for (const { providerId, ownedJson } of serialized) {
      const { rows } = await client.query(
        `UPDATE ai_route_bindings SET pending = $1, updated_at = NOW() WHERE provider_id = $2
           RETURNING binding_id`,
        [ownedJson, providerId],
      );
      if (rows.length === 0) continue;
      const { rows: bumped } = await client.query(
        'UPDATE ai_harness_bindings SET revision = revision + 1, updated_at = NOW() WHERE id = $1 RETURNING revision',
        [rows[0].binding_id],
      );
      await client.query(
        'UPDATE ai_route_bindings SET pending_revision = $1 WHERE provider_id = $2',
        [bumped[0]?.revision ?? null, providerId],
      );
    }
    return;
  }

  // Two statements rather than one CTE: PostgreSQL applies a single snapshot
  // per statement, so updating `ai_route_bindings` twice in one CTE would lose
  // the `pending` write.
  const { rows: matched } = await client.query(
    `UPDATE ai_route_bindings AS r
        SET pending = v.pending, updated_at = NOW()
       FROM unnest($1::text[], $2::jsonb[]) AS v(provider_id, pending)
      WHERE r.provider_id = v.provider_id
     RETURNING r.provider_id, r.binding_id`,
    [serialized.map((p) => p.providerId), serialized.map((p) => p.ownedJson)],
  );
  if (matched.length === 0) return;

  await client.query(
    `WITH matched AS (
       SELECT * FROM unnest($1::text[], $2::uuid[]) AS m(provider_id, binding_id)
     ),
     bumped AS (
       UPDATE ai_harness_bindings AS b
          SET revision = b.revision + 1, updated_at = NOW()
        WHERE b.id IN (SELECT DISTINCT binding_id FROM matched)
       RETURNING b.id, b.revision
     )
     UPDATE ai_route_bindings AS r
        SET pending_revision = b.revision
       FROM matched AS m
       JOIN bumped AS b ON b.id = m.binding_id
      WHERE r.provider_id = m.provider_id`,
    [matched.map((r) => r.provider_id), matched.map((r) => r.binding_id)],
  );
}

/** Promote every named route's pending snapshot to `projected`. */
export async function acknowledgeProjection(providerIds) {
  if (providerIds.length === 0) return;
  await query(
    `UPDATE ai_route_bindings
        SET projected = COALESCE(pending, projected), pending = NULL, pending_revision = NULL, updated_at = NOW()
      WHERE provider_id = ANY($1::text[])`,
    [providerIds],
  );
  invalidateGraphCache();
}

/**
 * Fold duplicate service instances into one (`planServiceInstanceMerges`):
 * write the survivor, move every binding off the folded rows onto it (each on
 * the variant key the plan freed), then delete the folded rows — all or
 * nothing, so a crash never leaves a binding on a deleted row. The delete is
 * guarded by the same "no binding names it" rule as {@link deleteConnection}.
 */
export async function mergeServiceInstances({ keeper, absorbedIds, bindingMoves }) {
  await withTransaction(async (client) => {
    await upsertConnections(client, [keeper]);
    if (bindingMoves.length > 0) {
      if (hasDuplicateKeys(bindingMoves, (m) => m.bindingId)) {
        for (const { bindingId, variantKey } of bindingMoves) {
          await client.query(
            `UPDATE ai_harness_bindings SET connection_id = $1, variant_key = $2, revision = revision + 1, updated_at = NOW()
              WHERE id = $3`,
            [keeper.id, variantKey, bindingId],
          );
        }
      } else {
        await client.query(
          `UPDATE ai_harness_bindings AS b
              SET connection_id = $1, variant_key = v.variant_key, revision = b.revision + 1, updated_at = NOW()
             FROM unnest($2::uuid[], $3::text[]) AS v(id, variant_key)
            WHERE b.id = v.id`,
          [keeper.id, bindingMoves.map((m) => m.bindingId), bindingMoves.map((m) => m.variantKey)],
        );
      }
    }
    if (absorbedIds.length > 0) {
      await client.query(
        `DELETE FROM ai_connections WHERE id = ANY($1::uuid[])
            AND NOT EXISTS (SELECT 1 FROM ai_harness_bindings WHERE connection_id = ai_connections.id)`,
        [absorbedIds],
      );
    }
  });
  invalidateGraphCache();
}

/** Hard-delete an orphan connection. Refused while a binding still names it. */
export async function deleteConnection(connectionId) {
  const { rows } = await query('SELECT 1 FROM ai_harness_bindings WHERE connection_id = $1 LIMIT 1', [connectionId]);
  if (rows.length > 0) return { deleted: false, reason: 'referenced-by-binding' };
  await query('DELETE FROM ai_connections WHERE id = $1', [connectionId]);
  invalidateGraphCache();
  return { deleted: true };
}

// --- explicit management mutations (#6369) -----------------------------------
// Every function below is revision-checked and serialized by `providerGraph.js`
// BEFORE it is called. They write a whole row rather than a computed SET list:
// the caller already read the row it is replacing, so a partial-column update
// would only add a second place for the merge rules to live.

/**
 * Write a connection's user-editable settings, bump its revision, and stage
 * the snapshot each of its routes is about to receive — all or nothing. A row
 * saved without its pending snapshots could not be recovered after a crash: it
 * no longer holds the value the provider file still has (#26449).
 *
 * `catalog` is written here too because a refresh is a connection-level edit,
 * not a per-route one — see `refreshServiceCatalog`.
 *
 * @param {object} connection
 * @param {{providerId: string, owned: object}[]} [projections] - omitted by an
 *   edit that changes no connection-owned value
 * @returns {Promise<number|null>} the new revision, or `null` if the row is gone
 */
export async function saveConnectionSettings(
  { id, label, transports, credentials, catalog, plan, enabled, credentialVia, trustedEndpointOrigin }, projections = [],
) {
  const revision = await withTransaction(async (client) => {
    const { rows } = await client.query(
      `UPDATE ai_connections
          SET label = $2, transports = $3, credentials = $4, catalog = $5,
              plan = COALESCE($6, plan), enabled = COALESCE($7, enabled),
              credential_via = COALESCE($8, credential_via),
              trusted_endpoint_origin = CASE WHEN $10 THEN $9 ELSE trusted_endpoint_origin END,
              revision = revision + 1, updated_at = NOW()
        WHERE id = $1
        RETURNING revision`,
      [id, label ?? '', toPgJson(transports || {}), toPgJson(credentials || {}),
        toPgJson(catalog || { state: 'unknown', models: [] }),
        plan ?? null, typeof enabled === 'boolean' ? enabled : null, credentialVia ?? null, trustedEndpointOrigin ?? null, trustedEndpointOrigin !== undefined],
    );
    if (rows.length === 0) return null;
    await stageProjections(client, projections);
    return rows[0].revision;
  });
  invalidateGraphCache();
  return revision;
}

/**
 * Fill the service-instance columns on rows that have none (#7563) — the
 * boot-time backfill planned by `planServiceColumnBackfill`. No revision bump:
 * nothing a human edited changed, and a stale-revision 409 on the first read
 * after upgrade would be a lie.
 */
export async function applyServiceColumnBackfill(entries) {
  if (entries.length === 0) return;
  await withTransaction(async (client) => {
    if (entries.length === 1 || hasDuplicateKeys(entries, (e) => e.id)) {
      for (const { id, slug, definitionId, plan } of entries) {
        await client.query(
          `UPDATE ai_connections SET slug = $2, definition_id = $3, plan = $4, updated_at = NOW()
            WHERE id = $1 AND slug IS NULL`,
          [id, slug, definitionId, plan],
        );
      }
      return;
    }
    await client.query(
      `UPDATE ai_connections AS c
          SET slug = v.slug, definition_id = v.definition_id, plan = v.plan, updated_at = NOW()
         FROM unnest($1::uuid[], $2::text[], $3::text[], $4::text[]) AS v(id, slug, definition_id, plan)
        WHERE c.id = v.id AND c.slug IS NULL`,
      [
        entries.map((e) => e.id),
        entries.map((e) => e.slug),
        entries.map((e) => e.definitionId),
        entries.map((e) => e.plan),
      ],
    );
  });
  invalidateGraphCache();
}
