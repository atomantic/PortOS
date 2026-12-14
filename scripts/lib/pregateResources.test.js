import { describe, it, expect } from 'vitest';
import { probeTestDatabase, TEST_DATABASE, uncreatableExtensions, testDatabaseStageEnv } from './pregateResources.js';

import { REPO_ROOT } from './pregateTestFixtures.js';

describe('testDatabaseStageEnv', () => {
  it('pins both database names to portos_test and strips the escape hatch and libpq routing', () => {
    const env = testDatabaseStageEnv({
      env: { PGDATABASE: 'portos', PGTESTDATABASE: 'other_test', TEST_DB_OK: '1', PGHOSTADDR: '192.0.2.10', PGSERVICE: 'x' },
    });
    expect(env.PGDATABASE).toBe('portos_test');
    expect(env.PGTESTDATABASE).toBe('portos_test');
    expect(env.PORTOS_REQUIRE_DB).toBe('1');
    expect(env).toHaveProperty('TEST_DB_OK', undefined);
    expect(env).toHaveProperty('PGHOSTADDR', undefined);
    expect(env).toHaveProperty('PGSERVICE', undefined);
    expect(env).toHaveProperty('PGSERVICEFILE', undefined);
    expect(env).toHaveProperty('PGOPTIONS', undefined);
  });

  it('resolves the endpoint like setup-db.js: exported env, then the saved .env, then defaults', () => {
    expect(testDatabaseStageEnv({})).toMatchObject({ PGHOST: 'localhost', PGPORT: '5432', PGUSER: 'portos', PGPASSWORD: 'portos' });
    expect(testDatabaseStageEnv({ env: { PGPORT: '6543' }, saved: { PGPORT: '7000', PGHOST: 'db.example.com' } }))
      .toMatchObject({ PGHOST: 'db.example.com', PGPORT: '6543' });
    // A declared Docker mode selects the Docker port; an undeclared mode keeps
    // the native port the plain `npm run test:db` already connects to.
    expect(testDatabaseStageEnv({ saved: { PGMODE: 'docker' } }).PGPORT).toBe('5561');
    expect(testDatabaseStageEnv({ saved: { PGMODE: 'docker', PGPORT_DOCKER: '5599' } }).PGPORT).toBe('5599');
    expect(testDatabaseStageEnv({ saved: { PGMODE: 'native', PGPORT: '5433' } }).PGPORT).toBe('5433');
  });
});

describe('uncreatableExtensions', () => {
  it('flags a missing extension a non-superuser cannot create, and nothing else', () => {
    expect(uncreatableExtensions({ installed: ['pgcrypto'], trusted: [], superuser: false })).toEqual(['vector']);
    expect(uncreatableExtensions({ installed: [], trusted: ['vector', 'pgcrypto'], superuser: false })).toEqual([]);
    expect(uncreatableExtensions({ installed: ['vector', 'pgcrypto'], trusted: [], superuser: false })).toEqual([]);
    expect(uncreatableExtensions({ installed: [], trusted: [], superuser: true })).toEqual([]);
  });
});

describe('probeTestDatabase', () => {
  it('reports an unreachable server as a missing prerequisite without the endpoint in the reason', async () => {
    const { createServer } = await import('node:net');
    // Bind then close a port so nothing answers there.
    const port = await new Promise((resolve) => {
      const server = createServer();
      server.listen(0, '127.0.0.1', () => {
        const { port: bound } = server.address();
        server.close(() => resolve(bound));
      });
    });
    const result = await probeTestDatabase(
      { PGHOST: '127.0.0.1', PGPORT: String(port), PGUSER: 'portos', PGPASSWORD: 'portos' },
      { repoRoot: REPO_ROOT },
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/^Postgres not reachable \(/);
    expect(result.reason).not.toContain(String(port));
    expect(result.endpoint).toBe(`127.0.0.1:${port}/portos_test`);
  });

  // A single pg connection queues overlapping queries (and pg@9 drops that), so the probe must await them in turn.
  const fakeClient = ({ installed = [], trusted = [], superuser = true }) => {
    let inFlight = false;
    const respond = (sql) => {
      if (sql.includes('pg_extension')) return { rows: installed.map((extname) => ({ extname })) };
      if (sql.includes('pg_available_extension_versions')) return { rows: trusted.map((name) => ({ name })) };
      if (sql.includes('pg_roles')) return { rows: [{ rolsuper: superuser }] };
      return { rows: [] };
    };
    return {
      connect: async () => {},
      end: async () => {},
      query(sql) {
        if (inFlight) throw new Error('overlapping query on one client');
        inFlight = true;
        return Promise.resolve().then(() => {
          inFlight = false;
          return respond(sql);
        });
      },
    };
  };
  const probeWith = (opts) => probeTestDatabase(
    { PGHOST: '127.0.0.1', PGPORT: '5432', PGUSER: 'portos', PGPASSWORD: 'portos' },
    { repoRoot: REPO_ROOT, createClient: () => fakeClient(opts) },
  );

  it('awaits its extension and role probes in turn on the single client', async () => {
    const result = await probeWith({ installed: ['vector', 'pgcrypto'] });
    expect(result).toEqual({ ok: true, endpoint: `127.0.0.1:5432/${TEST_DATABASE}`, provision: false });
  });

  it('still names a missing extension a non-superuser cannot create', async () => {
    const result = await probeWith({ installed: ['pgcrypto'], superuser: false });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/^Postgres extension\(s\) vector missing/);
    expect(result.reason).toContain('CREATE EXTENSION IF NOT EXISTS "vector";');
    expect(result.reason).not.toContain('pgcrypto');
  });
});
