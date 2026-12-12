/**
 * Keep persisted Ollama services and their route snapshots in sync with file migration 494.
 * Derived presets and composite provider IDs reuse these transports, so updating
 * only the executable records would allow the old address to return.
 */

import { toPgJson } from '../../lib/pgJson.js';

const PREVIOUS_BASE_URL = 'http://localhost:11434';
const IPV4_BASE_URL = 'http://127.0.0.1:11434';
const PREVIOUS_OPENAI_URL = `${PREVIOUS_BASE_URL}/v1`;
const IPV4_OPENAI_URL = `${IPV4_BASE_URL}/v1`;

function rewriteEndpoint(record, key, allowOpenAiSuffix = false) {
  const value = record?.[key];
  if (value === PREVIOUS_BASE_URL) {
    record[key] = IPV4_BASE_URL;
    return true;
  }
  if (allowOpenAiSuffix && value === PREVIOUS_OPENAI_URL) {
    record[key] = IPV4_OPENAI_URL;
    return true;
  }
  return false;
}

function rewriteSnapshot(snapshot) {
  const endpoint = rewriteEndpoint(snapshot?.fields, 'endpoint', true);
  const anthropic = rewriteEndpoint(snapshot?.envVars, 'ANTHROPIC_BASE_URL');
  return endpoint || anthropic;
}

export async function up(client) {
  const { rows: services } = await client.query(
    `SELECT id, transports FROM ai_connections
      WHERE kind = 'ollama' OR definition_id = 'ollama'
      FOR UPDATE`,
  );
  let updatedServices = 0;
  for (const { id, transports } of services) {
    const openai = rewriteEndpoint(transports?.openai, 'baseUrl', true);
    const anthropic = rewriteEndpoint(transports?.anthropic, 'baseUrl');
    if (!openai && !anthropic) continue;

    await client.query(
      'UPDATE ai_connections SET transports = $2, revision = revision + 1, updated_at = NOW() WHERE id = $1',
      [id, toPgJson(transports)],
    );
    updatedServices++;
  }

  // Keep the two sides of a pending projection comparable with the migrated
  // provider file. A crash recovery may still need to retry or acknowledge it.
  const { rows: routes } = await client.query(
    `SELECT route.provider_id, route.projected, route.pending
       FROM ai_route_bindings AS route
       JOIN ai_harness_bindings AS binding ON binding.id = route.binding_id
       JOIN ai_connections AS connection ON connection.id = binding.connection_id
      WHERE connection.kind = 'ollama' OR connection.definition_id = 'ollama'
      FOR UPDATE OF route`,
  );
  let updatedRoutes = 0;
  for (const { provider_id: id, projected, pending } of routes) {
    const projectedChanged = rewriteSnapshot(projected);
    const pendingChanged = rewriteSnapshot(pending);
    if (!projectedChanged && !pendingChanged) continue;

    await client.query(
      'UPDATE ai_route_bindings SET projected = $2, pending = $3, updated_at = NOW() WHERE provider_id = $1',
      [id, toPgJson(projected), pending == null ? null : toPgJson(pending)],
    );
    updatedRoutes++;
  }

  return { updatedServices, updatedRoutes };
}
