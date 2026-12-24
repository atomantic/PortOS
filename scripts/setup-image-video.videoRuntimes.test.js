// Exercises setup-image-video.sh through the shared shell fixture.
import { REPO_ROOT, REQUIREMENTS_DIR, SETUP_SCRIPT, createTempRoot, installFlags, installTestHooks, seedPrivateUv, source } from './setup-image-video.testFixtures.js';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveBashBinary } from '../server/lib/bashResolver.js';

installTestHooks();

describe('MiniMax H3 MLX hash-pinned lock', () => {
  const pinnedVersions = (text) => text.match(/^[a-z][\w-]*==[^\s\\]+/gm) ?? [];
  const input = readFileSync(join(REQUIREMENTS_DIR, 'requirements-minimax-h3-mlx.txt'), 'utf8');
  const lock = readFileSync(join(REQUIREMENTS_DIR, 'requirements-minimax-h3-mlx.lock.txt'), 'utf8');

  it('hash-pins every direct input and the separately resolved mlx-vlm wheel', () => {
    const locked = pinnedVersions(lock);
    expect(locked).toEqual(expect.arrayContaining([...pinnedVersions(input), 'mlx-vlm==0.6.10']));
    const blocks = lock.split(/\n(?=[a-z][\w-]*==)/).slice(1);
    expect(blocks).toHaveLength(locked.length);
    for (const block of blocks) expect(block).toMatch(/--hash=sha256:[0-9a-f]{64}(?=\s|$)/);
  });

  it('excludes dependencies outside the MiniMax H3 inference paths', () => {
    const omitted = [
      'fastapi', 'starlette', 'uvicorn', 'python-multipart', 'pydantic', 'pydantic-core',
      'annotated-types', 'typing-inspection', 'opentelemetry-api', 'mlx-audio', 'miniaudio',
      'sounddevice', 'cffi', 'pycparser', 'scipy', 'opencv-python', 'mlx-lm', 'llguidance',
      'protobuf', 'sentencepiece', 'torch', 'torchvision',
    ];
    const names = [...pinnedVersions(input), ...pinnedVersions(lock)].map((pin) => pin.split('==')[0]);
    expect(names.filter((name) => omitted.includes(name))).toEqual([]);
  });

  it('installs only locked wheels so no source build can resolve floating build dependencies', () => {
    expect(source).toMatch(/pip sync --require-hashes --only-binary :all: --python "\$MINIMAX_H3_PY" "\$MINIMAX_H3_LOCK"/);
  });
});

describe('MiniMax H3 MLX Install/Repair', () => {
  const section = source.slice(source.indexOf('INSTALL_MINIMAX_H3="${'), source.indexOf('INSTALL_MERERUN="${'));
  const installer = () => {
    const home = createTempRoot('portos-h3-mlx-');
    const log = join(home, 'calls');
    const stub = join(home, 'python-stub');
    writeFileSync(log, '');
    writeFileSync(stub, `#!/bin/bash
printf 'python %s\\n' "$*" >> "$CALL_LOG"
exit "\${PROBE_EXIT:-0}"
`);
    chmodSync(stub, 0o755);
    const body = `set -e
is_apple_silicon() { [[ "$TARGET" == apple ]]; }
have() { return 0; }
reset_universal_venv() { :; }
pin_venv_arm64() { :; }
probe_or_fail() { shift 2; "$@" || return $?; }
git_checkout_pin() { printf 'pin %s\\n' "$*" >> "$CALL_LOG"; }
git() {
  printf 'git %s\\n' "$*" >> "$CALL_LOG"
  if [[ "$1" == clone ]]; then mkdir -p "\${@: -1}/.git"; fi
}
portos_uv() {
  printf 'uv %s\\n' "$*" >> "$CALL_LOG"
  if [[ "$1 $2" == 'python find' ]]; then
    echo "$STUB"
  elif [[ "$1" == venv ]]; then
    mkdir -p "\${@: -1}/bin"
    cp "$STUB" "\${@: -1}/bin/python3"
  elif [[ "$1 $2" == 'pip sync' ]]; then
    [[ "$*" == *'--require-hashes --only-binary :all:'* && "$*" == *requirements-minimax-h3-mlx.lock.txt ]] || return 92
    return "\${SYNC_EXIT:-0}"
  else
    return 93
  fi
}
${section}`;
    return (extra = {}) => {
      const result = spawnSync(resolveBashBinary(), ['-c', body], {
        encoding: 'utf8', env: { ...process.env, HOME: home.replaceAll('\\', '/'), CALL_LOG: log.replaceAll('\\', '/'), STUB: stub.replaceAll('\\', '/'), SCRIPT_DIR: join(REPO_ROOT, 'scripts').replaceAll('\\', '/'), INSTALL_MINIMAX_H3: '1', TARGET: 'apple', ...extra },
      });
      return { ...result, calls: readFileSync(log, 'utf8') };
    };
  };

  it('applies the complete wheel-only lock for fresh Install and Repair before checking pinned source seams', () => {
    const run = installer();
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = run();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('MiniMax H3 MLX runtime ready');
      expect(result.calls.match(/^uv venv /gm)).toHaveLength(1);
      expect(result.calls.match(/^uv pip sync /gm)).toHaveLength(attempt + 1);
      expect(result.calls.match(/minimax_h3_runtime_probe.py .* --verify-seams/g)).toHaveLength(attempt + 1);
      expect(result.calls).not.toMatch(/pip install|--upgrade/);
    }
  });

  it.each([{ SYNC_EXIT: '42' }, { PROBE_EXIT: '43' }])('never reports readiness after sync or source probe failure (%j)', (failure) => {
    const result = installer()(failure);
    expect(result.status).toBe(Number(failure.SYNC_EXIT ?? failure.PROBE_EXIT));
    expect(result.stdout).not.toContain('runtime ready');
    if (failure.SYNC_EXIT) expect(result.calls).not.toContain('minimax_h3_runtime_probe.py');
  });

  it('refuses unsupported hosts before any source or package operation', () => {
    const result = installer()({ TARGET: 'linux' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('requires an Apple-Silicon Mac');
    expect(result.calls).toBe('');
  });
});

describe('LTX-2.5 CUDA Install/Repair', () => {
  const shell = resolveBashBinary();
  const direct = readFileSync(join(REQUIREMENTS_DIR, 'requirements-ltx25-cuda.txt'), 'utf8')
    .split(/\r?\n/).filter((line) => /^[\w.-]+==/.test(line));

  function installer(target) {
    const home = createTempRoot('portos-ltx25-install-');
    const log = join(home, 'commands.log');
    const stub = join(home, 'python-stub');
    writeFileSync(stub, `#!/usr/bin/env bash
printf 'python %s\\n' "$*" >> "$LOG"
if [[ "$*" == *sys.version_info* ]]; then exit "\${COMPAT_EXIT:-0}"; fi
if [[ "$*" == *DistilledPipeline* ]]; then exit "\${PROBE_EXIT:-0}"; fi
exit 0
`);
    const run = (env = {}) => execFileSync(shell, ['-c', `
set -euo pipefail
export HOME="$TEST_HOME"
uname() { if [[ "\${1:-}" == -m ]]; then echo x86_64; else echo "$TARGET"; fi; }
uv() {
  printf 'uv %s\\n' "$*" >> "$LOG"
  if [[ "$1" == venv ]]; then
    local root="\${@: -1}" layout=bin/python3
    if [[ "$TARGET" == MINGW64_NT* ]]; then layout=Scripts/python.exe; fi
    mkdir -p "$(dirname "$root/$layout")"
    cp "$STUB" "$root/$layout"
    chmod +x "$root/$layout"
  elif [[ "$1 $2" == 'pip install' ]]; then
    [[ "$*" == *'--require-hashes --only-binary :all: --no-deps'* && "$*" == *requirements-ltx25-cuda-build.lock.txt ]] || return 92
    return "\${BUILD_EXIT:-0}"
  elif [[ "$1 $2" == 'pip sync' ]]; then
    return "\${SYNC_EXIT:-0}"
  else
    echo 'Unexpected unlocked install' >&2; return 91
  fi
}
${seedPrivateUv}
source "$1"
`, 'bash', SETUP_SCRIPT.replaceAll('\\', '/')], {
      encoding: 'utf8',
      env: {
        ...process.env,
        ...Object.fromEntries(installFlags.map((flag) => [flag, '0'])),
        TEST_HOME: home.replaceAll('\\', '/'),
        PORTOS_DATA: join(home, 'data').replaceAll('\\', '/'),
        LOG: log.replaceAll('\\', '/'), STUB: stub.replaceAll('\\', '/'),
        TARGET: target === 'windows' ? 'MINGW64_NT-10.0' : 'Linux',
        PYTHON_BIN: 'true', INSTALL_LTX25_CUDA: '1',
        PORTOS_LTX25_CUDA_TORCH_INDEX: 'https://download.pytorch.org/whl/cu132',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { run, commands: () => readFileSync(log, 'utf8') };
  }

  it.each(['windows', 'linux'])('locks every %s distribution and uses that lock for fresh Install and Repair', (target) => {
    const lock = readFileSync(join(REQUIREMENTS_DIR, `requirements-ltx25-cuda-${target}.lock.txt`), 'utf8');
    const requirements = lock.split(/\r?\n/).filter((line) => /^\w/.test(line));
    const blocks = lock.match(/^[\w.-]+(?:==| @ )[^\n]+\n(?:[ \t]+[^\n]*\n?)*/gm) ?? [];
    expect(blocks.length).toBe(requirements.length);
    for (const block of blocks) expect(block).toMatch(/--hash=sha256:[0-9a-f]{64}/);
    const pins = requirements.map((line) => line.replace(/\s*\\$/, ''));
    for (const pin of direct) expect(pins).toContain(pin);
    expect([...direct, ...pins].some((pin) => /^torchvision==/i.test(pin))).toBe(false);
    expect(lock).not.toMatch(/git\+/);
    expect(lock.match(/#subdirectory=packages\/ltx-/g)).toHaveLength(2);
    expect(lock).toContain('d151147788a9284cca791edc6ce898007e727fe6.tar.gz');
    const backend = readFileSync(join(REQUIREMENTS_DIR, 'requirements-ltx25-cuda-build.lock.txt'), 'utf8');
    expect(backend.match(/^uv-build==[^\n]+\n(?:[ \t]+[^\n]*\n?)*/m)?.[0]).toBe(lock.match(/^uv-build==[^\n]+\n(?:[ \t]+[^\n]*\n?)*/m)?.[0]);
    expect(lock.includes('nvidia-cuda-runtime==')).toBe(target === 'linux');

    const install = installer(target);
    expect(install.run()).toContain('LTX-2.5 CUDA runtime ready');
    expect(install.run()).toContain('LTX-2.5 CUDA runtime ready');
    const commands = install.commands().split('\n');
    const syncs = commands.filter((line) => line.startsWith('uv pip'));
    expect(syncs).toHaveLength(4);
    for (const sync of syncs.filter((line) => line.startsWith('uv pip sync'))) {
      expect(sync).toContain('pip sync --require-hashes --only-binary :all:');
      expect(sync).toContain('--no-binary ltx-core,ltx-pipelines --no-build-isolation');
      expect(sync).toContain('--python ');
      expect(sync).toContain(`requirements-ltx25-cuda-${target}.lock.txt`);
    }
    expect(commands.filter((line) => line.startsWith('uv venv'))).toHaveLength(1);
    expect(install.commands()).toContain('venv --managed-python --python 3.11');
    expect(install.commands()).toContain('from ltx_pipelines.distilled import DistilledPipeline');
    expect(install.commands()).toContain('assert torch.cuda.is_available()');
    expect(install.commands()).not.toMatch(/--upgrade|git\+/);
  });

  it('rebuilds an incompatible existing interpreter before syncing during Repair', () => {
    const install = installer('windows');
    install.run();
    expect(install.run({ COMPAT_EXIT: '1' })).toContain('Rebuilding LTX-2.5 CUDA');
    expect(install.commands()).toContain('venv --clear --managed-python --python 3.11');
  });

  it.each([{ BUILD_EXIT: '41' }, { SYNC_EXIT: '42' }, { PROBE_EXIT: '43' }])('fails Install without reporting ready when sync or the CUDA probe fails (%j)', (failure) => {
    const install = installer('linux');
    let result;
    try { install.run(failure); } catch (error) { result = error; }
    expect(result).toBeDefined();
    expect(result.stdout).not.toContain('LTX-2.5 CUDA runtime ready');
    if (failure.PROBE_EXIT) expect(result.stderr).toContain('LTX-2.5 CUDA installed but its runtime probe failed');
    else expect(install.commands()).not.toContain('DistilledPipeline');
  });
});

describe('MiniMax H3 CUDA hash-pinned installation', () => {
  const section = source.slice(source.indexOf('INSTALL_MINIMAX_H3_CUDA="${'), source.indexOf('INSTALL_LTX25_CUDA="${'));
  const direct = readFileSync(join(REQUIREMENTS_DIR, 'requirements-minimax-h3-cuda.txt'), 'utf8')
    .split(/\r?\n/).filter((line) => /^[\w.-]+==/.test(line));

  const historyContract = JSON.parse(readFileSync(join(REQUIREMENTS_DIR, '..', 'minimax_h3_cuda_history.json'), 'utf8'));

  it.each(['windows', 'linux'])('hashes the complete %s set, including CUDA torch and torchao', (target) => {
    const lock = readFileSync(join(REQUIREMENTS_DIR, `requirements-minimax-h3-cuda-${target}.lock.txt`), 'utf8');
    const requirements = lock.split(/\r?\n/).filter((line) => /^\w/.test(line));
    const blocks = lock.match(/^[\w.-]+==[^\n]+\n(?:[ \t]+[^\n]*\n?)*/gm) ?? [];
    expect(blocks.length).toBe(requirements.length);
    for (const block of blocks) expect(block).toMatch(/--hash=sha256:[0-9a-f]{64}/);
    const pins = requirements.map((line) => line.replace(/\s*\\$/, ''));
    // PEP 440 allows the Linux torchao CUDA build to satisfy its public pin.
    for (const pin of direct) expect(pins.some((locked) => locked === pin || (!pin.includes('+') && locked.split('+')[0] === pin))).toBe(true);
    expect(pins.find((pin) => pin.startsWith('torch=='))).toMatch(/\+cu126$/);
    expect(pins.find((pin) => pin.startsWith('torchao=='))).toMatch(/^torchao==0\.18\.0(?:\+cu126)?$/);
    for (const [name, expected] of Object.entries(historyContract.runtimePackages)) {
      const versions = [expected].flat().map((version) => `${name}==${version}`);
      expect(versions).toContain(pins.find((pin) => pin.startsWith(`${name}==`)));
    }
    expect(lock.includes('nvidia-cuda-runtime-cu12==')).toBe(target === 'linux');
    expect(section).not.toMatch(/pip install|--upgrade|git\+|requirements-minimax-h3-cuda\.txt/);
  });

  // Executes the public Install/Repair entry point with package tools doubled.
  // A Windows runner validates the real NVIDIA install separately; these shell
  // doubles exercise both OS selections on POSIX CI without a GPU or downloads.
  it.skipIf(process.platform === 'win32').each(['windows', 'linux'])('installs and repairs only the %s lock, and refuses failed sync/probes', (target) => {
    const dir = createTempRoot('portos-h3-install-');
    const log = join(dir, 'calls');
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    const executable = (name, script) => {
      writeFileSync(join(bin, name), `#!/bin/bash\nset -eu\n${script}\n`);
      chmodSync(join(bin, name), 0o755);
    };
    executable('uname', `if [[ "$1" == -m ]]; then echo x86_64; else echo "\${TEST_OS}"; fi`);
    executable('python3', 'exit 0');
    executable('ffmpeg', 'exit 0');
    executable('ffprobe', 'exit 0');
    executable('uv', `if [[ "$1" == --version ]]; then echo 'uv 0.13.7'; exit 0; fi\nprintf '%s\\n' "$*" >> "$CALL_LOG"
if [[ "$1" == venv ]]; then
  root="\${@: -1}"
  mkdir -p "$root/$PY_LAYOUT"
  cp "$FAKE_PY" "$root/$PY_LAYOUT/$PY_NAME"
elif [[ "$1 $2" == 'pip sync' ]]; then
  [[ "$*" == *'--require-hashes --only-binary :all:'* ]]
  [[ "$*" == *"requirements-minimax-h3-cuda-$TARGET.lock.txt" ]]
  [[ "\${FAIL_SYNC:-0}" == 0 ]] || exit 41
else
  exit 42
fi`);
    for (const layout of ['bin/uv', 'Scripts/uv.exe']) {
      const tool = join(dir, '.portos/tools/uv-0.13.7', layout);
      mkdirSync(dirname(tool), { recursive: true });
      writeFileSync(tool, readFileSync(join(bin, 'uv')));
      chmodSync(tool, 0o755);
    }
    executable('uv', 'echo "Ambient uv must not execute" >&2; exit 96');
    const fakePy = join(dir, 'fake-python');
    writeFileSync(fakePy, `#!/bin/bash
set -eu
if [[ "$*" == *version_info* ]]; then exit "\${STALE_PYTHON:-0}"; fi
[[ "$*" == *'import torch;'* && "$*" == *'import torchao;'* && "$*" == *MiniMaxH3Transformer3DModel* && "$*" == *MiniMaxH3ImageReference* && "$*" == *'torch.cuda.is_available()'* ]] || exit 43
echo probe >> "$CALL_LOG"
exit "\${FAIL_PROBE:-0}"
`);
    chmodSync(fakePy, 0o755);
    const env = {
      ...process.env,
      ...Object.fromEntries(installFlags.map((flag) => [flag, '0'])),
      INSTALL_MINIMAX_H3_CUDA: '1', HOME: dir, PORTOS_DATA: join(dir, 'data'),
      PYTHON_BIN: 'python3', PATH: `${bin}:${process.env.PATH}`,
      PORTOS_TORCH_CUDA_INDEX: 'https://download.pytorch.org/whl/cu126',
      TARGET: target, TEST_OS: target === 'windows' ? 'MINGW64_NT' : 'Linux',
      PY_LAYOUT: target === 'windows' ? 'Scripts' : 'bin',
      PY_NAME: target === 'windows' ? 'python.exe' : 'python3', FAKE_PY: fakePy, CALL_LOG: log,
    };
    const run = (extra = {}) => {
      writeFileSync(log, '');
      const result = spawnSync('bash', [SETUP_SCRIPT], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 10000 });
      return { ...result, calls: readFileSync(log, 'utf8') };
    };
    const fresh = run();
    expect(fresh.status, fresh.stderr).toBe(0);
    expect(fresh.calls).toContain('venv --managed-python --python 3.11');
    expect(fresh.calls).toContain(`requirements-minimax-h3-cuda-${target}.lock.txt`);
    expect(fresh.stdout).toContain('MiniMax H3 CUDA runtime ready');
    const repair = run();
    expect(repair.status, repair.stderr).toBe(0);
    expect(repair.calls).not.toContain('venv ');
    expect(repair.calls).toContain('pip sync --require-hashes');
    const stale = run({ STALE_PYTHON: '1' });
    expect(stale.status, stale.stderr).toBe(0);
    expect(stale.calls).toContain('venv --clear --managed-python --python 3.11');
    const failedSync = run({ FAIL_SYNC: '1' });
    expect(failedSync.status).toBe(41);
    expect(failedSync.calls).not.toContain('probe');
    expect(failedSync.stdout).not.toContain('runtime ready');
    const failedProbe = run({ FAIL_PROBE: '1' });
    expect(failedProbe.status).toBe(1);
    expect(failedProbe.stderr).toContain('readiness check failed');
    expect(failedProbe.stdout).not.toContain('runtime ready');
    const wrongIndex = run({ PORTOS_TORCH_CUDA_INDEX: 'https://example.com/cu130' });
    expect(wrongIndex.status).toBe(1);
    expect(wrongIndex.calls).toBe('');
    expect(wrongIndex.stderr).toContain('locked to cu126');
  });
});

describe('Wan 2.2 CUDA hash-pinned installation', () => {
  const section = source.slice(source.indexOf('INSTALL_WAN22_CUDA="${'), source.indexOf('INSTALL_MUSICGEN="${'));
  const direct = readFileSync(join(REQUIREMENTS_DIR, 'requirements-wan22-cuda.txt'), 'utf8')
    .split(/\r?\n/).filter((line) => /^[\w.-]+==/.test(line));

  it('omits unused video and image packages from the direct requirements', () => {
    expect(direct.filter((pin) => /^(?:torchvision|imageio(?:-ffmpeg)?)==/i.test(pin))).toEqual([]);
  });

  it.each(['windows', 'linux'])('pins and hashes the entire %s runtime, including CUDA torch', (target) => {
    const lock = readFileSync(join(REQUIREMENTS_DIR, `requirements-wan22-cuda-${target}.lock.txt`), 'utf8');
    const requirements = lock.split(/\r?\n/).filter((line) => /^\w/.test(line));
    const blocks = lock.match(/^[\w.-]+==[^\n]+\n(?:[ \t]+[^\n]*\n?)*/gm) ?? [];
    expect(blocks.length).toBe(requirements.length);
    for (const block of blocks) expect(block).toMatch(/--hash=sha256:[0-9a-f]{64}/);
    const pins = requirements.map((line) => line.replace(/\s*\\$/, ''));
    for (const pin of direct) expect(pins).toContain(pin);
    expect(pins.some((pin) => pin.startsWith('av=='))).toBe(false);
    expect(pins.filter((pin) => /^imageio(?:-ffmpeg)?==/i.test(pin))).toEqual([]);
    expect(pins.find((pin) => pin.startsWith('torch=='))).toMatch(/\+cu126$/);
    expect(pins.some((pin) => /^torchvision==/i.test(pin))).toBe(false);
    expect(lock.includes('nvidia-cuda-runtime-cu12==')).toBe(target === 'linux');
  });

  it('uses only a host-selected hash lock for Install and Repair', () => {
    expect(section).toContain('requirements-wan22-cuda-windows.lock.txt');
    expect(section).toContain('requirements-wan22-cuda-linux.lock.txt');
    expect(section).toContain('pip sync --require-hashes --only-binary :all: --index-strategy unsafe-best-match --python "$WAN22_CUDA_PY" "$WAN22_CUDA_LOCK"');
    expect(section).not.toMatch(/pip install|--upgrade|requirements-wan22-cuda\.txt/);
    expect(section).toContain('portos_uv venv --managed-python --python 3.11');
    expect(section).toContain('portos_uv venv --clear --managed-python --python 3.11');
    expect(section).toContain("(Path(sys.base_prefix) / 'conda-meta').is_dir()");
  });
});

describe('FastVideo MLX Apple Silicon install is hash-pinned', () => {
  const lock = readFileSync(join(REQUIREMENTS_DIR, 'requirements-fastvideo-mlx.lock.txt'), 'utf8');
  const section = source.slice(source.indexOf('INSTALL_FASTVIDEO="${INSTALL_FASTVIDEO:-0}"'), source.indexOf('INSTALL_WAN22="${INSTALL_WAN22:-0}"'));
  const requireMlxHelper = source.match(/^require_mlx_video_profile\(\) \{\n(?:.*\n)*?^\}\n/m)?.[0];

  const runBlock = ({ oldPython = false, appleSilicon = true, pin, preExistingGit = false } = {}) => {
    const dir = createTempRoot('portos-fastvideo-test-');
    const log = join(dir, 'calls.log');
    const fakePython = join(dir, 'python3');
    writeFileSync(fakePython, `#!/bin/bash
echo "py $*" >> "${log}"
case "$*" in
  *version_info*) exit ${oldPython ? 1 : 0} ;;
esac
exit 0
`);
    chmodSync(fakePython, 0o755);
    if (preExistingGit) {
      mkdirSync(join(dir, '.portos', 'fastvideo', '.git'), { recursive: true });
      mkdirSync(join(dir, '.portos', 'fastvideo', '.venv', 'bin'), { recursive: true });
      writeFileSync(join(dir, '.portos', 'fastvideo', '.venv', 'bin', 'python3'), '#!/bin/bash\nexit 0\n');
      chmodSync(join(dir, '.portos', 'fastvideo', '.venv', 'bin', 'python3'), 0o755);
    }
    const script = `set -euo pipefail
INSTALL_FASTVIDEO=1; PYTHON_BIN="${fakePython}"; SCRIPT_DIR="${join(REPO_ROOT, 'scripts')}"; HOME="${dir}"
${pin ? `FASTVIDEO_PIN="${pin}"` : ''}
${requireMlxHelper}
is_apple_silicon() { return ${appleSilicon ? 0 : 1}; }
have() { return 0; }
git() {
  echo "git $*" >> "${log}"
  if [[ "$1" == "clone" ]]; then
    mkdir -p "\${@: -1}/.git"
  fi
}
git_checkout_pin() { echo "git checkout $2" >> "${log}"; }
portos_uv() {
  echo "uv $*" >> "${log}"
  if [[ "$1" == "venv" ]]; then
    mkdir -p "${dir}/.portos/fastvideo/.venv/bin"
    cp "${fakePython}" "${dir}/.portos/fastvideo/.venv/bin/python3"
  fi
}
reset_universal_venv() { :; }
pin_venv_arm64() { :; }
probe_or_fail() { shift 2; echo "probe $*" >> "${log}"; }
${section}`;
    const result = spawnSync(resolveBashBinary(), ['-c', script], { encoding: 'utf8' });
    const calls = existsSync(log) ? readFileSync(log, 'utf8') : '';
    return { ...result, calls };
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

  it('installs the lock with uv pip sync --require-hashes --only-binary :all: and editable package with --no-deps --no-build-isolation', () => {
    expect(section).toContain('portos_uv pip sync --require-hashes --only-binary :all: --python "${FASTVIDEO_PY}" "$FASTVIDEO_LOCK"');
    expect(section).toContain('portos_uv pip install --no-deps --no-build-isolation --python "${FASTVIDEO_PY}" -e "${FASTVIDEO_DIR}"');
    expect(section).not.toContain("pip install --python \"${FASTVIDEO_PY}\" -e '.[mlx]'");
  });

  it('refuses an unsupported host or revision before any clone or installer subprocess', () => {
    const nonApple = runBlock({ appleSilicon: false });
    expect(nonApple.status).toBe(1);
    expect(nonApple.stderr).toContain('FastVideo MLX requires an Apple-Silicon Mac');
    expect(nonApple.calls).toBe('');

    const badPin = runBlock({ pin: 'bad-revision' });
    expect(badPin.status).toBe(1);
    expect(badPin.stderr).toContain("FastVideo MLX has no audited install profile for revision 'bad-revision'. Use the shipped revision fa2d1324c60050cd65209c6aaeac470e7fb412f5.");
    expect(badPin.calls).toBe('');
  });

  it('fresh install and Repair use the same hash-verified runtime and build flags, rejecting unconstrained fallback', () => {
    const fresh = runBlock();
    expect(fresh.status, fresh.stderr).toBe(0);
    expect(fresh.calls).toContain('git clone --progress https://github.com/hao-ai-lab/FastVideo.git');
    expect(fresh.calls).toContain('git checkout fa2d1324c60050cd65209c6aaeac470e7fb412f5');
    expect(fresh.calls).toContain('uv pip sync --require-hashes --only-binary :all: --python');
    expect(fresh.calls).toContain('uv pip install --no-deps --no-build-isolation --python');
    expect(fresh.calls).toContain('probe');
    expect(fresh.calls).not.toContain('--no-build-isolation --no-deps');

    const repair = runBlock({ preExistingGit: true });
    expect(repair.status, repair.stderr).toBe(0);
    expect(repair.calls).not.toContain('git clone');
    expect(repair.calls).toContain('git fetch --progress origin');
    expect(repair.calls).toContain('git checkout fa2d1324c60050cd65209c6aaeac470e7fb412f5');
    expect(repair.calls).toContain('uv pip sync --require-hashes --only-binary :all: --python');
    expect(repair.calls).toContain('uv pip install --no-deps --no-build-isolation --python');
    expect(repair.calls).toContain('probe');
  });

  it('refuses a Python older than the 3.11 floor the lock was compiled for', () => {
    expect(section).toContain('sys.version_info[:2] >= (3, 11)');
    const oldPy = runBlock({ oldPython: true });
    expect(oldPy.status).toBe(1);
    expect(oldPy.stderr).toContain('FastVideo on Apple Silicon needs Python 3.11+');
    expect(oldPy.calls).not.toContain('uv pip sync');
  });

  it('omits unused peft, accelerate, loguru, timm, torchaudio, omegaconf, and duplicate httpx/httpcore packages', () => {
    const names = new Set(Array.from(lock.matchAll(/^([a-z0-9][a-z0-9._-]*)==/gim), ([, name]) => name.toLowerCase()));
    for (const omitted of ['peft', 'accelerate', 'loguru', 'timm', 'torchaudio', 'omegaconf', 'httpx', 'httpcore']) {
      expect(names.has(omitted), omitted).toBe(false);
    }
    for (const kept of ['psutil', 'cloudpickle', 'remote-pdb', 'mlx', 'diffusers', 'transformers', 'huggingface-hub', 'httpx2', 'httpcore2']) {
      expect(names.has(kept), kept).toBe(true);
    }
  });
});
