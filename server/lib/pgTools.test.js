/**
 * Unit tests for the shared pg_dump resolver (server/lib/pgTools.js).
 *
 * - discoverPgDumpCandidates — enumerates PATH + Homebrew/Postgres.app kegs and
 *   probes each binary's `--version`.
 * - resolvePgDump — discovery + pick + the `satisfies` verdict.
 * - resolvePgDumpBinary — the full override-or-auto decision both consumers
 *   (backup.js, services/dbAdmin.js) share: PORTOS_PGDUMP wins, else auto-select
 *   when the server version is known, else bare `pg_dump`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { posixPath } from './testHelper.js';

// Mock readdir (keg enumeration) and execFileAsync (version probe) so discovery
// runs against a controlled filesystem/version map instead of the host.
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, readdir: vi.fn(async () => []) };
});
vi.mock('./fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, execFileAsync: vi.fn(async () => ({ stdout: '' })) };
});

import { readdir } from 'node:fs/promises';
import { execFileAsync } from './fileUtils.js';
import {
  withPgToolEnv,
  discoverPgDumpCandidates,
  resolvePgDump,
  resolvePgDumpBinary,
  resolvePsqlBinary,
} from './pgTools.js';

describe('discoverPgDumpCandidates', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readdir.mockResolvedValue([]);
  });

  it('always probes the bare PATH pg_dump and filters out non-runnable binaries', async () => {
    // No kegs on disk; only PATH pg_dump exists at major 16.
    execFileAsync.mockImplementation(async (binary) =>
      binary === 'pg_dump' ? { stdout: 'pg_dump (PostgreSQL) 16.4 (Homebrew)' } : { stdout: '' }
    );
    const candidates = await discoverPgDumpCandidates();
    expect(candidates).toEqual([{ binary: 'pg_dump', major: 16 }]);
  });

  it('enumerates Homebrew kegs and keeps PATH ahead of them (priority order)', async () => {
    // /opt/homebrew/opt has postgresql@15 and postgresql@17 kegs.
    readdir.mockImplementation(async (dir) =>
      dir === '/opt/homebrew/opt' ? ['postgresql@15', 'postgresql@17', 'somethingelse'] : []
    );
    const versions = {
      'pg_dump': '15.10',
      '/opt/homebrew/opt/postgresql@15/bin/pg_dump': '15.10',
      '/opt/homebrew/opt/postgresql@17/bin/pg_dump': '17.2',
    };
    execFileAsync.mockImplementation(async (binary) => {
      const version = versions[posixPath(binary)];
      return { stdout: version ? `pg_dump (PostgreSQL) ${version}` : '' };
    });
    const candidates = await discoverPgDumpCandidates();
    // PATH binary first, then the kegs; the non-postgresql entry is ignored.
    expect(candidates[0]).toEqual({ binary: 'pg_dump', major: 15 });
    expect(posixPath(candidates.map(c => c.binary))).toContain('/opt/homebrew/opt/postgresql@17/bin/pg_dump');
    expect(candidates.find(c => c.binary.includes('postgresql@17')).major).toBe(17);
  });
});

describe('resolvePgDump', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readdir.mockResolvedValue([]);
  });

  const mockInstalledMajors = ({ pathMajor = null, kegMajors = [] } = {}) => {
    readdir.mockImplementation(async (dir) =>
      dir === '/opt/homebrew/opt' ? kegMajors.map((major) => `postgresql@${major}`) : []
    );
    const versions = {};
    if (pathMajor !== null) versions.pg_dump = `${pathMajor}.0`;
    for (const major of kegMajors) {
      versions[`/opt/homebrew/opt/postgresql@${major}/bin/pg_dump`] = `${major}.0`;
    }
    execFileAsync.mockImplementation(async (binary) => {
      const version = versions[posixPath(binary)];
      return { stdout: version ? `pg_dump (PostgreSQL) ${version}` : '' };
    });
  };

  it('falls back to bare pg_dump when no candidates were discovered', async () => {
    mockInstalledMajors();
    expect(await resolvePgDump(17)).toEqual({ binary: 'pg_dump', satisfies: true });
  });

  it('picks the exact-major binary when one is installed', async () => {
    mockInstalledMajors({ kegMajors: [15, 17, 16] });
    const { binary, satisfies } = await resolvePgDump(17);
    expect(posixPath(binary)).toBe('/opt/homebrew/opt/postgresql@17/bin/pg_dump');
    expect(satisfies).toBe(true);
  });

  it('picks the closest binary that is >= the server (newer is fine, never older)', async () => {
    // server 16: 15 is too old, choose 17 (smallest qualifying), not 18.
    mockInstalledMajors({ kegMajors: [15, 17, 18] });
    const { binary, satisfies } = await resolvePgDump(16);
    expect(posixPath(binary)).toBe('/opt/homebrew/opt/postgresql@17/bin/pg_dump');
    expect(satisfies).toBe(true);
  });

  it('falls back to the newest available when nothing is new enough (forces a clear mismatch error)', async () => {
    // Server 17 with only older clients installed picks the newest (15) and flags satisfies=false.
    mockInstalledMajors({ kegMajors: [14, 15] });
    const { binary, satisfies } = await resolvePgDump(17);
    expect(posixPath(binary)).toBe('/opt/homebrew/opt/postgresql@15/bin/pg_dump');
    expect(satisfies).toBe(false);
  });

  it('trusts the first (PATH) candidate when the server version is unknown', async () => {
    mockInstalledMajors({ pathMajor: 15, kegMajors: [17] });
    expect(await resolvePgDump(null)).toEqual({ binary: 'pg_dump', satisfies: true });
    expect(await resolvePgDump(NaN)).toEqual({ binary: 'pg_dump', satisfies: true });
  });

  it('selects a satisfying binary and reports satisfies=true', async () => {
    readdir.mockImplementation(async (dir) =>
      dir === '/opt/homebrew/opt' ? ['postgresql@17'] : []
    );
    const versions = {
      'pg_dump': '15.10',
      '/opt/homebrew/opt/postgresql@17/bin/pg_dump': '17.2',
    };
    execFileAsync.mockImplementation(async (binary) => {
      const version = versions[posixPath(binary)];
      return { stdout: version ? `pg_dump (PostgreSQL) ${version}` : '' };
    });
    const { binary, satisfies } = await resolvePgDump(17);
    expect(posixPath(binary)).toBe('/opt/homebrew/opt/postgresql@17/bin/pg_dump');
    expect(satisfies).toBe(true);
  });

  it('reports satisfies=false when nothing installed is new enough', async () => {
    // Only an old PATH pg_dump 15 against a server 17.
    execFileAsync.mockImplementation(async (binary) =>
      binary === 'pg_dump' ? { stdout: 'pg_dump (PostgreSQL) 15.10' } : { stdout: '' }
    );
    const { binary, satisfies } = await resolvePgDump(17);
    expect(binary).toBe('pg_dump');
    expect(satisfies).toBe(false);
  });
});

describe('resolvePgDumpBinary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    readdir.mockResolvedValue([]);
  });
  afterEach(() => {
    delete process.env.PORTOS_PGDUMP;
  });

  it('honors the PORTOS_PGDUMP override outright, even when the server version is known', async () => {
    process.env.PORTOS_PGDUMP = '/custom/bin/pg_dump';
    const result = await resolvePgDumpBinary(17);
    expect(result).toEqual({ binary: '/custom/bin/pg_dump', satisfies: true });
    // Override short-circuits before discovery — no version probing.
    expect(execFileAsync).not.toHaveBeenCalled();
  });

  it('honors the PORTOS_PGDUMP override even when the server version is unknown', async () => {
    process.env.PORTOS_PGDUMP = '/custom/bin/pg_dump';
    const result = await resolvePgDumpBinary(null);
    expect(result).toEqual({ binary: '/custom/bin/pg_dump', satisfies: true });
  });

  it('auto-selects via resolvePgDump when the server version is known and no override is set', async () => {
    execFileAsync.mockImplementation(async (binary) =>
      binary === 'pg_dump' ? { stdout: 'pg_dump (PostgreSQL) 17.2' } : { stdout: '' }
    );
    const result = await resolvePgDumpBinary(17);
    expect(result.binary).toBe('pg_dump');
    expect(result.satisfies).toBe(true);
  });

  it('falls back to bare pg_dump (no discovery) when the server version is unknown', async () => {
    const result = await resolvePgDumpBinary(null);
    expect(result).toEqual({ binary: 'pg_dump', satisfies: true });
    // Unknown version + no override ⇒ skip discovery I/O entirely.
    expect(execFileAsync).not.toHaveBeenCalled();
  });
});

describe('resolvePsqlBinary', () => {
  beforeEach(() => {
    vi.stubEnv('PORTOS_PSQL', undefined);
    readdir.mockReset().mockResolvedValue([]);
    execFileAsync.mockReset().mockResolvedValue({ stdout: '' });
  });
  afterEach(() => vi.unstubAllEnvs());

  it('honors PORTOS_PSQL without probing installed clients', async () => {
    vi.stubEnv('PORTOS_PSQL', '/custom/bin/psql');
    await expect(resolvePsqlBinary(17)).resolves.toBe('/custom/bin/psql');
    expect(readdir).not.toHaveBeenCalled();
    expect(execFileAsync).not.toHaveBeenCalled();
  });

  it.each([
    ['/opt/homebrew/opt', 'postgresql@17'],
    ['/usr/local/opt', 'postgresql@17'],
    ['/Applications/Postgres.app/Contents/Versions', '17'],
  ])('discovers psql under %s when it is missing from PATH', async (directory, entry) => {
    const installed = `${directory}/${entry}/bin/psql`;
    readdir.mockImplementation(async dir => dir === directory ? [entry] : []);
    execFileAsync.mockImplementation(async binary => {
      if (posixPath(binary) === installed) return { stdout: 'psql (PostgreSQL) 17.12' };
      throw Object.assign(new Error('not installed'), { code: 'ENOENT' });
    });
    expect(posixPath(await resolvePsqlBinary(17))).toBe(installed);
  });

  it.each([
    ['16.12', 17],
    ['17.5', 17],
    ['16.12', 19],
  ])('selects the closest available major and latest patch with PATH %s and server %s', async (pathVersion, serverMajor) => {
    readdir.mockImplementation(async dir => dir === '/opt/homebrew/opt' ? ['postgresql@17', 'postgresql@18'] : []);
    const versions = {
      psql: pathVersion,
      '/opt/homebrew/opt/postgresql@17/bin/psql': '17.12',
      '/opt/homebrew/opt/postgresql@18/bin/psql': '18.2',
    };
    execFileAsync.mockImplementation(async binary => ({ stdout: `psql (PostgreSQL) ${versions[posixPath(binary)]}` }));
    const expectedMajor = serverMajor === 19 ? 18 : 17;
    expect(posixPath(await resolvePsqlBinary(serverMajor))).toBe(`/opt/homebrew/opt/postgresql@${expectedMajor}/bin/psql`);
  });

  it('falls back to bare psql when no client can be identified', async () => {
    await expect(resolvePsqlBinary(17)).resolves.toBe('psql');
  });
});

describe('PostgreSQL tool TLS policy', () => {
  it('gives the client neither server secrets nor inherited libpq routing', async () => {
    const ambient = ['PRIVACY_VAULT_KEY', 'PORTOS_API_TOKEN', 'OPENAI_API_KEY', 'PGHOSTADDR', 'PGSERVICE', 'PGSERVICEFILE', 'PGOPTIONS'];
    for (const key of ambient) vi.stubEnv(key, 'ambient-value');
    vi.stubEnv('EXAMPLE_LOCALE', 'kept');
    await withPgToolEnv({ password: 'example' }, env => {
      for (const key of ambient) expect(env).not.toHaveProperty(key);
      expect(env).toMatchObject({ PGPASSWORD: 'example', EXAMPLE_LOCALE: 'kept' });
    });
    vi.unstubAllEnvs();
  });

  it('uses explicit trust roots for verified TLS and preserves direct negotiation', async () => {
    await withPgToolEnv({ password: 'example', ssl: true, sslnegotiation: 'direct' }, env => {
      expect(env).toMatchObject({ PGPASSWORD: 'example', PGSSLMODE: 'verify-full', PGSSLNEGOTIATION: 'direct' });
      expect(env.PGSSLROOTCERT).toMatch(/roots.pem$/);
    });
  });

  it('requires encrypted no-verify TLS without loading ambient root certificates', async () => {
    await withPgToolEnv({ ssl: { rejectUnauthorized: false } }, env => {
      expect(env.PGSSLMODE).toBe('require');
      expect(env.PGSSLROOTCERT).toMatch(/portos-unused-root-.*\.crt$/);
    });
  });

  it('refuses inline certificates rather than discarding the pool authentication policy', async () => {
    await expect(withPgToolEnv({ ssl: { ca: 'example-ca' } }, () => {})).rejects.toThrow('inline pool TLS');
  });
});

describe('managed PostgreSQL TLS roots', () => {
  it('removes the private trust file when the child callback rejects', async () => {
    const { readFile, stat } = await import('node:fs/promises');
    let path;
    await expect(withPgToolEnv({ ssl: true }, async env => {
      path = env.PGSSLROOTCERT;
      expect(await readFile(path, 'utf8')).toContain('BEGIN CERTIFICATE');
      // Windows does not expose POSIX permission bits.
      if (process.platform !== 'win32') expect((await stat(path)).mode & 0o777).toBe(0o600);
      throw new Error('example spawn failure');
    })).rejects.toThrow('example spawn failure');
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
