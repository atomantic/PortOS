import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEPTH_MAP_PYTHON_PACKAGES } from './image/depthMap.js';
import { JEV_PYTHON_PACKAGES } from './jev.js';
import { MODEL_ABUSE_GUARD_PYTHON_PACKAGES } from './modelAbuseGuard.js';
import { PRIVATE_UV_VERSION, privateUvDir } from './privateUv.js';
import { UV_RELEASE_ARCHIVES, UV_VERSION } from './uv/release.js';
import { LOCK_PROFILES, lockEntryText, lockProfileUnsupportedReason, planLockedRepair } from './pythonLockProfiles.js';

const directPins = (lockFile) => readFileSync(lockFile.replace('.lock.txt', '.txt'), 'utf8')
  .split('\n').filter((line) => /^[A-Za-z0-9]/.test(line)).map((line) => line.trim());

describe('locked runtime profiles', () => {
  it.each(Object.values(LOCK_PROFILES))('$id lock hashes every entry and documents a dated, reproducible regeneration', (profile) => {
    const lock = readFileSync(profile.lockFile, 'utf8');
    const entries = lock.split(/\n(?=[A-Za-z0-9])/).filter((entry) => /^[A-Za-z0-9][\w.-]*==/.test(entry));
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) expect(entry, entry.split(' ')[0]).toMatch(/--hash=sha256:[0-9a-f]{64}/);
    expect(lock).toContain('--exclude-newer <UTC date at least 3 days ago>');
    expect(lock).toContain('--generate-hashes');
    expect(lock).toContain('OSV');
  });

  it('uses the bundled GGUF converter modules on Apple Silicon', () => {
    const profile = LOCK_PROFILES['conversational-gemma-converter'];
    expect(lockProfileUnsupportedReason(profile, { platform: 'darwin', arch: 'arm64' })).toBeNull();
    expect(lockProfileUnsupportedReason(profile, { platform: 'darwin', arch: 'x64' })).toMatch(/darwin\/x64/);
    expect(lockEntryText(profile, 'gguf')).toBe('');
    expect(lockEntryText(profile, 'mistral-common')).toBe('');
  });

  it('keeps the Prompt Guard, jev and depth map JS pins identical to the source requirements the lock was compiled from', () => {
    const source = directPins(LOCK_PROFILES['guard-runtime'].lockFile);
    expect(source).toEqual([...MODEL_ABUSE_GUARD_PYTHON_PACKAGES]);
    expect([...JEV_PYTHON_PACKAGES]).toEqual([...MODEL_ABUSE_GUARD_PYTHON_PACKAGES]);
    expect([...DEPTH_MAP_PYTHON_PACKAGES]).toEqual([...MODEL_ABUSE_GUARD_PYTHON_PACKAGES]);
    const lock = readFileSync(LOCK_PROFILES['guard-runtime'].lockFile, 'utf8');
    for (const spec of source) expect(lock, spec).toContain(`${spec.replace('huggingface_hub', 'huggingface-hub')} ;`);
  });

  it('keeps the mflux-video superset on the same mflux direct pins as the shared mflux lock', () => {
    const mflux = directPins(LOCK_PROFILES.mflux.lockFile);
    const video = directPins(LOCK_PROFILES['mflux-video'].lockFile);
    expect(mflux.length).toBeGreaterThan(0);
    for (const pin of mflux) expect(video).toContain(pin);
  });

  it('omits unused PyTorch, GUI OpenCV, Matplotlib, release HTTP, and hf-transfer packages from the shared mflux lock', () => {
    for (const name of [
      'torch', 'sympy', 'mpmath', 'networkx', 'setuptools',
      'opencv-python', 'matplotlib', 'contourpy', 'cycler', 'fonttools', 'kiwisolver',
      'pyparsing', 'python-dateutil', 'tzdata', 'requests', 'urllib3', 'charset-normalizer', 'hf-transfer',
    ]) {
      expect(lockEntryText(LOCK_PROFILES.mflux, name), name).toBe('');
    }
    for (const name of [
      'torch', 'sympy', 'mpmath', 'networkx', 'setuptools',
      'opencv-python', 'matplotlib', 'contourpy', 'cycler', 'fonttools', 'kiwisolver',
      'pyparsing', 'python-dateutil', 'tzdata', 'hf-transfer',
    ]) {
      expect(lockEntryText(LOCK_PROFILES['mflux-video'], name), name).toBe('');
    }
  });

  it('limits the mflux-video lock to shared mflux dependencies and the LTX-2 inference additions', () => {
    const packageNames = (profile) => new Set(
      Array.from(readFileSync(profile.lockFile, 'utf8').matchAll(/^([a-z0-9][a-z0-9-]*)==/gm), ([, name]) => name),
    );
    expect(packageNames(LOCK_PROFILES['mflux-video'])).toEqual(new Set([
      ...packageNames(LOCK_PROFILES.mflux),
      'cffi', 'charset-normalizer', 'mlx-video-with-audio', 'mlx-vlm',
      'opencv-python-headless', 'pycparser', 'requests', 'soundfile', 'urllib3',
    ]));
  });

  it('locks the AuK and Laya runtimes with the build backend their commit-pinned source installs use', () => {
    const locks = Object.fromEntries(['auk-mlx', 'laya-mlx'].map((id) => [id, readFileSync(LOCK_PROFILES[id].lockFile, 'utf8')]));
    // Installed with --no-build-isolation: an absent backend would silently fall back to nothing, not to PyPI.
    expect(locks['auk-mlx']).toMatch(/^setuptools==/m);
    // Every torch < 2.13 / transformers < 5.10 release carries OSV advisories (#15670).
    const aukPin = (name) => locks['auk-mlx'].match(new RegExp(`^${name}==(\\d+)\\.(\\d+)\\.`, 'm'))?.slice(1).map(Number);
    expect(aukPin('torch')).toEqual([2, expect.any(Number)]);
    expect(aukPin('torch')[1]).toBeGreaterThanOrEqual(13);
    expect(aukPin('transformers')).toEqual([5, expect.any(Number)]);
    expect(aukPin('transformers')[1]).toBeGreaterThanOrEqual(10);
    expect(locks['laya-mlx']).toMatch(/^hatchling==/m);
    expect(locks['laya-mlx']).toMatch(/^mlx==0\.32\./m);
    for (const profile of [LOCK_PROFILES['auk-mlx'], LOCK_PROFILES['laya-mlx']]) {
      expect(lockProfileUnsupportedReason(profile, { platform: 'darwin', arch: 'arm64' })).toBeNull();
      expect(lockProfileUnsupportedReason(profile, { platform: 'linux', arch: 'x64' })).toMatch(/no hash-pinned lock/);
    }
  });

  it('omits the PyTorch AuK stack, qwen-omni-utils, PyAV, and their exclusive dependencies from the MLX lock', () => {
    for (const name of [
      'torchaudio', 'torchdiffeq', 'x-transformers', 'einops', 'einx', 'frozendict', 'loguru', 'torch-einops-utils',
      'qwen-omni-utils', 'av', 'librosa', 'numba', 'llvmlite', 'scikit-learn', 'scipy',
      'audioread', 'pooch', 'requests', 'urllib3', 'charset-normalizer', 'certifi',
    ]) {
      expect(lockEntryText(LOCK_PROFILES['auk-mlx'], name), name).toBe('');
    }
  });

  it('covers Qwen3-TTS runner imports and the pinned MLX-Audio design and reference paths', () => {
    const profile = LOCK_PROFILES['qwen3-tts-mlx'];
    expect(profile.environments).toEqual([{ platform: 'darwin', arch: 'arm64' }]);
    const runner = readFileSync(new URL('../../scripts/ml/qwen3_tts_runner.py', import.meta.url), 'utf8');
    const exercised = ['download_model', 'probe_runtime', 'write_model_audio', 'run_synthesis']
      .map(name => runner.match(new RegExp(`^def ${name}\\([^]*?(?=^def )`, 'm'))?.[0] || '').join('\n');
    // The probe and synthesis include imports exclusive to the CPU/CUDA branches.
    const excluded = new Set(['torch', 'qwen_tts']);
    const byModule = { mlx_audio: 'mlx-audio', huggingface_hub: 'huggingface-hub' };
    const imported = new Set(Array.from(exercised.matchAll(/^\s+(?:import|from) (\w+)/gm), ([, name]) => name)
      .filter(name => !excluded.has(name)));
    // The runner itself has no other function-local imports in these paths.
    expect(imported).toEqual(new Set(['huggingface_hub', 'transformers', 'mlx', 'mlx_audio', 'miniaudio', 'soundfile', 'numpy']));
    const lock = readFileSync(profile.lockFile, 'utf8');
    const entries = lock.split(/\n(?=[A-Za-z0-9])/).slice(1);
    for (const entry of entries) expect(entry).toMatch(/platform_machine == 'arm64' and sys_platform == 'darwin'/);
    for (const name of [
      ...Array.from(imported, mod => byModule[mod] ?? mod),
      'cffi', 'mlx-lm', 'pycparser', 'pyyaml', 'scipy', 'sentencepiece', 'tokenizers', 'tqdm',
    ]) {
      expect(lockEntryText(profile, name), name).toMatch(/--hash=sha256:[0-9a-f]{64}/);
    }
    for (const name of ['sounddevice', 'torch', 'qwen-tts']) expect(lockEntryText(profile, name), name).toBe('');
  });

  it('pins the private uv bootstrap to the version PortOS runs, with a digest for every distribution', () => {
    const { lockFile } = LOCK_PROFILES['uv-bootstrap'];
    expect(directPins(lockFile)).toEqual([`uv==${PRIVATE_UV_VERSION}`]);
    const lock = readFileSync(lockFile, 'utf8');
    expect(lock).toContain(`uv==${PRIVATE_UV_VERSION}`);
    expect(lock.match(/--hash=sha256:/g).length).toBeGreaterThan(5);
  });

  it('keeps every uv pin consumer on the one pinned version', () => {
    const root = new URL('../../', import.meta.url);
    const read = (path) => readFileSync(new URL(path, root), 'utf8');
    expect(UV_VERSION).toBe(PRIVATE_UV_VERSION);
    expect(read('scripts/ml/requirements/requirements-uv-bootstrap.txt')).toContain(`uv==${UV_VERSION}`);
    // setup-image-video.sh derives its tool directory from the same requirements line, so it names ~/.portos/tools/uv-<version>.
    expect(read('scripts/setup-image-video.sh')).toContain("requirements-uv-bootstrap.txt");
    expect(read('scripts/setup-image-video.sh')).toContain('uv-${PORTOS_UV_VERSION}');
    expect(privateUvDir().endsWith(`uv-${UV_VERSION}`)).toBe(true);
    for (const [target, [triple, digest]] of Object.entries(UV_RELEASE_ARCHIVES)) {
      expect(triple, target).toMatch(/^[a-z0-9_]+-[a-z]+-[a-z0-9-]+$/);
      expect(digest, target).toMatch(/^[0-9a-f]{64}$/);
    }
    for (const path of ['scripts/setup-reactor.js', 'server/services/mkserveRuntimeInstall.js', 'server/lib/privateUv.js']) {
      expect(read(path), path).not.toMatch(/['"]\d+\.\d+\.\d+['"]/);
    }
  });

  it('extracts exactly one distribution, with its hashes, for a targeted force-reinstall', () => {
    const entry = lockEntryText(LOCK_PROFILES['mflux-video'], 'mlx-video-with-audio');
    expect(entry).toMatch(/^mlx-video-with-audio==/);
    expect(entry.match(/^[A-Za-z0-9][\w.-]*==/gm)).toHaveLength(1);
    expect(entry).toMatch(/--hash=sha256:[0-9a-f]{64}/);
    expect(lockEntryText(LOCK_PROFILES['mflux-video'], 'not-a-package')).toBe('');
  });

  it('refuses hosts no lock environment covers with a precise report', () => {
    const guard = LOCK_PROFILES['guard-runtime'];
    expect(lockProfileUnsupportedReason(guard, { platform: 'linux', arch: 'x64' })).toBeNull();
    expect(lockProfileUnsupportedReason(guard, { platform: 'darwin', arch: 'x64' })).toMatch(/no hash-pinned lock for darwin\/x64/);
    expect(lockProfileUnsupportedReason(LOCK_PROFILES.mflux, { platform: 'win32', arch: 'x64' })).toMatch(/win32\/x64/);
  });

  describe('generic repair dispatch', () => {
    it('chooses the smallest lock owning every requested package, by pip name or specifier', () => {
      expect(planLockedRepair(['mflux', 'transformers', 'huggingface_hub'], { appleSilicon: true }).profile.id).toBe('mflux');
      expect(planLockedRepair(['mflux', 'opencv-python-headless'], { appleSilicon: true }).profile.id).toBe('mflux-video');
      expect(planLockedRepair(['mflux', 'mlx_vlm', 'mlx-video-with-audio>=0.1.35'], { appleSilicon: true }).profile.id).toBe('mflux-video');
    });

    it('reports packages no lock covers instead of solving them', () => {
      const plan = planLockedRepair(['mflux', 'diffusers'], { appleSilicon: true });
      expect(plan.profile).toBeUndefined();
      expect(plan.unresolved).toEqual([{ name: 'diffusers', reason: expect.stringContaining('hash-pinned') }]);
      expect(planLockedRepair(['numpy'], { appleSilicon: false }).unresolved).toHaveLength(1);
    });
  });
});
