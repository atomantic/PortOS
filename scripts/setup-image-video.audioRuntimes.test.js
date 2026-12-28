// Exercises setup-image-video.sh through the shared shell fixture.
import { REPO_ROOT, REQUIREMENTS_DIR, createTempRoot, installTestHooks, lockedCudaInstaller, source } from './setup-image-video.testFixtures.js';
import { spawnSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveBashBinary } from '../server/lib/bashResolver.js';

installTestHooks();

describe('MiniMax Music 3 CUDA Install/Repair', () => {
  const direct = readFileSync(join(REQUIREMENTS_DIR, 'requirements-minimax-music3-cuda.txt'), 'utf8')
    .split(/\r?\n/).filter((line) => /^[\w.-]+==/.test(line));

  const installer = (target) => lockedCudaInstaller(target, { flag: 'INSTALL_MINIMAX_MUSIC3', probe: 'ModularPipeline' });

  it.each(['windows', 'linux'])('locks every %s distribution and uses that lock for fresh Install and Repair', (target) => {
    const lock = readFileSync(join(REQUIREMENTS_DIR, `requirements-minimax-music3-cuda-${target}.lock.txt`), 'utf8');
    const requirements = lock.split(/\r?\n/).filter((line) => /^\w/.test(line));
    const blocks = lock.match(/^[\w.-]+==[^\n]+\n(?:[ \t]+[^\n]*\n?)*/gm) ?? [];
    expect(blocks.length).toBe(requirements.length);
    for (const block of blocks) expect(block).toMatch(/--hash=sha256:[0-9a-f]{64}/);
    const pins = requirements.map((line) => line.replace(/\s*\\$/, ''));
    for (const pin of direct) expect(pins).toContain(pin);
    expect(lock).not.toMatch(/git\+|^[\w.-]+\s*@/m);
    expect(lock.includes('nvidia-cuda-runtime-cu12==')).toBe(target === 'linux');

    const install = installer(target);
    expect(install.run()).toContain('MiniMax Music 3 venv ready');
    expect(install.run()).toContain('MiniMax Music 3 venv ready');
    const commands = install.commands().split('\n');
    const syncs = commands.filter((line) => line.startsWith('uv pip'));
    expect(syncs).toHaveLength(2);
    for (const sync of syncs) {
      expect(sync).toContain('pip sync --require-hashes --only-binary :all:');
      expect(sync).toContain('--python ');
      expect(sync).toContain(`requirements-minimax-music3-cuda-${target}.lock.txt`);
    }
    expect(commands.filter((line) => line.startsWith('uv venv'))).toHaveLength(1);
    expect(install.commands()).toContain('venv --managed-python --python 3.11');
    expect(install.commands()).toContain('from diffusers.modular_pipelines.minimax_music3 import MiniMaxMusic3Blocks');
    expect(install.commands()).toContain('assert torch.cuda.is_available()');
    expect(install.commands()).not.toMatch(/pip install|--upgrade|git\+/);
  });

  it('rebuilds an incompatible existing interpreter before syncing during Repair', () => {
    const install = installer('windows');
    install.run();
    expect(install.run({ COMPAT_EXIT: '1' })).toContain('Rebuilding MiniMax Music 3 CUDA');
    expect(install.commands()).toContain('venv --clear --managed-python --python 3.11');
  });

  it.each([{ SYNC_EXIT: '42' }, { PROBE_EXIT: '43' }])('fails Install without reporting ready when sync or the CUDA probe fails (%j)', (failure) => {
    const install = installer('linux');
    let result;
    try { install.run(failure); } catch (error) { result = error; }
    expect(result).toBeDefined();
    expect(result.stdout).not.toContain('MiniMax Music 3 venv ready');
    if (failure.PROBE_EXIT) expect(result.stderr).toContain('MiniMax Music 3 CUDA installed but its runtime probe failed');
    else expect(install.commands()).not.toContain('ModularPipeline');
  });
});

describe.each([
  { runtime: 'MusicGen (MLX)', lock: 'requirements-musicgen-mlx.lock.txt', from: 'INSTALL_MUSICGEN" == "1"', to: 'INSTALL_AUDIOLDM2="${' },
  { runtime: 'MiniMax Music 3 (MLX)', lock: 'requirements-minimax-music3-mlx.lock.txt', from: 'INSTALL_MINIMAX_MUSIC3_MLX" == "1"', to: 'INSTALL_MUSCRIPTOR="${' },
])('$runtime install is hash-pinned', ({ lock: lockName, from, to }) => {
  const lock = readFileSync(join(REQUIREMENTS_DIR, lockName), 'utf8');

  it('every locked package carries a sha256 hash and none comes from a VCS or URL source', () => {
    const blocks = lock.split(/\n(?=[a-z][^\n]*==)/i).filter((b) => /^[a-z][^\n]*==/i.test(b));
    expect(blocks.length).toBeGreaterThan(0);
    for (const block of blocks) expect(block).toMatch(/--hash=sha256:[0-9a-f]{64}/);
    expect(lock).not.toMatch(/^[a-z][^\n]* @ /im);
  });

  it('installs from the lock with --require-hashes and resolves nothing at install time', () => {
    const section = source.slice(source.indexOf(from), source.indexOf(to));
    const binaryOnly = ' --only-binary :all:';
    expect(section).toContain(`pip install --require-hashes --no-deps${binaryOnly} -r "$SCRIPT_DIR/ml/requirements/${lockName}"`);
    expect(section).not.toMatch(/pip install --upgrade/);
  });

  if (lockName === 'requirements-musicgen-mlx.lock.txt') {
    it('omits unused scipy from the MusicGen MLX lock', () => {
      const names = new Set(Array.from(lock.matchAll(/^([a-z0-9][a-z0-9._-]*)==/gim), ([, name]) => name.toLowerCase()));
      expect(names.has('scipy')).toBe(false);
      for (const kept of ['mlx', 'mlx-metal', 'numpy', 'transformers', 'sentencepiece', 'huggingface-hub']) {
        expect(names.has(kept), kept).toBe(true);
      }
    });

    it('drops torch and the packages only it required from the MusicGen MLX lock and probe', () => {
      const names = new Set(Array.from(lock.matchAll(/^([a-z0-9][a-z0-9._-]*)==/gim), ([, name]) => name.toLowerCase()));
      for (const gone of ['torch', 'sympy', 'mpmath', 'networkx', 'jinja2', 'markupsafe', 'setuptools']) {
        expect(names.has(gone), gone).toBe(false);
      }
      const section = source.slice(source.indexOf(from), source.indexOf(to));
      expect(section).toContain('import _musicgen_weights');
      expect(section).not.toMatch(/import[^\n]*\btorch\b/);
    });
  }
});

describe('MiniMax Music 3 MLX Install/Repair', () => {
  const section = source.slice(source.indexOf('INSTALL_MINIMAX_MUSIC3_MLX="${'), source.indexOf('INSTALL_MUSCRIPTOR="${'));

  const installer = () => {
    const dir = createTempRoot('portos-music3-mlx-');
    const log = join(dir, 'calls');
    const python = join(dir, 'python');
    const venvPython = join(dir, 'venv-python');
    writeFileSync(python, `#!/bin/bash
set -eu
echo "$*" >> "$CALL_LOG"
if [[ "$*" == *version_info* ]]; then
  if [[ "$0" == *venv-python ]]; then exit "\${OLD_VENV:-0}"; fi
  exit "\${OLD_PYTHON:-0}"
fi
if [[ "$*" == *'pip install'* ]]; then exit "\${INSTALL_EXIT:-0}"; fi
if [[ "$*" == *'from mlx_audio.music import load'* ]]; then exit "\${PROBE_EXIT:-0}"; fi
`);
    chmodSync(python, 0o755);
    writeFileSync(venvPython, readFileSync(python));
    chmodSync(venvPython, 0o755);
    const body = `set -e
is_apple_silicon() { [[ "$TARGET" == apple ]]; }
reset_universal_venv() { :; }
venv_exists() { [[ "\${REUSE:-0}" == 1 ]]; }
venv_python() { echo "$VENV_PYTHON"; }
pin_venv_arm64() { :; }
probe_or_fail() { shift 2; "$@" || exit 1; }
${section}`;
    const run = (extra = {}) => {
      writeFileSync(log, '');
      const result = spawnSync(resolveBashBinary(), ['-c', body], {
        encoding: 'utf8', env: { ...process.env, HOME: dir.replaceAll('\\', '/'), PYTHON_BIN: python.replaceAll('\\', '/'), VENV_PYTHON: venvPython.replaceAll('\\', '/'), SCRIPT_DIR: join(REPO_ROOT, 'scripts').replaceAll('\\', '/'), CALL_LOG: log.replaceAll('\\', '/'), INSTALL_MINIMAX_MUSIC3_MLX: '1', TARGET: 'apple', ...extra },
      });
      return { ...result, calls: readFileSync(log, 'utf8') };
    };
    return run;
  };

  it('keeps every source pin in the complete lock and applies it during fresh Install and Repair', () => {
    const lock = readFileSync(join(REQUIREMENTS_DIR, 'requirements-minimax-music3-mlx.lock.txt'), 'utf8');
    const direct = readFileSync(join(REQUIREMENTS_DIR, 'requirements-minimax-music3-mlx.txt'), 'utf8').split('\n').filter((line) => /^[\w.-]+(?:\[.*?\])?==/.test(line));
    for (const pin of direct) expect(lock).toContain(`${pin.replace(/\[.*?\]/, '')} \\`);
    const run = installer();
    for (const extra of [{}, { REUSE: '1' }]) {
      const result = run(extra);
      expect(result.status, result.stderr).toBe(0);
      expect(result.calls).toContain('pip install --require-hashes --no-deps --only-binary :all: -r');
      expect(result.calls).toContain('from mlx_audio.music import load');
      expect(result.stdout).toContain('MiniMax Music 3 MLX venv ready');
      expect(result.calls.includes('-m venv')).toBe(!extra.REUSE);
    }
  });

  it('installs nothing on unsupported hosts or Python versions', () => {
    const run = installer();
    const host = run({ TARGET: 'linux' });
    expect(host.status).toBe(0);
    expect(host.calls).toBe('');
    const python = run({ OLD_PYTHON: '1' });
    expect(python.status).toBe(1);
    expect(python.stderr).toContain('requires Python 3.12+');
    expect(python.calls).not.toMatch(/-m venv|pip install|from mlx_audio/);
    const oldVenv = run({ REUSE: '1', OLD_VENV: '1' });
    expect(oldVenv.status).toBe(1);
    expect(oldVenv.stderr).toContain('requires a Python 3.12+ rebuild');
    expect(oldVenv.calls).not.toContain('pip install');
  });

  it('repairs a supported existing venv even when the selected base interpreter is older', () => {
    const result = installer()({ REUSE: '1', OLD_PYTHON: '1' });
    expect(result.status, result.stderr).toBe(0);
    expect(result.calls).toContain('pip install --require-hashes --no-deps --only-binary :all:');
    expect(result.stdout).toContain('MiniMax Music 3 MLX venv ready');
    expect(result.calls).not.toContain('-m venv');
  });

  it.each([{ INSTALL_EXIT: '41' }, { PROBE_EXIT: '42' }])('does not report readiness after installation/probe failure (%j)', (failure) => {
    const result = installer()(failure);
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain('venv ready');
    if (failure.INSTALL_EXIT) expect(result.calls).not.toContain('from mlx_audio.music');
  });

  it('omits unused sounddevice, miniaudio, cffi, scipy, sentencepiece, and jinja2 packages from the MiniMax Music 3 MLX lock', () => {
    const lock = readFileSync(join(REQUIREMENTS_DIR, 'requirements-minimax-music3-mlx.lock.txt'), 'utf8');
    const names = new Set(Array.from(lock.matchAll(/^([a-z0-9][a-z0-9._-]*)==/gim), ([, name]) => name.toLowerCase()));
    for (const omitted of ['sounddevice', 'cffi', 'pycparser', 'miniaudio', 'scipy', 'sentencepiece', 'jinja2', 'markupsafe']) {
      expect(names.has(omitted), omitted).toBe(false);
    }
    for (const kept of ['mlx-audio', 'mlx', 'mlx-metal', 'numpy', 'transformers', 'huggingface-hub', 'tokenizers', 'safetensors']) {
      expect(names.has(kept), kept).toBe(true);
    }
  });
});

it.each(['mlx', 'cuda-linux', 'cuda-windows'])('MuScriptor %s locks inference without the web server or CLI', (target) => {
  const lock = readFileSync(join(REQUIREMENTS_DIR, `requirements-muscriptor-${target}.lock.txt`), 'utf8');
  const blocks = lock.match(/^[\w.-]+==[^\n]+\n(?:[ \t]+[^\n]*\n?)*/gm) ?? [];
  const names = blocks.map((block) => block.split('==', 1)[0].toLowerCase().replace(/[_.-]+/g, '-'));
  for (const name of [
    'fastapi', 'starlette', 'uvicorn', 'uvloop', 'httptools', 'watchfiles', 'websockets',
    'python-dotenv', 'python-multipart', 'pydantic', 'pydantic-core', 'annotated-types',
    'typing-inspection', 'opentelemetry-api', 'httpx', 'httpcore', 'typer', 'annotated-doc',
    'rich', 'markdown-it-py', 'mdurl', 'pygments', 'shellingham',
  ]) {
    expect(names).not.toContain(name);
  }
  for (const name of [
    'muscriptor', 'beat-this', 'einops', 'mido', 'numpy', 'packaging', 'safetensors', 'soundfile',
    'torch', 'torchaudio', 'rotary-embedding-torch', 'soxr', 'huggingface-hub', 'hf-xet', 'httpx2', 'httpcore2',
  ]) {
    expect(names).toContain(name);
  }
  const muscriptor = blocks.find((block) => block.startsWith('muscriptor=='));
  expect(muscriptor).toMatch(/^muscriptor==0\.4\.0\s/);
  for (const block of blocks) expect(block).toMatch(/--hash=sha256:[0-9a-f]{64}/);
});

describe('MuScriptor Apple Silicon install is hash-pinned', () => {
  const lock = readFileSync(join(REQUIREMENTS_DIR, 'requirements-muscriptor-mlx.lock.txt'), 'utf8');
  const section = source.slice(source.indexOf('INSTALL_MUSCRIPTOR" == "1"'), source.indexOf('INSTALL_FLUX2="${'));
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
    expect(appleBranch).toContain('pip install --require-hashes --no-deps --only-binary :all: -r "$SCRIPT_DIR/ml/requirements/requirements-muscriptor-mlx.lock.txt"');
    expect(appleBranch).not.toMatch(/pip install --upgrade/);
  });

  it('the updater refresh also refuses source distributions', () => {
    const updater = readFileSync(new URL('./update.mjs', import.meta.url), 'utf8');
    expect(updater).toContain("'--require-hashes', '--no-deps', '--only-binary', ':all:',\n      '-r', 'scripts/ml/requirements/requirements-muscriptor-mlx.lock.txt'");
  });

  it('refuses a Python older than the 3.11 floor the lock was compiled for', () => {
    expect(appleBranch).toContain('sys.version_info[:2] >= (3, 11)');
  });

  it('installs nothing on Linux/Windows outside the hash-pinned CUDA locks', () => {
    expect(otherBranch).not.toMatch(/pip install|--upgrade/);
  });
});

describe('AudioLDM2 Apple Silicon install is hash-pinned', () => {
  const lock = readFileSync(join(REQUIREMENTS_DIR, 'requirements-audioldm2-mlx.lock.txt'), 'utf8');
  const section = source.slice(source.indexOf('INSTALL_AUDIOLDM2" == "1"'), source.indexOf('INSTALL_ACESTEP="${'));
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
    expect(appleBranch).toContain('pip install --require-hashes --no-deps --only-binary :all: -r "$SCRIPT_DIR/ml/requirements/requirements-audioldm2-mlx.lock.txt"');
    expect(appleBranch).not.toMatch(/pip install --upgrade/);
  });

  it('refuses a Python older than the 3.11 floor the lock was compiled for', () => {
    expect(appleBranch).toContain('sys.version_info[:2] >= (3, 11)');
  });

  it('installs nothing on Linux/Windows outside the hash-pinned CUDA locks', () => {
    expect(otherBranch).not.toMatch(/pip install|--upgrade/);
  });

  it('omits unused scipy from the AudioLDM2 Apple Silicon lock', () => {
    expect(lock).not.toMatch(/^scipy==/m);
  });
});

it.each(['windows', 'linux'])('omits unused scipy from the AudioLDM2 %s CUDA lock', (target) => {
  const lock = readFileSync(join(REQUIREMENTS_DIR, `requirements-audioldm2-cuda-${target}.lock.txt`), 'utf8');
  expect(lock).not.toMatch(/^scipy==/m);
});

describe.each([
  { runtime: 'AudioLDM2', lockName: 'audioldm2', flag: 'INSTALL_AUDIOLDM2', probe: 'AudioLDM2Pipeline', probeImport: 'from diffusers import AudioLDM2Pipeline' },
  { runtime: 'MuScriptor', lockName: 'muscriptor', flag: 'INSTALL_MUSCRIPTOR', probe: 'TranscriptionModel', probeImport: 'from muscriptor import TranscriptionModel' },
  { runtime: 'FLUX.2', lockName: 'flux2', flag: 'INSTALL_FLUX2', probe: 'Flux2KleinPipeline', probeImport: 'from diffusers import Flux2KleinPipeline, Flux2KleinKVPipeline, QwenImage21Pipeline' },
])('$runtime Windows/Linux Install/Repair', ({ runtime, lockName, flag, probe, probeImport }) => {
  const direct = readFileSync(join(REQUIREMENTS_DIR, `requirements-${lockName}-cuda.txt`), 'utf8')
    .split(/\r?\n/).filter((line) => /^[\w.-]+(\[[\w,-]+\])?==/.test(line))
    .map((line) => line.replace(/\[[\w,-]+\]/, ''));
  const installer = (target) => lockedCudaInstaller(target, { flag, probe });

  it.each(['windows', 'linux'])('locks every %s distribution and uses that lock for fresh Install and Repair', (target) => {
    const lock = readFileSync(join(REQUIREMENTS_DIR, `requirements-${lockName}-cuda-${target}.lock.txt`), 'utf8');
    const requirements = lock.split(/\r?\n/).filter((line) => /^\w/.test(line));
    const blocks = lock.match(/^[\w.-]+==[^\n]+\n(?:[ \t]+[^\n]*\n?)*/gm) ?? [];
    expect(blocks.length).toBe(requirements.length);
    for (const block of blocks) expect(block).toMatch(/--hash=sha256:[0-9a-f]{64}/);
    const pins = requirements.map((line) => line.replace(/\s*\\$/, ''));
    expect(direct.length).toBeGreaterThan(0);
    for (const pin of direct) expect(pins).toContain(pin);
    expect(pins.some((pin) => pin.startsWith('hf-xet=='))).toBe(true);
    expect(lock).not.toMatch(/git\+|^[\w.-]+\s*@/m);
    expect(lock.includes('nvidia-cuda-runtime-cu12==')).toBe(target === 'linux');

    const install = installer(target);
    expect(install.run()).toContain(`${runtime} venv ready`);
    expect(install.run()).toContain(`${runtime} venv ready`);
    const commands = install.commands().split('\n');
    const syncs = commands.filter((line) => line.startsWith('uv pip'));
    expect(syncs).toHaveLength(2);
    for (const sync of syncs) {
      expect(sync).toContain('pip sync --require-hashes --only-binary :all:');
      expect(sync).toContain(`requirements-${lockName}-cuda-${target}.lock.txt`);
    }
    expect(commands.filter((line) => line.startsWith('uv venv'))).toHaveLength(1);
    expect(install.commands()).toContain('venv --managed-python --python 3.11');
    expect(install.commands()).toContain(probeImport);
    expect(install.commands()).not.toMatch(/pip install|--upgrade|git\+/);
  });

  it('rebuilds an incompatible existing interpreter before syncing during Repair', () => {
    const install = installer('linux');
    install.run();
    expect(install.run({ COMPAT_EXIT: '1' })).toContain(`Rebuilding ${runtime} CUDA`);
    expect(install.commands()).toContain('venv --clear --managed-python --python 3.11');
  });

  it.each([{ SYNC_EXIT: '42' }, { PROBE_EXIT: '43' }])('fails Install without reporting ready when sync or the probe fails (%j)', (failure) => {
    const install = installer('windows');
    let result;
    try { install.run(failure); } catch (error) { result = error; }
    expect(result).toBeDefined();
    expect(result.stdout).not.toContain(`${runtime} venv ready`);
    if (failure.PROBE_EXIT) expect(result.stderr).toContain(`${runtime} venv built but`);
    else expect(install.commands()).not.toContain(probe);
  });
});
