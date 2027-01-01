// Exercises setup-image-video.sh through the shared shell fixture.
import { REQUIREMENTS_DIR, SETUP_SCRIPT, createTempRoot, installFlags, installTestHooks, source } from './setup-image-video.testFixtures.js';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveBashBinary } from '../server/lib/bashResolver.js';
import { BYOV_RUNTIME_INFO } from '../server/services/videoGen/runtimes.js';

installTestHooks();

// The legacy INSTALL_VIDEO path used to resolve unpinned mlx_vlm / torch /
// diffusers at install time (#15654). It now installs only the hash-pinned
// lock on Apple Silicon and refuses every other host with a precise report.
describe('legacy INSTALL_VIDEO installs only hash-pinned locks', () => {
  const block = source.slice(source.indexOf('if [[ "$INSTALL_VIDEO" == "1" ]]; then'), source.indexOf('INSTALL_LTX2="${INSTALL_LTX2:-0}"'));

  it('installs the mflux-video lock with --require-hashes --no-deps and never by bare package name', () => {
    expect(block).toContain('VIDEO_LOCK="$SCRIPT_DIR/ml/requirements/requirements-mflux-video-mlx.lock.txt"');
    expect(block).toContain('pip install --user --require-hashes --no-deps --only-binary :all: -r "$VIDEO_LOCK"');
    // Removing the wrong `mlx_video` namesake must be followed by a force-reinstall of the real package's own files.
    expect(block).toMatch(/--require-hashes --no-deps --only-binary :all: --force-reinstall -r "\$VIDEO_SELF_REQ" \|\| VIDEO_STATUS=\$\?[\s\S]*-r "\$VIDEO_LOCK" \|\| VIDEO_STATUS=\$\?/);
    // A failed install must stop setup, not be masked by the temp-file cleanup.
    expect(block).toContain('[[ "$VIDEO_STATUS" == "0" ]] || exit "$VIDEO_STATUS"');
    expect(existsSync(join(REQUIREMENTS_DIR, 'requirements-mflux-video-mlx.lock.txt'))).toBe(true);
    expect(block).not.toMatch(/pip install --upgrade/);
    expect(block).not.toMatch(/^\s+(torch|diffusers|accelerate|mlx_vlm|mlx) *\\?$/m);
  });

  it('omits unused sentencepiece and protobuf from the mflux-video lock', () => {
    const lock = readFileSync(join(REQUIREMENTS_DIR, 'requirements-mflux-video-mlx.lock.txt'), 'utf8');
    expect(lock).not.toMatch(/^(?:sentencepiece|protobuf)==/m);
  });

  it('refuses hosts without a lock instead of falling back to an unpinned install', () => {
    expect(block).toContain('has no hash-pinned lock for this platform');
    expect(block).toContain('exit 1');
  });
});

// `uv pip install` picks its target interpreter from VIRTUAL_ENV, then
// CONDA_PREFIX, and only then the cwd's .venv. On a machine whose login shell
// activates conda, PortOS inherits CONDA_PREFIX through PM2 and hands it to the
// installer — so a `uv pip install` that relies on cwd discovery installs into
// the user's conda base environment (downgrading torch/transformers/gradio
// there) and leaves the runtime venv empty. The import probe then fails with
// "No module named 'fastvideo'" pointing at a venv nothing was ever written to.
// `uv sync` is not affected: it always resolves the project's own .venv.
describe('uv installs target their own venv, not an inherited one', () => {
  it('bootstraps every bundled uv from the hash-pinned lock, above the wheel traversal and compromised CA fixes', () => {
    // GHSA-hq85-5cpj-mr62 needs 0.13.4; that also includes the entry-point,
    // RECORD, ZIP and TAR extraction fixes. Check every executable install.
    const installs = [...source.matchAll(/pip install[^\n]*-r "\$SCRIPT_DIR\/ml\/requirements\/requirements-uv-bootstrap\.lock\.txt"/g)];
    expect(installs).toHaveLength(1);
    for (const [install] of installs) expect(install).toContain('--require-hashes --no-deps');
    expect(source).not.toMatch(/pip install[^\n]*["']uv==/);
    const pin = readFileSync(join(REQUIREMENTS_DIR, 'requirements-uv-bootstrap.txt'), 'utf8').match(/^uv==(\d+)\.(\d+)\.(\d+)$/m);
    const [major, minor, patch] = pin.slice(1).map(Number);
    expect(major > 0 || minor > 13 || (minor === 13 && patch >= 4)).toBe(true);
    // The tool directory and version probe must track the locked release.
    const version = pin.slice(1).join('.');
    expect(source).not.toContain(`uv-${version}`);
    expect(source).not.toMatch(new RegExp(`uv(?: |-|==)${version.replaceAll('.', '\\.')}`));
    expect(source).toContain('uv-${PORTOS_UV_VERSION}');
    expect(source).toContain('PORTOS_UV_VERSION="$(sed -n');
  });

  it('passes --python to every uv pip install', () => {
    // Every other install in this script runs `<interpreter> -m pip install`,
    // which names its target outright. A bare `pip install` subcommand is uv's,
    // and only uv's needs --python.
    const undirected = source
      .split('\n')
      .filter((line) => /\bpip\s+install\b/.test(line))
      .filter((line) => !/^\s*(#|echo\b)/.test(line) && !line.includes('"Try:'))
      .filter((line) => !/-m\s+pip\s+install\b/.test(line))
      .filter((line) => !line.includes('--python'));

    expect(undirected).toEqual([]);
  });
});

describe('private uv and MLX video lock installation boundary', () => {
  function installer(flag, { privateVersion } = {}) {
    // Spaces exercise quoting of both tool and runtime paths.
    const home = createTempRoot('portos private uv ');
    const log = join(home, 'calls');
    const uv = join(home, 'fake-uv');
    const pip = join(home, 'fake-pip-python');
    const python = join(home, 'bootstrap-python');
    const executable = (path, body) => {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `#!/usr/bin/env bash\nset -eu\n${body}\n`);
      chmodSync(path, 0o755);
    };
    executable(uv, `
if [[ "$1" == --version ]]; then echo 'uv 0.13.7 (fixture)'; exit 0; fi
[[ -z "\${UV_PROJECT+x}\${UV_WORKING_DIR+x}\${UV_NO_BUILD_ISOLATION+x}\${UV_NO_VERIFY_HASHES+x}" ]] || exit 98
[[ "$1" == --no-config ]] || exit 90
shift
cache=1
if [[ "$1" == --no-cache ]]; then cache=0; shift; fi
printf 'private %s\\n' "$*" >> "$LOG"
case "$1" in
  python) echo "$HOME/managed-python" ;;
  venv)
    root="\${@: -1}"
    [[ "$root" == "$PWD/.venv" ]] || exit 96
    mkdir -p "$root/bin"
    printf '#!/usr/bin/env bash\\nexit 0\\n' > "$root/bin/python3"
    chmod +x "$root/bin/python3"
    ;;
  pip)
    [[ "$UV_PROJECT_ENVIRONMENT" == "$PWD/.venv" ]] || exit 96
    case "$2" in
      sync)
        [[ "$cache" == 0 && "$*" == 'pip sync --require-hashes --only-binary :all: --python '"$PWD/.venv/bin/python3 "* && -s "\${@: -1}" ]] || exit 91
        if [[ "\${FAIL_CONNECTION:-0}" == 1 ]]; then echo 'fixture: package index connection refused' >&2; exit 2; fi
        [[ "\${STALE_LOCK:-0}" == 0 ]] || exit 42
        ;;
      install)
        [[ "$cache" == 0 && "$*" == 'pip install --no-deps --only-binary :all: --preview-features build-dependency-hashes --require-build-hashes --build-constraints '*'/requirements-mlx-video-build.lock.txt --python '"$PWD/.venv/bin/python3"' --reinstall '* ]] || exit 97
        [[ "\${FAIL_BUILD:-0}" == 0 ]] || exit 45
        ;;
      check) [[ "$*" == "pip check --python $PWD/.venv/bin/python3" ]] || exit 97 ;;
      *) exit 92 ;;
    esac
    ;;
  *) exit 92 ;;
esac`);
    executable(pip, `
printf 'bootstrap %s\\n' "$*" >> "$LOG"
[[ "$*" == *'--require-hashes --no-deps --only-binary :all:'* && "$*" == *requirements-uv-bootstrap.lock.txt ]] || exit 93
echo 'pip progress on stdout'
[[ "\${FAIL_PIP:-0}" == 0 ]] || exit 43
cp "$UV_FIXTURE" "$(dirname "$0")/uv"`);
    executable(python, `
if [[ "$1" == -c ]]; then
  [[ "\${NO_BOOTSTRAP_MODULES:-0}" == 0 || "$0" == *alternate-python ]]
  exit $?
fi
printf 'base %s\\n' "$*" >> "$LOG"
[[ "$1 $2" == '-m venv' ]] || exit 94
echo 'venv progress on stdout'
[[ "\${FAIL_VENV:-0}" == 0 ]] || exit 44
mkdir -p "\${@: -1}/bin"
cp "$PIP_FIXTURE" "\${@: -1}/bin/python3"`);
    const alternatePython = join(home, 'alternate-python');
    writeFileSync(alternatePython, readFileSync(python));
    chmodSync(alternatePython, 0o755);
    if (privateVersion) executable(join(home, '.portos/tools/uv-0.13.7/bin/uv'), `[[ "$1" == --version ]] || echo 'stale execute' >> "$LOG"; echo 'uv ${privateVersion}'`);
    const run = (extra = {}) => {
      writeFileSync(log, '');
      return spawnSync(resolveBashBinary(), ['-c', `
set -euo pipefail
uname() { if [[ "$1" == -m ]]; then echo arm64; else echo "\${FIXTURE_OS:-Darwin}"; fi; }
uv() { echo 'AMBIENT UV MUST NEVER RUN' >&2; exit 95; }
python3.14() { [[ "\${ALLOW_ALT:-0}" == 1 ]] && "$ALT_PYTHON" "$@"; }
python3.13() { return 1; }
python3.12() { return 1; }
python3.11() { return 1; }
python3.10() { return 1; }
python3.9() { return 1; }
python3.8() { return 1; }
python3() { return 1; }
git() {
  printf 'git %s\\n' "$*" >> "$LOG"
  if [[ "$1" == clone ]]; then
    root="\${@: -1}"
    mkdir -p "$root/.git"
    [[ "\${MISSING_LOCK:-0}" == 1 ]] || touch "$root/uv.lock"
  elif [[ "$*" == *show-ref* ]]; then return 1
  elif [[ "$1" == -C && "$3" == checkout ]]; then
    printf '%s\\n' "\${@: -1}" > "$2/.git/fixture-head"
  elif [[ "$1" == rev-parse ]]; then
    cat .git/fixture-head
  elif [[ "$1" == archive ]]; then
    printf 'archived %s\\n' "$2" >> "$LOG"
    tar -cf - -T /dev/null
  elif [[ "$1" == status && "\${DIRTY_SOURCE:-0}" == 1 ]]; then
    echo ' M uv.lock'
  fi
}
lipo() { return 1; }
source "$1"
`, 'bash', SETUP_SCRIPT], {
        encoding: 'utf8',
        env: {
          ...process.env, ...Object.fromEntries(installFlags.map((name) => [name, '0'])),
          HOME: home, PORTOS_DATA: join(home, 'data'), PYTHON_BIN: python,
          UV_PROJECT_ENVIRONMENT: join(home, 'foreign-env'),
          UV_PROJECT: join(home, 'foreign-project'), UV_WORKING_DIR: join(home, 'foreign-cwd'),
          UV_NO_BUILD_ISOLATION: '1', UV_NO_VERIFY_HASHES: '1',
          LOG: log, UV_FIXTURE: uv, PIP_FIXTURE: pip, ALT_PYTHON: alternatePython, [flag]: '1', ...extra,
        },
      });
    };
    return { run, calls: () => readFileSync(log, 'utf8'), home };
  }

  it.each([
    ['INSTALL_LTX2', /private pip sync .*requirements-ltx23-mlx\.lock\.txt/],
    ['INSTALL_LTX25', /private pip sync .*requirements-ltx25-mlx\.lock\.txt/],
    ['INSTALL_WAN22', /private pip sync .*requirements-wan22-mlx\.lock\.txt/],
  ])('bootstraps private uv and syncs the dependency lock for %s', (flag, syncCall) => {
    const install = installer(flag);
    const fresh = install.run();
    expect(fresh.status, fresh.stderr).toBe(0);
    expect(install.calls()).toContain('bootstrap -m pip install --disable-pip-version-check --require-hashes --no-deps --only-binary :all:');
    expect(install.calls()).toMatch(syncCall);
    if (flag === 'INSTALL_WAN22') {
      expect(install.calls()).toContain(`archived ${BYOV_RUNTIME_INFO.wan22.expectedRevision}\n`);
      expect(install.calls()).toMatch(/--reinstall --no-binary mlx-gen .*\/portos-wan22\.[^/\n]+$/m);
    } else {
      expect(install.calls()).toContain('--reinstall -e packages/ltx-core-mlx -e packages/ltx-pipelines-mlx\n');
    }
    expect(install.calls()).not.toContain('foreign-env');
    const repair = install.run();
    expect(repair.status, repair.stderr).toBe(0);
    expect(install.calls()).not.toContain('bootstrap ');
    expect(install.calls()).toMatch(syncCall);
    const failedLock = install.run({ STALE_LOCK: '1' });
    expect(failedLock.status).toBe(42);
    expect(install.calls()).not.toContain('private pip install');
    expect(failedLock.stdout).not.toContain('venv ready');
    const failedBuild = install.run({ FAIL_BUILD: '1' });
    expect(failedBuild.status).toBe(45);
    expect(failedBuild.stdout).not.toContain('venv ready');
  });

  it('uses a complete alternate Python when the selected system Python lacks bootstrap modules', () => {
    const install = installer('INSTALL_LTX2');
    const result = install.run({ NO_BOOTSTRAP_MODULES: '1', ALLOW_ALT: '1' });
    expect(result.status, result.stderr).toBe(0);
    expect(install.calls()).toContain('bootstrap -m pip install');
    expect(install.calls()).toContain('private pip sync --require-hashes');
  });

  it('explains private-tool network access on LTX-2.5 sync failure and stops before building', () => {
    const install = installer('INSTALL_LTX25');
    const result = install.run({ FAIL_CONNECTION: '1' });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain('fixture: package index connection refused');
    expect(result.stderr).toContain('LTX-2.5 MLX dependency sync failed (exit 2)');
    const shellHome = execFileSync(resolveBashBinary(), ['-c', 'cd -- "$1" && pwd', 'bash', install.home], {
      encoding: 'utf8',
    }).trim();
    expect(result.stderr).toContain(`${shellHome}/.portos/tools/uv-0.13.7/bin/uv`);
    expect(result.stderr).toContain('Little Snitch');
    expect(result.stderr).toContain('pypi.org and files.pythonhosted.org');
    expect(result.stderr).toContain('retry Install/Repair');
    expect(install.calls()).not.toContain('private pip install');
    expect(result.stdout).not.toContain('venv ready');
  });

  it('omits unused GUI opencv-python, fonttools, release HTTP, and hf-transfer packages from the Wan 2.2 MLX lock', () => {
    const lock = readFileSync(join(REQUIREMENTS_DIR, 'requirements-wan22-mlx.lock.txt'), 'utf8');
    const names = new Set(Array.from(lock.matchAll(/^([a-z0-9][a-z0-9._-]*)==/gim), ([, name]) => name.toLowerCase()));
    for (const omitted of ['opencv-python', 'fonttools', 'requests', 'urllib3', 'charset-normalizer', 'hf-transfer']) {
      expect(names.has(omitted), omitted).toBe(false);
    }
    for (const kept of ['av', 'ftfy', 'mlx', 'mlx-metal', 'torch', 'transformers', 'huggingface-hub', 'pillow', 'piexif', 'toml']) {
      expect(names.has(kept), kept).toBe(true);
    }
  });

  it('reports a missing bootstrap prerequisite before mutating the private tool or runtime venv', () => {
    const install = installer('INSTALL_LTX2');
    const result = install.run({ NO_BOOTSTRAP_MODULES: '1' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('needs Python 3.8+ with venv and ensurepip');
    expect(install.calls()).not.toMatch(/^(base |bootstrap |private |stale execute)/m);
    expect(existsSync(join(install.home, '.portos/tools'))).toBe(false);
  });

  it.each([{ MISSING_LOCK: '1' }, { DIRTY_SOURCE: '1' }])('refuses unaudited source inputs before invoking uv (%j)', (failure) => {
    const install = installer('INSTALL_LTX2');
    const result = install.run(failure);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('requires the clean pinned source and uv.lock');
    expect(install.calls()).not.toMatch(/^(base |bootstrap |private )/m);
  });

  it.each([
    [{ FIXTURE_OS: 'Linux' }, 'requires an Apple-Silicon Mac'],
    [{ LTX2_PIN: 'main' }, 'has no audited install profile for revision'],
  ])('refuses an unsupported host or revision before cloning (%j)', (overrides, message) => {
    const install = installer('INSTALL_LTX2');
    const result = install.run(overrides);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(install.calls()).toBe('');
  });

  it.each(['0.13.3', '0.13.70'])('replaces a private uv reporting %s before using it', (privateVersion) => {
    const install = installer('INSTALL_LTX2', { privateVersion });
    const result = install.run();
    expect(result.status, result.stderr).toBe(0);
    expect(install.calls()).toContain('bootstrap ');
    expect(install.calls()).toContain('private pip sync --require-hashes');
  });

  it.each([{ FAIL_VENV: '1' }, { FAIL_PIP: '1' }])('never executes stale uv after failed bootstrap in a command substitution (%j)', (failure) => {
    const install = installer('INSTALL_LTX2', { privateVersion: '0.13.3' });
    const result = install.run(failure);
    expect(result.status).not.toBe(0);
    expect(install.calls()).not.toMatch(/^(private |stale execute)/m);
    expect(result.stdout).not.toContain('venv ready');
  });
});
