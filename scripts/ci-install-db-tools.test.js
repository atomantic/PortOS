import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { readCiJobs } from './lib/ciWorkflowJobs.js';
import { PINNED_DB_IMAGE, PINNED_DB_MAJOR, readPinnedDbMajor } from './lib/dbImage.js';

const script = fileURLToPath(new URL('./ci-install-db-tools.sh', import.meta.url));
const PACKAGE_FILE = 'libcodec2_1_amd64.deb';
const PACKAGE_BYTES = 'verified package';
const COMPANION_FILE = 'libcodec2-extra_1_amd64.deb';
const PACKAGE_HASH = createHash('sha256').update(PACKAGE_BYTES).digest('hex');

const RUNNER_SOURCES = `Types: deb
URIs: http://azure.archive.ubuntu.com/ubuntu/
Suites: noble noble-updates
Components: main universe
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg

Types: deb
URIs: http://security.ubuntu.com/ubuntu/
Suites: noble-security
Components: main universe
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
`;

// Runs the real script against a fake filesystem root and a fake sudo/curl/
// apt-get/timeout on PATH; nothing touches the host's package manager or network.
// `mirror` decides how the fake apt-get behaves:
//   ok         — every source answers promptly
//   slowRunner — the watchdog expires while the Azure mirror is configured
//   dead       — the watchdog expires for every download
//   indexError — APT rejects an index refresh
//   missing    — Ubuntu indexes exist but ffmpeg cannot be resolved
//   noIndexes  — ffmpeg can only be resolved after Ubuntu sources appear
// Inject a Bash clock and watchdog instead of sleeping against 1–3 second
// budgets: startup/source rewriting consumed those budgets under load, and
// macOS does not ship GNU timeout. The real script still computes deadlines.
function run(mirror, cache, { includePostgres = true, event = 'push', stageCache = true, missingTool, ubuntuSources = RUNNER_SOURCES, sourceAppears = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ci-db-tools-'));
  const bin = join(dir, 'bin');
  const root = join(dir, 'root');
  const sourcesFile = join(root, 'etc/apt/sources.list.d/ubuntu.sources');
  const log = join(dir, 'calls');
  const githubPath = join(dir, 'github_path');
  const clock = join(dir, 'clock');
  const bashEnv = join(dir, 'bash-env');
  const archives = join(root, 'var/cache/apt/archives');
  const packageCache = join(dir, 'package-cache');
  writeFileSync(clock, '0\n');
  // Unsetting Bash's special SECONDS turns it into an ordinary variable.
  // DEBUG/functrace refresh it before commands inside bounded() too.
  writeFileSync(bashEnv, `unset SECONDS\nSECONDS=0\nset -T\ntrap 'read -r SECONDS < "$TEST_CLOCK"' DEBUG\n`);
  mkdirSync(bin);
  mkdirSync(archives, { recursive: true });
  mkdirSync(packageCache);
  if (cache === 'warm' || cache === 'corrupt') {
    // Equal size catches the case apt's own existing-archive check accepts.
    writeFileSync(join(packageCache, PACKAGE_FILE), cache === 'warm' ? PACKAGE_BYTES : 'untrusted bytes!');
    writeFileSync(join(packageCache, COMPANION_FILE), PACKAGE_BYTES);
  }
  mkdirSync(join(root, 'etc/apt/sources.list.d'), { recursive: true });
  writeFileSync(join(root, 'etc/os-release'), 'VERSION_CODENAME=noble\n');
  if (ubuntuSources !== null) writeFileSync(sourcesFile, ubuntuSources);
  writeFileSync(join(root, 'etc/apt/sources.list.d/microsoft-prod.list'), 'deb [arch=amd64] https://packages.microsoft.com/ubuntu/24.04/prod noble main\n');
  writeFileSync(join(root, 'etc/apt/sources.list.d/microsoft-prod.sources'), 'Types: deb\nURIs: https://packages.microsoft.com/ubuntu/24.04/prod\nSuites: noble\nComponents: main\n');
  const fake = (name, body) => writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  fake('sudo', 'exec "$@"');
  fake('dpkg-architecture', '[[ "$1" = -qDEB_HOST_MULTIARCH ]] && echo x86_64-linux-gnu');
  fake('dpkg-deb', `
[[ "$1" = --extract && "$(cat "$2")" = '${PACKAGE_BYTES}' ]] || exit 1
echo "extract $(basename "$2")" >> '${log}'
write_tool() {
  local tool="$1" destination="$2" version_flag="$3"
  [[ "$tool" != '${missingTool ?? ''}' ]] || return 0
  mkdir -p "$destination"
  {
    printf '%s\\n' '#!/bin/bash' '[[ "$LD_LIBRARY_PATH" = *"/usr/lib/x86_64-linux-gnu:"* && "$LD_LIBRARY_PATH" = *"/usr/lib/x86_64-linux-gnu/pulseaudio:"* ]] || exit 1'
    printf '[[ "$1" = %q ]] || exit 1\\n' "$version_flag"
    printf "echo 'version %s' >> '%s'\\n" "$tool" '${log}'
  } > "$destination/$tool"
  chmod +x "$destination/$tool"
}
if [[ "$(basename "$2")" = '${PACKAGE_FILE}' ]]; then
  write_tool ffmpeg "$3/usr/bin" -version
else
  write_tool ffprobe "$3/usr/bin" -version
  if ${includePostgres}; then
    for tool in psql pg_dump pg_restore pg_isready; do
      write_tool "$tool" "$3/usr/lib/postgresql/$PG_MAJOR/bin" --version
    done
  fi
fi`);
  // Keep the production GNU sed invocation intact while adapting its in-place
  // flag only inside this synthetic command fixture on macOS.
  fake('sed', 'if [ "$(uname -s)" = Darwin ]; then\n  [ "$1" = "-i" ] && [ "$2" = "-E" ] || exit 2\n  shift 2\n  exec /usr/bin/sed -i "" -E "$@"\nfi\nexec /usr/bin/sed -i -E "$@"');
  fake('curl', `
echo curl >> '${log}'
while [ $# -gt 0 ]; do [ "$1" = -o ] && echo key > "$2"; shift; done`);
  fake('sha256sum', `
echo sha256sum >> '${log}'
if [ "$(uname -s)" = Darwin ]; then exec shasum -a 256 "$@"; fi
exec /usr/bin/sha256sum "$@"`);
  fake('install', `
if [[ "$1 $2 $3" = "-m 644 -t" ]]; then
  target="$4"
  kind=stage
  [[ "$target" != '${archives}' ]] || kind=restore
  echo "$kind $(($# - 5)) files" >> '${log}'
  shift 5
  exec /usr/bin/install -m 644 "$@" "$target"
fi
exec /usr/bin/install "$@"`);
  const stall = { ok: 'false', slowRunner: `grep -q azure '${sourcesFile}'`, dead: 'true' }[mirror];
  fake('timeout', `
[ "$1" = --kill-after=10 ] || exit 2
shift
budget="$1"
echo "timeout $budget" >> '${log}'
[ "$1" -gt 0 ] || exit 2
shift
"$@"
status=$?
if [ "$status" = 124 ]; then
  read -r elapsed < "$TEST_CLOCK"
  echo "$((elapsed + budget))" > "$TEST_CLOCK"
fi
exit "$status"`);
  fake('sleep', `
[[ "$1" = 2 ]] || exit 2
read -r elapsed < "$TEST_CLOCK"
echo "$((elapsed + 2))" > "$TEST_CLOCK"
if ${sourceAppears} || [[ -f '${sourcesFile}' ]]; then
  cat > '${sourcesFile}' <<'EOF'
${RUNNER_SOURCES}EOF
fi`);
  fake('apt-get', `
echo "apt-get $*" >> '${log}'
for arg in "$@"; do
  if [[ "$arg" == Dir::Etc::sourceparts=* ]]; then
    sp="\${arg#Dir::Etc::sourceparts=}"
    if [[ " $* " = *" update "* ]]; then
      echo "sourceparts $(ls -1 "$sp" | tr '\\n' ',')" >> '${log}'
      if [[ -f "$sp/pgdg.list" ]]; then cp "$sp/pgdg.list" '${dir}/pgdg.list'; fi
      if [[ -f "$sp/ubuntu-official.sources" ]]; then cp "$sp/ubuntu-official.sources" '${dir}/official.sources'; fi
    fi
  fi
done
if ${stall ?? 'false'}; then exit 124; fi
if [[ " $* " = *" update "* && '${mirror}' = indexError ]]; then
  echo 'E: Failed to fetch an index' >&2
  exit 100
fi
if [[ " $* " = *" indextargets "* ]]; then
  [[ " $* " = *"Origin: Ubuntu Identifier: Packages"* ]] || exit 2
  if [[ -s "$sp/ubuntu.sources" || -s "$sp/ubuntu-official.sources" ]]; then echo 'Origin: Ubuntu'; fi
  exit 0
fi
if [[ " $* " = *" --print-uris "* ]] &&
  { [[ '${mirror}' = missing ]] || [[ '${mirror}' = noIndexes && ! -s "$sp/ubuntu.sources" && ! -s "$sp/ubuntu-official.sources" ]]; }; then
  echo 'E: Unable to locate package ffmpeg' >&2
  exit 100
fi
if [[ " $* " = *" --print-uris "* ]]; then
  for file in '${PACKAGE_FILE}' '${COMPANION_FILE}'; do
    echo "'https://example.com/$file' $file ${PACKAGE_BYTES.length} SHA256:${PACKAGE_HASH}"
  done
elif [[ " $* " = *" --download-only "* ]]; then
  for file in '${PACKAGE_FILE}' '${COMPANION_FILE}'; do
    if [[ ! -f '${archives}/'"$file" ]]; then
      echo "download $file" >> '${log}'
      printf '%s' '${PACKAGE_BYTES}' > '${archives}/'"$file"
    fi
  done
  mkdir -p '${archives}/partial'
  echo incomplete > '${archives}/partial/unfinished.deb'
elif [[ " $* " = *" --no-download "* ]]; then
  [[ "$DEBIAN_FRONTEND $NEEDRESTART_MODE $NEEDRESTART_SUSPEND" = "noninteractive l 1" ]] || exit 1
  for file in '${PACKAGE_FILE}' '${COMPANION_FILE}'; do
    [[ "$(cat '${archives}/'"$file")" = '${PACKAGE_BYTES}' ]] || exit 1
  done
fi`);

  const result = spawnSync('/bin/bash', [script], {
    encoding: 'utf8',
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      APT_ROOT: root,
      BASH_ENV: bashEnv,
      TEST_CLOCK: clock,
      RUNNER_TEMP: dir,
      ...(includePostgres ? { PG_MAJOR: '17' } : { INCLUDE_POSTGRES: 'false' }),
      GITHUB_PATH: githubPath,
      GITHUB_EVENT_NAME: event,
      ...(cache ? { APT_PACKAGE_CACHE: packageCache } : {}),
      ...(stageCache ? { APT_STAGE_CACHE: 'true' } : {}),
    },
  });
  const read = (file) => readFileSync(file, { encoding: 'utf8', flag: 'a+' });
  const pgdg = join(dir, 'pgdg.list');
  const out = {
    ...result,
    budgets: read(log).split('\n').filter((line) => line.startsWith('timeout ')).map((line) => Number(line.split(' ')[1])),
    rawCalls: read(log).split('\n').filter((line) => line.startsWith('apt-get ')),
    calls: read(log).split('\n').filter((line) => line.startsWith('apt-get ')).map((line) => line.replace(/ -o \S+/g, '')),
    sourceparts: read(log).split('\n').filter((line) => line.startsWith('sourceparts ')).map((line) => line.slice('sourceparts '.length).split(',').filter(Boolean).sort()),
    sources: read(sourcesFile),
    official: existsSync(join(dir, 'official.sources')) ? read(join(dir, 'official.sources')) : null,
    pgdg: existsSync(pgdg) ? read(pgdg) : null,
    fetchedPgKey: read(log).includes('curl'),
    githubPath: read(githubPath),
    downloaded: read(log).split('\n').filter(line => line.startsWith('download ')),
    checksumCalls: read(log).split('\n').filter(line => line === 'sha256sum').length,
    restoreCalls: read(log).split('\n').filter(line => line.startsWith('restore ')),
    extracted: read(log).split('\n').filter(line => line.startsWith('extract ')),
    verifiedTools: read(log).split('\n').filter(line => line.startsWith('version ')).map(line => line.slice('version '.length)),
    stageCalls: read(log).split('\n').filter(line => line.startsWith('stage ')),
    cachedPackage: read(join(packageCache, PACKAGE_FILE)),
    cachedPartial: existsSync(join(packageCache, 'unfinished.deb')),
  };
  rmSync(dir, { recursive: true, force: true });
  return out;
}

const INSTALL_FROM_CACHE = 'apt-get install -y --no-install-recommends --no-download postgresql-client-17 ffmpeg';

describe.skipIf(process.platform === 'win32')('CI DB tool installation', () => {
  it('installs the service-major client from the signed PostgreSQL repository', () => {
    const result = run('ok');
    expect(result.status, result.stderr).toBe(0);
    expect(result.pgdg).toBe('deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt noble-pgdg main\n');
    expect(result.rawCalls[0]).toContain('-o Acquire::Languages=none');
    expect(result.rawCalls.at(-1)).toContain('-o Dpkg::Options::=--force-unsafe-io');
    expect(result.sourceparts).toEqual([['pgdg.list', 'ubuntu.sources']]);
    for (const call of result.rawCalls) expect(call).toContain('-o Dir::Etc::sourceparts=');
    expect(result.calls).toEqual([
      'apt-get update --error-on=any',
      'apt-get --print-uris install -y --no-install-recommends postgresql-client-17 ffmpeg',
      'apt-get install -y --no-install-recommends --download-only postgresql-client-17 ffmpeg',
      INSTALL_FROM_CACHE,
    ]);
    expect(result.sources).toBe(RUNNER_SOURCES);
    expect(result.githubPath).toBe('/usr/lib/postgresql/17/bin\n');
  });

  it('installs ffmpeg without fetching the PostgreSQL key, adding PGDG, or exposing its binaries', () => {
    const result = run('ok', 'cold', { includePostgres: false });
    expect(result.status, result.stderr).toBe(0);
    expect(result.fetchedPgKey).toBe(false);
    expect(result.pgdg).toBeNull();
    expect(result.rawCalls[0]).toContain('-o Acquire::Languages=none');
    expect(result.sourceparts).toEqual([['ubuntu.sources']]);
    expect(result.calls).toEqual([
      'apt-get update --error-on=any',
      'apt-get --print-uris install -y --no-install-recommends ffmpeg',
      'apt-get install -y --no-install-recommends --download-only ffmpeg',
      'apt-get install -y --no-install-recommends --no-download ffmpeg',
    ]);
    expect(result.sources).toBe(RUNNER_SOURCES);
    expect(result.githubPath).toBe('');
  });

  it('recovers from a stalled runner mirror through the official archive, keeping signing', () => {
    const result = run('slowRunner', 'cold');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('APT index refresh exceeded the 15s runner mirror budget');
    expect(result.stdout).toContain('switching to https://archive.ubuntu.com/ubuntu/');
    expect(result.sources).toBe(RUNNER_SOURCES.replace('http://azure.archive.ubuntu.com/ubuntu/', 'https://archive.ubuntu.com/ubuntu/'));
    expect(result.sources).toContain('Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg');
    expect(result.rawCalls.some((call) => call.includes('-o Acquire::ForceHash=sha256') && call.includes('--print-uris'))).toBe(true);
    expect(result.calls).toEqual([
      'apt-get update --error-on=any',
      'apt-get update --error-on=any',
      'apt-get --print-uris install -y --no-install-recommends postgresql-client-17 ffmpeg',
      'apt-get install -y --no-install-recommends --download-only postgresql-client-17 ffmpeg',
      INSTALL_FROM_CACHE,
    ]);
    // The primary stall spends 15s of fake time, leaving 375s of the one
    // total deadline for all fallback commands (no per-command reset).
    expect(result.budgets).toEqual([15, 375, 375, 375]);
    expect(result.githubPath).toBe('/usr/lib/postgresql/17/bin\n');

    // Mirror failover also works with Ubuntu-only source filtering and warm signed-index cache verification.
    const browser = run('slowRunner', 'warm', { includePostgres: false });
    expect(browser.status, browser.stderr).toBe(0);
    expect(browser.sourceparts).toEqual([['ubuntu.sources'], ['ubuntu.sources']]);
    expect(browser.budgets).toEqual([15, 375, 375]);
    expect(browser.checksumCalls).toBe(1);
    expect(browser.downloaded).toEqual([]);
  });

  it('reports a failed index refresh before resolving packages or reading cached bytes', () => {
    const result = run('indexError', 'warm');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('APT index refresh failed (exit 100)');
    expect(result.stderr).toContain('Recognized Ubuntu source-parts files: 1');
    expect(result.stderr).toContain('replaceable runner mirror URI match: yes');
    expect(result.calls).toEqual(['apt-get update --error-on=any']);
    expect(result.checksumCalls).toBe(0);
    expect(result.stdout).not.toContain('switching');
  });

  it.each(['', null])('re-reads runner sources within the original primary deadline (initial source=%j)', (ubuntuSources) => {
    const result = run('noIndexes', 'cold', { includePostgres: false, ubuntuSources, sourceAppears: true });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('re-reading runner sources after 2s');
    expect(result.sources).toBe(RUNNER_SOURCES);
    expect(result.official).toBeNull();
    expect(result.sourceparts).toEqual([ubuntuSources === null ? [] : ['ubuntu.sources'], ['ubuntu.sources']]);
    expect(result.budgets).toEqual([15, 15, 15, 15, 13, 13, 13]);
  });

  it.each([true, false])('uses signed official Ubuntu sources when the runner has none (PGDG=%s)', (includePostgres) => {
    const result = run('noIndexes', 'cold', { includePostgres, ubuntuSources: null });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('switching to signed official sources');
    const pgdg = includePostgres ? ['pgdg.list'] : [];
    expect(result.sourceparts).toEqual([pgdg, pgdg, [...pgdg, 'ubuntu-official.sources']]);
    expect(result.sources).toBe('');
    expect(result.official).toBe(`Types: deb
URIs: https://archive.ubuntu.com/ubuntu/
Suites: noble noble-updates
Components: main restricted universe multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg

Types: deb
URIs: https://security.ubuntu.com/ubuntu/
Suites: noble-security
Components: main restricted universe multiverse
Signed-By: /usr/share/keyrings/ubuntu-archive-keyring.gpg
`);
    expect(result.budgets).toEqual([15, 15, 15, 15, 13, 13, 13, 388, 388, 388]);
    expect(result.rawCalls.at(-1)).toContain('Dir::Etc::sourcelist=/dev/null');
    expect(result.calls.filter((call) => call.includes('update'))).toEqual(Array(3).fill('apt-get update --error-on=any'));
  });

  it('fails fast when ffmpeg cannot be resolved with Ubuntu indexes present', () => {
    const result = run('missing', 'warm', { includePostgres: false });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('APT package resolution failed (exit 100)');
    expect(result.stderr).toContain('Recognized Ubuntu source-parts files: 1');
    expect(result.stderr).toContain('replaceable runner mirror URI match: yes');
    expect(result.calls).toEqual([
      'apt-get update --error-on=any',
      'apt-get --print-uris install -y --no-install-recommends ffmpeg',
      'apt-get indextargets Origin: Ubuntu Identifier: Packages',
    ]);
    expect(result.checksumCalls).toBe(0);
    expect(result.stdout).not.toContain('re-reading');
    expect(result.official).toBeNull();
  });

  it('fails as an installation failure once the whole budget is spent', () => {
    const result = run('dead', 'warm');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('::error title=CI tool installation failed::');
    expect(result.stderr).toContain('within 390s');
    expect(result.budgets).toEqual([15, 375]);
    expect(result.calls).not.toContain(INSTALL_FROM_CACHE);
    expect(result.githubPath).toBe('');
  });

  it('saves complete downloads on a cold cache and reuses verified bytes on a warm cache', () => {
    const cold = run('ok', 'cold');
    expect(cold.status, cold.stderr).toBe(0);
    expect(cold.downloaded).toEqual([`download ${PACKAGE_FILE}`, `download ${COMPANION_FILE}`]);
    expect(cold.checksumCalls).toBe(0);
    expect(cold.budgets).toEqual([15, 15, 15]);
    expect(cold.stageCalls).toEqual(['stage 2 files']);
    expect(cold.cachedPackage).toBe(PACKAGE_BYTES);
    expect(cold.cachedPartial).toBe(false);

    const warm = run('ok', 'warm');
    expect(warm.status, warm.stderr).toBe(0);
    expect(warm.downloaded).toEqual([]);
    expect(warm.checksumCalls).toBe(1);
    expect(warm.restoreCalls).toEqual([]);
    expect(warm.extracted.sort()).toEqual([`extract ${COMPANION_FILE}`, `extract ${PACKAGE_FILE}`]);
    expect(warm.verifiedTools).toEqual(['ffmpeg', 'ffprobe', 'psql', 'pg_dump', 'pg_restore', 'pg_isready']);
    expect(warm.githubPath).toMatch(/\/portos-ci-tools\.[^/]+\/bin\n$/);
    expect(warm.stdout).toContain(`Reused verified APT package ${PACKAGE_FILE}`);
    expect(warm.calls).toEqual([
      'apt-get update --error-on=any',
      'apt-get --print-uris install -y --no-install-recommends postgresql-client-17 ffmpeg',
    ]);
    expect(warm.budgets).toEqual([15, 15]);
    expect(warm.pgdg).toContain('[signed-by=');
  });

  it('stages no archives unless this job is the designated cache writer', () => {
    const result = run('ok', 'cold', { stageCache: false });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stageCalls).toEqual([]);
  });

  it('uses a verified PR cache hit and skips outbound staging on both hits and misses', () => {
    for (const cache of ['cold', 'warm']) {
      const result = run('ok', cache, { includePostgres: false, event: 'pull_request' });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stageCalls).toEqual([]);
      if (cache === 'cold') {
        expect(result.restoreCalls).toEqual([]);
        expect(result.extracted).toEqual([]);
        expect(result.downloaded).toEqual([`download ${PACKAGE_FILE}`, `download ${COMPANION_FILE}`]);
      } else {
        expect(result.restoreCalls).toEqual([]);
        expect(result.extracted.sort()).toEqual([`extract ${COMPANION_FILE}`, `extract ${PACKAGE_FILE}`]);
        expect(result.downloaded).toEqual([]);
        expect(result.verifiedTools).toEqual(['ffmpeg', 'ffprobe']);
        expect(result.githubPath).toMatch(/\/portos-ci-tools\.[^/]+\/bin\n$/);
        expect(result.calls).toEqual([
          'apt-get update --error-on=any',
          'apt-get --print-uris install -y --no-install-recommends ffmpeg',
        ]);
      }
    }
  });

  it('uses system APT if the private runtime cannot execute both tools', () => {
    const result = run('ok', 'warm', { includePostgres: false, missingTool: 'ffprobe' });
    expect(result.status, result.stderr).toBe(0);
    expect(result.extracted).toHaveLength(2);
    expect(result.restoreCalls).toEqual(['restore 2 files']);
    expect(result.calls.at(-1)).toBe('apt-get install -y --no-install-recommends --no-download ffmpeg');
    expect(result.githubPath).toBe('');
  });

  it('uses system APT if any PostgreSQL tool fails private-runtime verification', () => {
    const result = run('ok', 'warm', { missingTool: 'pg_isready' });
    expect(result.status, result.stderr).toBe(0);
    expect(result.verifiedTools).toEqual(['ffmpeg', 'ffprobe', 'psql', 'pg_dump', 'pg_restore']);
    expect(result.restoreCalls).toEqual(['restore 2 files']);
    expect(result.calls.at(-1)).toBe(INSTALL_FROM_CACHE);
    expect(result.githubPath).toBe('/usr/lib/postgresql/17/bin\n');
  });

  it('downloads a replacement for a same-size cache entry that fails signed-index hash verification', () => {
    const result = run('ok', 'corrupt');
    expect(result.status, result.stderr).toBe(0);
    expect(result.downloaded).toEqual([`download ${PACKAGE_FILE}`]);
    expect(result.extracted).toEqual([]);
    expect(result.checksumCalls).toBe(1);
    expect(result.restoreCalls).toEqual(['restore 1 files']);
    expect(result.stdout).toContain('Ignoring invalid cached APT package');
    expect(result.cachedPackage).toBe(PACKAGE_BYTES);
    const browser = run('ok', 'corrupt', { includePostgres: false, event: 'pull_request' });
    expect(browser.status, browser.stderr).toBe(0);
    expect(browser.extracted).toEqual([]);
    expect(browser.downloaded).toEqual([`download ${PACKAGE_FILE}`]);
  });

  it('installs the service-major PostgreSQL client for the DB job and ffmpeg alone for browser', () => {
    // The DB service image is the compose pin (ci.yml's impact job prints it).
    const serviceMajor = PINNED_DB_IMAGE.match(/:pg(\d+)@/)?.[1];
    expect(serviceMajor).toBeTruthy();
    expect(PINNED_DB_MAJOR).toBe(Number(serviceMajor));
    expect(readPinnedDbMajor('services:\n  postgres:\n    image: pgvector/pgvector:pg19@sha256:abc\n')).toBe(19);
    // Both jobs install through the db-tools action; the expanded steps reflect
    // each caller's inputs and the defaults.
    const jobs = readCiJobs();
    for (const id of ['database', 'browser']) {
      const body = jobs[id];
      expect(body, id).toContain('uses: ./.github/actions/db-tools');
      const identify = body.split('- name: Identify APT package cache\n')[1].split(/\n {6}- /)[0];
      const cache = body.split('- name: Restore APT package downloads\n')[1].split(/\n {6}- /)[0];
      const save = body.split('- name: Save APT package downloads\n')[1].split(/\n {6}- /)[0];
      const install = body.split('- name: Install the selected tools\n')[1].split(/\n {6}- /)[0];
      for (const step of [identify, install]) {
        if (id === 'database') {
          expect(step).toContain('PG_MAJOR: ${{ needs.impact.outputs.db_major }}');
          expect(step).toContain('INCLUDE_POSTGRES: true');
        } else {
          expect(step).toContain("INCLUDE_POSTGRES: 'false'");
        }
      }
      expect(identify).toContain('. /etc/os-release');
      expect(identify).toContain('prefix="apt-debs-v1-${ID}-${VERSION_ID}-$(dpkg --print-architecture)-${toolset}-"');
      expect(identify).toContain('echo "prefix=$prefix" >> "$GITHUB_OUTPUT"');
      expect(identify).toContain('echo "key=${prefix}$(date -u +%Y%m%d)" >> "$GITHUB_OUTPUT"');
      expect(cache).toContain('uses: actions/cache/restore@');
      expect(save).toContain('uses: actions/cache/save@');
      expect(save).toContain("if: inputs.save-cache == 'true' && github.event_name != 'pull_request'");
      expect(save).toContain("steps.apt-restore.outputs.cache-hit != 'true'");
      expect(cache).toContain('path: ${{ runner.temp }}/portos-apt-packages/*.deb');
      expect(cache).toContain('key: ${{ steps.apt-cache.outputs.key }}');
      expect(cache).toContain('restore-keys: ${{ steps.apt-cache.outputs.prefix }}');
      expect(install).toContain('APT_PACKAGE_CACHE: ${{ runner.temp }}/portos-apt-packages');
      // Exactly one writer: the database job, or the first browser shard that runs (expanded input).
      expect(install).toContain(`APT_STAGE_CACHE: ${id === 'database' ? "'true'" : '${{ matrix.shard == fromJSON(needs.impact.outputs.browser_shards)[0] }}'}`);
      expect(install).toContain('run: bash scripts/ci-install-db-tools.sh');
      expect(install).not.toContain('if:');
      expect(body.indexOf('- name: Restore APT package downloads')).toBeLessThan(body.indexOf('- name: Install the selected tools'));
      expect(body.indexOf('- name: Install the selected tools')).toBeLessThan(body.indexOf('- name: Save APT package downloads'));
    }
    expect(jobs.database).toContain('pg-major: ${{ needs.impact.outputs.db_major }}');
    expect(jobs.database).toContain('Provision test database (portos_test)\n        if: fromJSON(steps.db-plan.outputs.remaining) > 0');
    expect(jobs.database).toContain('Run DB-backed tests (portos_test)\n        id: db-tests\n        if: fromJSON(steps.db-plan.outputs.remaining) > 0');
  });
});
