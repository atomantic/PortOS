// Runs the real scripts/db.sh status and setup-native paths against stubbed
// executables in a temporary root (#28028). `status` must probe the configured
// native port before falling back to discovery, never report the Docker port as
// the system server, and leave setup-native endpoint selection untouched. pg_isready
// answers only on the ports named in STUB_READY_PORTS. No real PostgreSQL or Docker
// is reached: docker, psql, pg_isready, pg_ctl and uname are stubs ahead of the
// system directories on PATH.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const here = import.meta.dirname;

const LOGGING_STUB = (name) => `#!/bin/sh
echo "${name} $*" >> "$STUB_LOG"
exit 0
`;

function writeStub(binDir, name, body) {
  const path = join(binDir, name);
  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

describe.skipIf(process.platform === 'win32')('scripts/db.sh status native port probe', () => {
  let root;
  let stubLog;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'portos-db-status-port-'));
    mkdirSync(join(root, 'scripts', 'lib'), { recursive: true });
    copyFileSync(join(here, 'lib', 'envFile.cjs'), join(root, 'scripts', 'lib', 'envFile.cjs'));
    copyFileSync(join(here, 'lib', 'databaseSettings.cjs'), join(root, 'scripts', 'lib', 'databaseSettings.cjs'));
    copyFileSync(join(here, 'lib', 'readDbCliConfig.cjs'), join(root, 'scripts', 'lib', 'readDbCliConfig.cjs'));
    copyFileSync(join(here, 'db.sh'), join(root, 'scripts', 'db.sh'));
    writeFileSync(join(root, 'package.json'), '{"type":"module"}');
    const binDir = join(root, 'bin');
    mkdirSync(binDir);
    symlinkSync(process.execPath, join(binDir, 'node'));
    for (const name of ['psql', 'systemctl', 'sudo', 'pg_ctl']) writeStub(binDir, name, LOGGING_STUB(name));
    writeStub(binDir, 'docker', LOGGING_STUB('docker'));
    // Answers only on the ports listed in STUB_READY_PORTS (space-separated).
    writeStub(binDir, 'pg_isready', `#!/bin/sh
echo "pg_isready $*" >> "$STUB_LOG"
port=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-p" ]; then port="$2"; fi
  shift
done
case " \${STUB_READY_PORTS:-} " in *" $port "*) exit 0 ;; esac
exit 2
`);
    writeStub(binDir, 'uname', '#!/bin/sh\necho Linux\n');
    stubLog = join(root, 'stub.log');
    writeFileSync(join(root, '.env'), 'PGMODE=docker\n');
    writeFileSync(stubLog, '');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  // Default: Docker is the active backend and the server exports PGPORT=5561.
  const run = (action, overrides) => spawnSync('bash', [join(root, 'scripts', 'db.sh'), action], {
    cwd: root,
    encoding: 'utf8',
    timeout: 10_000,
    env: {
      PATH: `${join(root, 'bin')}:/usr/bin:/bin`,
      HOME: root,
      TMPDIR: root,
      STUB_LOG: stubLog,
      PGMODE: 'docker',
      PGPORT: '5561',
      PGHOST: 'localhost',
      PGPASSWORD: 'test-only',
      PORTOS_BREW_PG_PREFIXES: join(root, 'no-brew-prefix'),
      STUB_READY_PORTS: '',
      ...overrides,
    },
  });

  const probes = () => readFileSync(stubLog, 'utf8').split('\n').filter(line => line.startsWith('pg_isready '));

  it('reports the configured native port when it answers, even though 5432 also answers', () => {
    const result = run('status', { PORTOS_NATIVE_PGPORT: '6543', STUB_READY_PORTS: '6543 5432' });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('System PostgreSQL is running on port 6543');
    expect(result.stdout).not.toContain('System PostgreSQL is running on port 5432');
    expect(probes()[0]).toMatch(/-p 6543\b/);
  });

  it('falls back to discovery when the configured port does not answer', () => {
    const result = run('status', { PORTOS_NATIVE_PGPORT: '6543', STUB_READY_PORTS: '5432' });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('System PostgreSQL is running on port 5432');
    expect(probes().map(line => line.match(/-p (\d+)/)?.[1])).toEqual(['6543', '5432']);
  });

  it('reports not running when neither the configured port nor 5432 answers', () => {
    const result = run('status', { PORTOS_NATIVE_PGPORT: '6543', STUB_READY_PORTS: '' });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Native PostgreSQL installed but not running');
    expect(result.stdout).not.toContain('System PostgreSQL is running');
  });

  it('keeps the output unchanged without a custom port', () => {
    const result = run('status', { PGPORT: '', PORTOS_NATIVE_PGPORT: '', STUB_READY_PORTS: '5432' });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('System PostgreSQL is running on port 5432');
    expect(probes().map(line => line.match(/-p (\d+)/)?.[1])).toEqual(['5432']);
  });

  it('never reports the Docker port when an exported PGPORT names it', () => {
    // PGPORT=5561 is the Docker endpoint, so the native probe is skipped and
    // discovery only checks 5432, which does not answer.
    const result = run('status', { STUB_READY_PORTS: '5561' });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('System PostgreSQL is running');
    expect(result.stdout).toContain('Native PostgreSQL installed but not running');
    expect(probes().map(line => line.match(/-p (\d+)/)?.[1])).toEqual(['5432']);
  });

  it('never reports the Docker port found by discovery', () => {
    // Docker listens on 5432 here, so discovery finds the Docker endpoint.
    const result = run('status', { PGPORT_DOCKER: '5432', PORTOS_NATIVE_PGPORT: '6543', STUB_READY_PORTS: '5432' });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain('System PostgreSQL is running');
    expect(result.stdout).toContain('Native PostgreSQL installed but not running');
  });

  it('setup-native provisions the selected endpoint without probing the status port', () => {
    const result = run('setup-native', { PORTOS_NATIVE_PGPORT: '6543', STUB_READY_PORTS: '6543 5432' });

    expect(result.stdout).toContain('PostgreSQL already running at localhost:6543');
    expect(readFileSync(stubLog, 'utf8')).not.toMatch(/-p 5432\b/);
  });

  it('setup-native keeps discovery when no endpoint is selected', () => {
    // An inherited PGHOST also selects an endpoint, so clear it to reach discovery.
    const result = run('setup-native', { PGHOST: '', PGPORT: '', PORTOS_NATIVE_PGPORT: '', STUB_READY_PORTS: '5432' });

    expect(result.stdout).toContain('System PostgreSQL already running on port 5432');
  });
});
