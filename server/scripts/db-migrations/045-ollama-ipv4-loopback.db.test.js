import { afterAll, describe, expect, it } from 'vitest';
import { checkHealth, close, withTransaction } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { toPgJson } from '../../lib/pgJson.js';
import { up } from './045-ollama-ipv4-loopback.js';

const health = await checkHealth().catch(() => ({ connected: false }));
const runDb = requireDbOrSkip('db-migrations/045-ollama-ipv4-loopback.db.test', health.connected, 'disposable PostgreSQL unavailable');

describe.skipIf(!runDb)('DB migration 045 - Ollama IPv4 loopback', () => {
  afterAll(async () => close());

  it('updates exact Ollama transport and route snapshot values in a transaction', async () => {
    await withTransaction(async (client) => {
      await client.query('SET LOCAL search_path TO pg_temp');
      await client.query(`
        CREATE TEMP TABLE ai_connections (
          id TEXT PRIMARY KEY, kind TEXT, definition_id TEXT, transports JSONB,
          revision INTEGER DEFAULT 1, updated_at TIMESTAMPTZ
        ) ON COMMIT DROP;
        CREATE TEMP TABLE ai_harness_bindings (
          id TEXT PRIMARY KEY, connection_id TEXT REFERENCES ai_connections(id)
        ) ON COMMIT DROP;
        CREATE TEMP TABLE ai_route_bindings (
          provider_id TEXT PRIMARY KEY, binding_id TEXT REFERENCES ai_harness_bindings(id),
          projected JSONB, pending JSONB, pending_revision INTEGER, updated_at TIMESTAMPTZ
        ) ON COMMIT DROP;
      `);

      const shipped = {
        openai: { baseUrl: 'http://localhost:11434/v1', customFlag: true },
        anthropic: { baseUrl: 'http://localhost:11434' },
      };
      const custom = {
        openai: { baseUrl: 'http://localhost:11434/custom' },
        anthropic: { baseUrl: 'http://example.com:11434' },
      };
      const insertService = (id, kind, definitionId, transports) => client.query(
        'INSERT INTO ai_connections (id, kind, definition_id, transports) VALUES ($1, $2, $3, $4)',
        [id, kind, definitionId, toPgJson(transports)],
      );
      await insertService('default', 'ollama', 'ollama', shipped);
      await insertService('custom', 'ollama', 'ollama', custom);
      await insertService('other', 'unrelated', null, shipped);
      await insertService('bare', 'ollama', null, { openai: { baseUrl: 'http://localhost:11434' } });

      const projected = {
        fields: { endpoint: 'http://localhost:11434/v1' },
        envVars: { ANTHROPIC_BASE_URL: 'http://localhost:11434' },
        hasEnvVars: true,
      };
      const pending = {
        fields: { endpoint: 'http://example.com:11434/v1' },
        envVars: { ANTHROPIC_BASE_URL: 'http://localhost:11434', ANTHROPIC_AUTH_TOKEN: 'example-token' },
        hasEnvVars: true,
      };
      for (const id of ['default', 'other']) {
        await client.query('INSERT INTO ai_harness_bindings VALUES ($1, $1)', [id]);
        await client.query(
          'INSERT INTO ai_route_bindings (provider_id, binding_id, projected, pending, pending_revision) VALUES ($1, $1, $2, $3, 7)',
          [id, toPgJson(projected), toPgJson(pending)],
        );
      }

      expect(await up(client)).toEqual({ updatedServices: 2, updatedRoutes: 1 });
      expect((await client.query('SELECT id, transports, revision FROM ai_connections ORDER BY id')).rows).toEqual([
        { id: 'bare', revision: 2, transports: { openai: { baseUrl: 'http://127.0.0.1:11434' } } },
        { id: 'custom', revision: 1, transports: custom },
        {
          id: 'default',
          revision: 2,
          transports: {
            openai: { baseUrl: 'http://127.0.0.1:11434/v1', customFlag: true },
            anthropic: { baseUrl: 'http://127.0.0.1:11434' },
          },
        },
        { id: 'other', revision: 1, transports: shipped },
      ]);
      const routes = await client.query('SELECT provider_id, projected, pending, pending_revision FROM ai_route_bindings ORDER BY provider_id');
      expect(routes.rows).toEqual([
        {
          provider_id: 'default',
          projected: {
            ...projected,
            fields: { endpoint: 'http://127.0.0.1:11434/v1' },
            envVars: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434' },
          },
          pending: { ...pending, envVars: { ...pending.envVars, ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434' } },
          pending_revision: 7,
        },
        { provider_id: 'other', projected, pending, pending_revision: 7 },
      ]);
      expect(await up(client)).toEqual({ updatedServices: 0, updatedRoutes: 0 });
    });
  });
});
