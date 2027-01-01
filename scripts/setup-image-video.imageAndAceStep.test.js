// Exercises setup-image-video.sh through the shared shell fixture.
import { REPO_ROOT, REQUIREMENTS_DIR, createTempRoot, installTestHooks, lockedCudaInstaller, source } from './setup-image-video.testFixtures.js';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveBashBinary } from '../server/lib/bashResolver.js';

installTestHooks();

// The staging helper lives outside the install sections, so harnesses load it too.
const stagingHelper = source.slice(source.indexOf('install_staged_acestep() {'), source.indexOf('\n}\n', source.indexOf('install_staged_acestep() {')) + 3);

// A real git checkout standing in for an upstream ACE-Step clone, so the
// staged `git archive` runs for real.
function makeUpstream(root, files) {
  const repo = join(root, 'upstream');
  mkdirSync(repo, { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(join(repo, name), text);
  // No auto maintenance: `git commit` detaches it, and callers cpSync this repo
  // while it may still create and remove .git/objects/maintenance.lock (#28187).
  const config = ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0'];
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', [...config, 'add', '-A'], { cwd: repo });
  execFileSync('git', [...config, 'commit', '-q', '-m', 'upstream'], { cwd: repo });
  return repo;
}

describe('shared mflux Apple Silicon install is hash-pinned', () => {
  const scriptDir = join(REPO_ROOT, 'scripts').split(sep).join('/');
  const lockPath = `${scriptDir}/ml/requirements/requirements-mflux-mlx.lock.txt`;
  const lock = readFileSync(lockPath, 'utf8');
  const directPins = readFileSync(join(REQUIREMENTS_DIR, 'requirements-mflux-mlx.txt'), 'utf8');
  const block = source.slice(source.indexOf('if [[ "$INSTALL_MFLUX" == "1" ]]; then'), source.indexOf('if [[ "$INSTALL_VIDEO" == "1" ]]; then'));

  // Run the real install block on "Apple Silicon" with a fake interpreter and
  // uv that record every call, so the branch logic and the mflux-only
  // requirement extraction are exercised rather than pattern-matched.
  const runBlock = ({ oldPython, appleSilicon = true }) => {
    const dir = createTempRoot('portos-mflux-');
    const log = join(dir, 'calls.log');
    const fakePython = join(dir, 'python3');
    writeFileSync(fakePython, `#!/bin/bash
echo "py $*" >> "${log}"
case "$*" in
  *version_info*) exit ${oldPython ? 1 : 0} ;;
  *--force-reinstall*) cp "\${@: -1}" "${log}.self-req" ;;
esac
exit 0
`);
    chmodSync(fakePython, 0o755);
    const script = `set -euo pipefail
INSTALL_MFLUX=1; PYTHON_BIN="${fakePython}"; SCRIPT_DIR="${scriptDir}"; HOME="${dir}"
is_apple_silicon() { return ${appleSilicon ? 0 : 1}; }
have() { return 0; }
portos_uv() { echo "uv $*" >> "${log}"; }
reset_universal_venv() { :; }
pin_venv_arm64() { :; }
probe_or_fail() { shift 2; echo "probe $*" >> "${log}"; }
${block}`;
    const result = spawnSync(resolveBashBinary(), ['-c', script], { encoding: 'utf8' });
    if (!appleSilicon) return { ...result, calls: existsSync(log) ? readFileSync(log, 'utf8') : '' };
    expect(result.status, result.stderr).toBe(0);
    return {
      calls: readFileSync(log, 'utf8'),
      home: dir,
      selfReq: existsSync(`${log}.self-req`) ? readFileSync(`${log}.self-req`, 'utf8') : null,
    };
  };

  it('every locked package carries a sha256 hash, none comes from a VCS or URL source, and all are arm64-macOS scoped', () => {
    const blocks = lock.split(/\n(?=[a-z][^\n]*==)/i).filter((b) => /^[a-z][^\n]*==/i.test(b));
    expect(blocks.length).toBeGreaterThan(0);
    for (const b of blocks) {
      expect(b).toMatch(/--hash=sha256:[0-9a-f]{64}/);
      const pin = b.split('\n')[0];
      expect(pin).toContain("sys_platform == 'darwin'");
      expect(pin).toContain("platform_machine == 'arm64'");
    }
    expect(lock).not.toMatch(/^[a-z][^\n]* @ /im);
  });

  it('omits unused sentencepiece and protobuf from the mflux lock', () => {
    expect(lock).not.toMatch(/^(?:sentencepiece|protobuf)==/m);
  });

  it('rejects the non-Apple mflux profile before any Python or installer subprocess', () => {
    const result = runBlock({ oldPython: false, appleSilicon: false });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('no locked mflux profile exists for this host');
    expect(result.calls).toBe('');
  });

  it('locks every direct requirement in the Apple Silicon profile', () => {
    for (const pin of directPins.split('\n').filter((line) => /^[a-z].*==/.test(line))) {
      expect(directPins).toMatch(new RegExp(`^${pin.replace(/[.]/g, '\\.')}$`, 'm'));
      expect(lock).toMatch(new RegExp(`^${pin.replace(/[.]/g, '\\.')} ;`, 'm'));
    }
  });

  it('locks Pillow 13+, the first release without the 12.x parser advisories (#15479)', () => {
    const pillow = lock.match(/^pillow==(\d+)\./m);
    expect(pillow, 'pillow must be locked').not.toBeNull();
    expect(Number(pillow[1])).toBeGreaterThanOrEqual(13);
    expect(directPins).toMatch(/^pillow==13\./m);
  });

  it('a 3.11+ PYTHON_BIN installs to the user site from the lock and probes both CLIs', () => {
    const { calls, selfReq } = runBlock({ oldPython: false });
    expect(calls).toContain(`-m pip install --user --require-hashes --no-deps --only-binary :all: --force-reinstall -r`);
    expect(calls).toContain(`-m pip install --user --require-hashes --no-deps --only-binary :all: -r ${lockPath}`);
    expect(calls).not.toMatch(/pip install --upgrade|pip install --user mflux/);
    expect(calls).toContain('from mflux.models.flux.cli.flux_generate import main; from mflux.models.common.cli.train import main');
    expect(calls).not.toMatch(/^uv /m);
    // The stale-layout flush reinstalls mflux alone, still hash-checked.
    expect(selfReq).toMatch(/^mflux==[^\n]*\\\n\s+--hash=sha256:/);
    expect(selfReq.match(/^[a-z][^\n]*==/gim)).toHaveLength(1);
  });

  it('an older PYTHON_BIN syncs the dedicated venv to the lock instead', () => {
    const { calls, home } = runBlock({ oldPython: true });
    const venvPython = `${home}/.portos/venv-mflux/bin/python3`;
    expect(calls).not.toMatch(/pip install --user/);
    expect(calls.split(/\r?\n/)).toContain(`uv pip sync --python ${venvPython} --require-hashes --only-binary :all: ${lockPath}`);
    expect(calls).not.toMatch(/^uv pip install/m);
    expect(calls).toContain(`probe ${venvPython} -c from mflux.models.flux.cli.flux_generate import main`);
  });
});

describe('FLUX.2 install is hash-pinned on every platform', () => {
  const lock = readFileSync(join(REQUIREMENTS_DIR, 'requirements-flux2-mlx.lock.txt'), 'utf8');
  const section = source.slice(source.indexOf('INSTALL_FLUX2" == "1"'), source.indexOf('FLUX.2 venv built but'));
  const [appleBranch, otherBranch] = section.split(/^ {2}else$/m);

  it('every locked package carries a sha256 hash, none comes from a VCS or URL source, and all are arm64-macOS scoped', () => {
    const blocks = lock.split(/\n(?=[a-z][^\n]*==)/i).filter((b) => /^[a-z][^\n]*==/i.test(b));
    expect(blocks.length).toBeGreaterThan(0);
    for (const block of blocks) {
      expect(block).toMatch(/--hash=sha256:[0-9a-f]{64}/);
      const pin = block.split('\n')[0];
      expect(pin).toContain("sys_platform == 'darwin'");
      expect(pin).toContain("platform_machine == 'arm64'");
    }
    expect(lock).not.toMatch(/^[a-z][^\n]* @ /im);
  });

  it('Apple Silicon installs from the lock with --require-hashes and resolves nothing', () => {
    const direct = readFileSync(join(REQUIREMENTS_DIR, 'requirements-flux2-mlx.txt'), 'utf8')
      .split(/\r?\n/).filter((line) => /^[\w.-]+(\[[\w,-]+\])?==/.test(line))
      .map((line) => line.replace(/\[[\w,-]+\]/, ''));
    for (const pin of direct) expect(lock).toContain(`${pin} ;`);
    expect(appleBranch).toContain('if is_apple_silicon; then');
    expect(appleBranch).toContain('pip install --require-hashes --no-deps --only-binary :all: -r "$SCRIPT_DIR/ml/requirements/requirements-flux2-mlx.lock.txt"');
    expect(appleBranch).not.toMatch(/pip install --upgrade/);
    expect(appleBranch).not.toContain('git+https');
  });

  it('omits peft from every FLUX.2 lock: PortOS applies LoRAs itself', () => {
    for (const name of ['mlx', 'cuda-linux', 'cuda-windows']) {
      const text = readFileSync(join(REQUIREMENTS_DIR, `requirements-flux2-${name}.lock.txt`), 'utf8');
      expect(text).not.toMatch(/^peft==/m);
    }
  });

  it('omits optimum-quanto and its ninja from every FLUX.2 lock: PortOS loads the int8 checkpoint itself', () => {
    for (const name of ['mlx', 'cuda-linux', 'cuda-windows']) {
      const text = readFileSync(join(REQUIREMENTS_DIR, `requirements-flux2-${name}.lock.txt`), 'utf8');
      expect(text).not.toMatch(/^(?:optimum-quanto|ninja)==/m);
    }
  });

  it('omits sdnq from every FLUX.2 lock: PortOS loads the 4-bit checkpoints itself', () => {
    for (const name of ['mlx', 'cuda-linux', 'cuda-windows']) {
      const text = readFileSync(join(REQUIREMENTS_DIR, `requirements-flux2-${name}.lock.txt`), 'utf8');
      expect(text).not.toMatch(/^sdnq==/m);
    }
  });

  it('refuses a Python older than the 3.11 floor the lock was compiled for', () => {
    expect(appleBranch).toContain('sys.version_info[:2] >= (3, 11)');
  });

  it('removes the torchvision an earlier lock installed, which pip would keep beside a newer torch', () => {
    expect(lock).not.toMatch(/^torchvision==/m);
    expect(appleBranch).toContain('"$FLUX2_PY" -m pip uninstall --yes torchvision');
  });

  it('syncs the lock on every run instead of skipping because an unlocked venv already imports', () => {
    expect(section).not.toMatch(/FLUX2_FORCE_REINSTALL:-\}" != "1"|already ready/);
  });

  it('omits unused sentencepiece and protobuf from every FLUX.2 lock', () => {
    for (const name of ['requirements-flux2-mlx.lock.txt', 'requirements-flux2-cuda-linux.lock.txt', 'requirements-flux2-cuda-windows.lock.txt']) {
      expect(readFileSync(join(REQUIREMENTS_DIR, name), 'utf8'), name).not.toMatch(/^(?:sentencepiece|protobuf)==/m);
    }
  });

  it('installs nothing on Linux/Windows outside the hash-pinned CUDA locks', () => {
    expect(otherBranch).toContain('sync_cuda_lock_venv FLUX.2 "$FLUX2_VENV" requirements-flux2-cuda');
    expect(otherBranch).not.toMatch(/pip install|--upgrade|git\+/);
  });
});

describe('ACE-Step Apple Silicon install is hash-pinned', () => {
  const lock = readFileSync(join(REQUIREMENTS_DIR, 'requirements-acestep-mlx.lock.txt'), 'utf8');
  const section = source.slice(source.indexOf('if [[ "$INSTALL_ACESTEP" == "1"'), source.indexOf('INSTALL_ACESTEP15="${'));
  const [, otherBranch] = section.split(/^ {2}else$/m);
  const runBlock = ({ repair = false, oldPython = false, appleSilicon = true, failure = '' } = {}) => {
    const dir = createTempRoot('portos-acestep-test-');
    const log = join(dir, 'calls.log');
    const fakePython = join(dir, 'python3');
    writeFileSync(fakePython, `#!/bin/bash
echo "py $*" >> "${log}"
if [[ "$*" == *version_info* ]]; then exit ${oldPython ? 1 : 0}; fi
`);
    chmodSync(fakePython, 0o755);
    const upstream = makeUpstream(dir, { 'requirements.txt': 'torch==2.15.0\npeft==0.19.0\n' });
    if (repair) cpSync(upstream, join(dir, '.portos', 'acestep'), { recursive: true });
    const script = `set -euo pipefail
INSTALL_ACESTEP=1; PYTHON_BIN="${fakePython}"; SCRIPT_DIR="${join(REPO_ROOT, 'scripts')}"; HOME="${dir}"
is_apple_silicon() { return ${appleSilicon ? 0 : 1}; }
is_macos() { return 0; }
venv_exists() { return ${repair ? 0 : 1}; }
venv_python() { echo "${fakePython}"; }
reset_universal_venv() { :; }
pin_venv_arm64() { :; }
git() {
  echo "git $*" >> "${log}"
  if [[ "$1" == clone ]]; then cp -R "${upstream}" "\${@: -1}"; return 0; fi
  if [[ "$3" == fetch ]]; then return 0; fi
  command git "$@"
}
git_checkout_pin() { echo "git checkout $2" >> "${log}"; }
portos_uv() {
  echo "uv $*" >> "${log}"
  if [[ "${failure}" == bootstrap && "$*" == *requirements-acestep-mlx-build.lock.txt* ]]; then return 41; fi
  if [[ "${failure}" == sync && "$2" == sync ]]; then return 42; fi
  return 0
}
probe_or_fail() { echo "probe" >> "${log}"; return ${failure === 'probe' ? 43 : 0}; }
${stagingHelper}
${section}`;
    const result = spawnSync(resolveBashBinary(), ['-c', script], { encoding: 'utf8' });
    return { ...result, calls: existsSync(log) ? readFileSync(log, 'utf8') : '' };
  };

  it('every locked package carries a sha256 hash, none comes from a VCS or URL source, and all are arm64-macOS scoped', () => {
    const blocks = lock.split(/\n(?=[a-z][^\n]*==)/i).filter((b) => /^[a-z][^\n]*==/i.test(b));
    expect(blocks.length).toBeGreaterThan(0);
    for (const block of blocks) {
      expect(block).toMatch(/--hash=sha256:[0-9a-f]{64}/);
      const pin = block.split('\n')[0];
      expect(pin).toContain("sys_platform == 'darwin'");
      expect(pin).toContain("platform_machine == 'arm64'");
    }
    expect(lock).not.toMatch(/^[a-z][^\n]* @ /im);
  });

  it('keeps every direct pin and the build bootstrap consistent with the runtime lock', () => {
    const direct = readFileSync(join(REQUIREMENTS_DIR, 'requirements-acestep-mlx.txt'), 'utf8');
    const build = readFileSync(join(REQUIREMENTS_DIR, 'requirements-acestep-mlx-build.lock.txt'), 'utf8');
    for (const [, name, version] of direct.matchAll(/^([\w.-]+)(?:\[[\w,-]+\])?==([^\s]+)/gm)) {
      expect(lock).toContain(`${name}==${version} ;`);
    }
    const blocks = build.split(/\n(?=[a-z][^\n]*==)/i).filter((block) => /^[a-z][^\n]*==/i.test(block));
    expect(blocks.map((block) => block.split('==')[0])).toEqual(['cython', 'packaging', 'setuptools', 'wheel']);
    for (const block of blocks) {
      expect(block).toMatch(/--hash=sha256:[0-9a-f]{64}/);
      const pin = block.split(' \\')[0];
      if (!pin.startsWith('cython==')) expect(lock).toContain(`${pin} ;`);
    }
  });

  it.each([false, true])('bootstraps hashed build tools before a no-resolution Install/Repair (repair=%s)', (repair) => {
    const result = runBlock({ repair });
    expect(result.status, result.stderr).toBe(0);
    const calls = result.calls.split('\n');
    const bootstrap = calls.findIndex((line) => line.includes('requirements-acestep-mlx-build.lock.txt'));
    const sync = calls.findIndex((line) => line.includes('uv pip sync'));
    expect(bootstrap).toBeGreaterThanOrEqual(0);
    expect(sync).toBeGreaterThan(bootstrap);
    expect(calls[bootstrap]).toContain('pip install --require-hashes --no-deps --only-binary :all:');
    expect(calls[sync]).toContain('pip sync --require-hashes --no-build-isolation');
    expect(calls[sync]).toContain('requirements-acestep-mlx.lock.txt');
    expect(result.calls).toContain('pip install --no-deps --no-build-isolation --python');
    expect(result.calls).not.toMatch(/pip install --upgrade|-m pip install/);
    expect(result.stdout).toContain('ACE-Step venv ready');
    expect(result.calls.includes('git clone')).toBe(!repair);
  });

  it.each(['bootstrap', 'sync', 'probe'])('does not report ready after a failed %s', (failure) => {
    const result = runBlock({ failure });
    expect(result.status, result.stderr).toBe({ bootstrap: 41, sync: 42, probe: 43 }[failure]);
    expect(result.stdout).not.toContain('ACE-Step venv ready');
    if (failure !== 'probe') expect(result.calls).not.toContain('probe');
    if (failure === 'bootstrap') expect(result.calls).not.toContain('uv pip sync');
  });

  it.each([{ oldPython: true }, { appleSilicon: false }])('refuses unsupported Apple hosts/interpreters before installing (%j)', (options) => {
    const result = runBlock(options);
    expect(result.status).toBe(1);
    expect(result.calls).not.toContain('uv pip');
    expect(result.calls).not.toContain('git clone');
    expect(result.stderr).toMatch(/Python 3.11\+|Intel macOS is unsupported/);
  });

  it('installs nothing on Linux/Windows outside the hash-pinned CUDA locks and the pinned checkout', () => {
    expect(otherBranch).not.toMatch(/pip install --upgrade|git\+/);
    expect(otherBranch).toContain('--no-binary docopt --no-binary unidic-lite');
  });

  it('omits unused training-only peft from the ACE-Step Apple Silicon lock', () => {
    expect(lock).not.toMatch(/^peft==/m);
  });

  // scripts/ml/_acestep_shims.py stands in for spacy, librosa, torchvision,
  // loguru and torchaudio, and generate_acestep.py writes the WAV that soundfile
  // did; everything else here was pulled only by those six.
  it('omits the packages PortOS stands in for and their exclusive dependencies', () => {
    const omitted = [
      'spacy', 'librosa', 'torchvision', 'loguru', 'torchaudio', 'soundfile', 'cffi', 'pycparser',
      'annotated-types', 'audioop-lts', 'audioread', 'blis', 'catalogue', 'cloudpathlib', 'cloudpickle',
      'confection', 'cymem', 'decorator', 'httpcore', 'httpx', 'joblib', 'lazy-loader', 'llvmlite', 'msgpack',
      'murmurhash', 'narwhals', 'numba', 'platformdirs', 'pooch', 'preshed', 'pydantic', 'pydantic-core',
      'scikit-learn', 'scipy', 'smart-open', 'soxr', 'spacy-legacy', 'spacy-loggers', 'srsly', 'standard-aifc',
      'standard-chunk', 'standard-sunau', 'thinc', 'threadpoolctl', 'typing-inspection', 'wasabi', 'weasel', 'wrapt',
    ];
    const locked = new Set([...lock.matchAll(/^([a-z][\w.-]*)==/gm)].map(([, name]) => name));
    expect(omitted.filter((name) => locked.has(name))).toEqual([]);
  });
});

describe.each(['windows', 'linux'])('ACE-Step %s Install/Repair', (target) => {
  const directInput = readFileSync(join(REQUIREMENTS_DIR, 'requirements-acestep-cuda.txt'), 'utf8');
  const direct = directInput.split(/\r?\n/).filter((line) => /^[\w.-]+(\[[\w,-]+\])?==/.test(line))
    .map((line) => line.replace(/\[[\w,-]+\]/, ''));
  const installer = () => lockedCudaInstaller(target, { flag: 'INSTALL_ACESTEP', probe: 'ACEStepPipeline' });

  it('locks every distribution with hashes and no VCS source', () => {
    const lock = readFileSync(join(REQUIREMENTS_DIR, `requirements-acestep-cuda-${target}.lock.txt`), 'utf8');
    const requirements = lock.split(/\r?\n/).filter((line) => /^\w/.test(line));
    const blocks = lock.match(/^[\w.-]+==[^\n]+\n(?:[ \t]+[^\n]*\n?)*/gm) ?? [];
    expect(blocks.length).toBe(requirements.length);
    for (const block of blocks) expect(block).toMatch(/--hash=sha256:[0-9a-f]{64}/);
    const pins = requirements.map((line) => line.replace(/\s*\\$/, ''));
    for (const pin of direct) expect(pins).toContain(pin);
    expect(lock).not.toMatch(/git\+|^[\w.-]+\s*@/m);
    expect(lock).not.toMatch(/^peft==/m);
    const omitted = [
      'annotated-types', 'audioread', 'blis', 'catalogue', 'cffi', 'cloudpathlib', 'cloudpickle',
      'confection', 'cymem', 'decorator', 'httpcore', 'httpx', 'joblib',
      'lazy-loader', 'librosa', 'llvmlite', 'loguru', 'msgpack', 'murmurhash',
      'narwhals', 'numba', 'platformdirs', 'pooch', 'preshed', 'pycparser', 'pydantic',
      'pydantic-core', 'scikit-learn', 'scipy', 'smart-open', 'soundfile', 'soxr', 'spacy',
      'spacy-legacy', 'spacy-loggers', 'srsly', 'thinc', 'threadpoolctl', 'torchaudio', 'torchvision',
      'typing-inspection', 'wasabi', 'weasel', 'win32-setctime', 'wrapt',
    ];
    const names = requirements.map(line => line.split('==')[0]);
    for (const pkg of omitted) expect(names).not.toContain(pkg);
    for (const pkg of ['spacy', 'librosa', 'torchaudio', 'torchvision', 'loguru', 'soundfile']) {
      expect(directInput).not.toMatch(new RegExp('^' + pkg + '(?:==|>=)', 'm'));
    }
    expect(lock).toMatch(/^setuptools==/m);
    expect(lock).toMatch(/^wheel==/m);
    const build = readFileSync(join(REQUIREMENTS_DIR, 'requirements-acestep-mlx-build.lock.txt'), 'utf8');
    for (const [, name, version] of build.matchAll(/^([\w.-]+)==([^\s]+)/gm)) {
      if (name !== 'cython') expect(pins).toContain(`${name}==${version}`);
    }
  });

  it('syncs the lock, then installs only the pinned checkout without dependencies, on Install and Repair', () => {
    const install = installer();
    const env = { ALLOW_LOCAL_INSTALL: '1' };
    expect(install.run(env)).toContain('ACE-Step venv ready');
    expect(install.run(env)).toContain('ACE-Step venv ready');
    const commands = install.commands().split('\n');
    const syncs = commands.filter((line) => line.startsWith('uv pip sync'));
    expect(syncs).toHaveLength(2);
    for (const sync of syncs) {
      expect(sync).toContain('--require-hashes --only-binary :all: --no-binary docopt --no-binary unidic-lite');
      expect(sync).toContain(`requirements-acestep-cuda-${target}.lock.txt`);
      expect(sync).toContain('--preview-features build-dependency-hashes --require-build-hashes --build-constraints');
      expect(sync).toContain('requirements-acestep-mlx-build.lock.txt');
    }
    const checkouts = commands.filter((line) => /^git -C \S+ checkout /.test(line));
    expect(checkouts).toHaveLength(2);
    for (const checkout of checkouts) expect(checkout).toContain('1bee4c9f5b43e30995f8d4d33b3919197ce1bd68');
    const localInstalls = commands.filter((line) => line.startsWith('uv pip install'));
    expect(localInstalls).toHaveLength(2);
    for (const line of localInstalls) expect(line).toContain('--no-deps --no-build-isolation');
    expect(commands.filter((line) => line.includes(' archive --format=zip '))).toHaveLength(2);
    expect(commands.filter((line) => /^python - .*requirements-acestep-cuda\.txt requirements\.txt$/.test(line))).toHaveLength(2);
    expect(install.commands()).not.toMatch(/--upgrade|git\+|python -m pip/);
    expect(install.commands()).toContain('from acestep.pipeline_ace_step import ACEStepPipeline');
  });

  it('does not report ready or install the package when the lock sync fails', () => {
    const install = installer();
    let result;
    try { install.run({ SYNC_EXIT: '42', ALLOW_LOCAL_INSTALL: '1' }); } catch (error) { result = error; }
    expect(result).toBeDefined();
    expect(result.stdout).not.toContain('ACE-Step venv ready');
    expect(install.commands()).not.toContain('uv pip install');
  });
});

describe('ACE-Step 1.5 Apple Silicon install is hash-pinned', () => {
  const lock = readFileSync(join(REQUIREMENTS_DIR, 'requirements-acestep15-mlx.lock.txt'), 'utf8');
  const section = source.slice(source.indexOf('INSTALL_ACESTEP15" == "1"'), source.indexOf('INSTALL_MINIMAX_MUSIC3="${'));
  const [appleBranch, otherBranch] = section.split(/^ {2}else$/m);

  it('every locked package carries a sha256 hash, none comes from a VCS or URL source, and all are arm64-macOS scoped', () => {
    const blocks = lock.split(/\n(?=[a-z][^\n]*==)/i).filter((b) => /^[a-z][^\n]*==/i.test(b));
    expect(blocks.length).toBeGreaterThan(0);
    for (const block of blocks) {
      expect(block).toMatch(/--hash=sha256:[0-9a-f]{64}/);
      const pin = block.split('\n')[0];
      expect(pin).toContain("sys_platform == 'darwin'");
      expect(pin).toContain("platform_machine == 'arm64'");
    }
    expect(lock).not.toMatch(/^[a-z][^\n]* @ /im);
  });

  it('Apple Silicon installs from the lock with --require-hashes and resolves nothing', () => {
    expect(appleBranch).toContain('is_apple_silicon');
    expect(appleBranch).toContain('pip install --require-hashes --no-deps --only-binary :all: -r "$SCRIPT_DIR/ml/requirements/requirements-acestep15-mlx.lock.txt"');
    expect(appleBranch).toContain('install_staged_acestep "$ACESTEP15_PY" "$ACESTEP15_DIR"');
    expect(appleBranch).toContain('"$ACESTEP15_PY" -m pip install --no-deps --no-build-isolation --ignore-requires-python');
    expect(appleBranch).not.toMatch(/pip install --upgrade/);
  });

  it('refuses a Python older than the 3.11 floor the lock was compiled for', () => {
    expect(appleBranch).toContain('sys.version_info[:2] >= (3, 11)');
  });

  it('installs nothing on Linux/Windows outside the hash-pinned CUDA locks and the pinned checkout', () => {
    expect(otherBranch).not.toMatch(/pip install --upgrade|git\+/);
  });

  it('omits unused training, CUDA-only, LLM, and scoring packages from the ACE-Step 1.5 Apple Silicon lock', () => {
    for (const pkg of [
      'torchvision', 'scipy', 'typer-slim', 'torchcodec', 'torchao',
      'numba', 'llvmlite', 'peft', 'mlx-lm', 'protobuf', 'sentencepiece',
      'pytorch-wavelets', 'pywavelets', 'six', 'wheel',
    ]) {
      expect(lock, pkg).not.toMatch(new RegExp(`^${pkg}==`, 'm'));
    }
  });
});

describe.each(['windows', 'linux'])('ACE-Step 1.5 %s Install/Repair', (target) => {
  const direct = readFileSync(join(REQUIREMENTS_DIR, 'requirements-acestep15-cuda.txt'), 'utf8')
    .split(/\r?\n/).filter((line) => /^[\w.-]+(\[[\w,-]+\])?==/.test(line))
    .map((line) => line.replace(/\[[\w,-]+\]/, ''));
  const installer = () => lockedCudaInstaller(target, { flag: 'INSTALL_ACESTEP15', probe: 'generate_music' });

  it('locks every distribution with hashes and no VCS source', () => {
    const lock = readFileSync(join(REQUIREMENTS_DIR, `requirements-acestep15-cuda-${target}.lock.txt`), 'utf8');
    const requirements = lock.split(/\r?\n/).filter((line) => /^\w/.test(line));
    const blocks = lock.match(/^[\w.-]+==[^\n]+\n(?:[ \t]+[^\n]*\n?)*/gm) ?? [];
    expect(blocks.length).toBe(requirements.length);
    for (const block of blocks) expect(block).toMatch(/--hash=sha256:[0-9a-f]{64}/);
    const pins = requirements.map((line) => line.replace(/\s*\\$/, ''));
    for (const pin of direct) expect(pins).toContain(pin);
    expect(lock).not.toMatch(/git\+|^[\w.-]+\s*@/m);
    expect(lock).toMatch(/^setuptools==/m);
    expect(lock).toMatch(/^hatchling==/m);
    const packages = pins.map((pin) => pin.split('==')[0]);
    expect(packages).toEqual(expect.arrayContaining(['pytorch-wavelets', 'pywavelets']));
    expect(packages.filter((name) => [
      'torchvision', 'scipy', 'typer-slim', 'torchcodec', 'torchao',
      'numba', 'llvmlite', 'peft', 'sentencepiece', 'wheel',
    ].includes(name))).toEqual([]);
  });

  it('syncs the lock, then builds the pinned checkout as an inference package on Install and Repair', () => {
    const install = installer();
    const env = { ALLOW_LOCAL_INSTALL: '1' };
    expect(install.run(env)).toContain('ACE-Step 1.5 venv ready');
    expect(install.run(env)).toContain('ACE-Step 1.5 venv ready');
    const commands = install.commands().split('\n');
    const syncs = commands.filter((line) => line.startsWith('uv pip sync'));
    expect(syncs).toHaveLength(2);
    for (const sync of syncs) {
      expect(sync).toContain('--require-hashes --only-binary :all:');
      expect(sync).toContain(`requirements-acestep15-cuda-${target}.lock.txt`);
    }
    const checkouts = commands.filter((line) => /^git -C \S+ checkout /.test(line));
    expect(checkouts).toHaveLength(2);
    for (const checkout of checkouts) expect(checkout).toContain('dce621408bee8c31b4fcf4811682eb9359e1bc94');
    const localInstalls = commands.filter((line) => line.startsWith('uv pip install'));
    expect(localInstalls).toHaveLength(2);
    for (const line of localInstalls) expect(line).toContain('--no-deps --no-build-isolation --python');
    expect(commands.filter((line) => line.includes(' archive --format=zip '))).toHaveLength(2);
    expect(commands.filter((line) => /^python - .*requirements-acestep15-cuda\.txt pyproject\.toml$/.test(line))).toHaveLength(2);
    expect(install.commands()).not.toMatch(/--upgrade|git\+|python -m pip/);
  });

  it('does not report ready or install the package when the lock sync fails', () => {
    const install = installer();
    let result;
    try { install.run({ SYNC_EXIT: '42', ALLOW_LOCAL_INSTALL: '1' }); } catch (error) { result = error; }
    expect(result).toBeDefined();
    expect(result.stdout).not.toContain('ACE-Step 1.5 venv ready');
    expect(install.commands()).not.toContain('uv pip install');
  });
});

describe.each([
  {
    name: 'ACE-Step v1', flag: 'INSTALL_ACESTEP', start: 'if [[ "$INSTALL_ACESTEP" == "1"', end: 'INSTALL_ACESTEP15="${',
    venv: 'venv-acestep', checkout: 'acestep', mlx: 'requirements-acestep-mlx.txt', manifest: 'requirements.txt',
    upstream: { 'requirements.txt': 'torch==2.15.0\npeft==0.19.0\ntensorboard>=2.0\nsetuptools\nwheel\n' },
    buildOnly: ['setuptools', 'wheel'], ready: 'ACE-Step venv ready',
  },
  {
    name: 'ACE-Step 1.5', flag: 'INSTALL_ACESTEP15', start: 'if [[ "$INSTALL_ACESTEP15" == "1"', end: 'INSTALL_MINIMAX_MUSIC3="${',
    venv: 'venv-acestep15', checkout: 'acestep15', mlx: 'requirements-acestep15-mlx.txt', manifest: 'pyproject.toml',
    upstream: { 'pyproject.toml': '[build-system]\nrequires = ["hatchling"]\nbuild-backend = "hatchling.build"\n\n[project]\nname = "acestep"\nversion = "0.0.0"\ndependencies = [\n    "torch==2.15.0",\n    "peft>=0.1",\n    "gradio",\n]\n' },
    buildOnly: ['hatchling'], ready: 'ACE-Step 1.5 venv ready',
  },
])('$name Apple Silicon install stages inference metadata', (spec) => {
  const scripts = join(REPO_ROOT, 'scripts');
  const section = source.slice(source.indexOf(spec.start), source.indexOf(spec.end));
  const expectedDependencies = () => readFileSync(join(REQUIREMENTS_DIR, spec.mlx), 'utf8')
    .split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && !spec.buildOnly.includes(line));

  // Runs the real Apple Silicon block with real git and a real python3 for the
  // staging heredoc. Only the uv/pip installs, venv creation and the probe are
  // stubbed; the installs record the staged copy they were handed.
  const run = ({ repair = false, upstream = spec.upstream, oldPython = false } = {}) => {
    const home = createTempRoot('portos-acestep-stage-');
    const log = join(home, 'calls.log');
    const staged = join(home, 'staged');
    const fakePython = join(home, 'python3');
    const checkoutDir = join(home, '.portos', spec.checkout);
    const upstreamDir = makeUpstream(home, upstream);
    mkdirSync(join(home, '.portos'), { recursive: true });
    if (repair) cpSync(upstreamDir, checkoutDir, { recursive: true });
    writeFileSync(fakePython, `#!/bin/bash
echo "py $*" >> "${log}"
if [[ "$*" == *version_info* ]]; then exit ${oldPython ? 1 : 0}; fi
if [[ "$1 $2" == "-m venv" ]]; then mkdir -p "\${@: -1}"; exit 0; fi
if [[ "$1 $2" == "-m pip" ]]; then
  if [[ -d "\${@: -1}" ]]; then cp -R "\${@: -1}" "${staged}"; fi
  exit 0
fi
exec python3 "$@"
`);
    chmodSync(fakePython, 0o755);
    const script = `set -euo pipefail
${spec.flag}=1; PYTHON_BIN="${fakePython}"; SCRIPT_DIR="${scripts}"; HOME="${home}"
is_apple_silicon() { return 0; }
is_macos() { return 0; }
venv_exists() { return 0; }
venv_python() { echo "${fakePython}"; }
reset_universal_venv() { :; }
pin_venv_arm64() { :; }
git_checkout_pin() { :; }
git() {
  echo "git $*" >> "${log}"
  if [[ "$1" == clone ]]; then cp -R "${upstreamDir}" "\${@: -1}"; return 0; fi
  if [[ "$3" == fetch ]]; then return 0; fi
  command git "$@"
}
portos_uv() {
  echo "uv $*" >> "${log}"
  if [[ "$1 $2" == "pip install" && -d "\${@: -1}" ]]; then cp -R "\${@: -1}" "${staged}"; fi
  return 0
}
probe_or_fail() { echo "probe" >> "${log}"; }
${stagingHelper}
${section}`;
    const result = spawnSync(resolveBashBinary(), ['-c', script], { encoding: 'utf8' });
    return {
      ...result,
      calls: existsSync(log) ? readFileSync(log, 'utf8') : '',
      staged: existsSync(staged) ? readFileSync(join(staged, spec.manifest), 'utf8') : null,
      checkoutDir,
      upstreamDir,
      home,
    };
  };

  // The dependency list the staged manifest declares, from requirements.txt or
  // the pyproject `dependencies` array.
  const declaredDependencies = (text) => {
    if (spec.manifest === 'requirements.txt') return text.split(/\r?\n/).filter((line) => line.trim());
    const match = text.match(/^dependencies = (.*)$/m);
    return JSON.parse(match[1]);
  };

  it.each([false, true])('builds from a staged copy whose metadata is the MLX requirements, leaving the checkout clean (repair=%s)', (repair) => {
    const result = run({ repair });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(spec.ready);
    expect(result.staged, 'the install must receive the staged copy').not.toBeNull();
    expect(declaredDependencies(result.staged)).toEqual(expectedDependencies());
    for (const dependency of expectedDependencies()) expect(result.staged).toContain(dependency);
    expect(result.staged).not.toMatch(/peft==0\.19\.0|tensorboard|gradio/);
    // The git checkout is only archived: no edits, and no staging dirs left behind.
    const checkoutStatus = execFileSync('git', ['-C', result.checkoutDir, 'status', '--porcelain'], { encoding: 'utf8' });
    expect(checkoutStatus).toBe('');
    expect(readFileSync(join(result.checkoutDir, spec.manifest), 'utf8')).toBe(spec.upstream[spec.manifest]);
    const staleBuilds = readdirSync(join(result.home, '.portos')).filter((name) => name.includes('-build.'));
    expect(staleBuilds).toEqual([]);
  });

  it('syncs the MLX lock and keeps the install on the --no-deps --no-build-isolation path', () => {
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls).toContain('--no-deps --no-build-isolation');
    expect(result.calls).toContain(`${spec.mlx}`);
  });

  it('keeps the Apple Silicon lock sync binary-only, with the three source-only packages named', () => {
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    const sync = result.calls.split('\n').find((line) => line.includes('pip sync'));
    if (spec.manifest === 'requirements.txt') {
      expect(sync).toContain('--only-binary :all: --no-binary docopt --no-binary unidic-lite --no-binary mojimoji');
    } else {
      expect(sync).toBeUndefined();
      expect(result.calls).toContain('-m pip install --no-deps --no-build-isolation --ignore-requires-python');
    }
  });

  it.runIf(spec.manifest === 'pyproject.toml')('refuses to report ready when the staged metadata cannot be rewritten', () => {
    const result = run({ upstream: { 'pyproject.toml': '[project]\nname = "acestep"\n' } });
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain(spec.ready);
    expect(result.staged).toBeNull();
  });
});
