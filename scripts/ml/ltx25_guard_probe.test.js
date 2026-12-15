import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PY_SUBPROCESS_TIMEOUT_MS, PY_TEST_TIMEOUT_MS } from '../../server/lib/testHelper.js';

// Drives generate_ltx2.py's built options through the PINNED upstream
// pipelines' own guards (#20716: upstream raises on TeaCache for LTX-2.5
// packs, which signature binding cannot see). Needs an LTX-2.5 venv whose
// checkout is a clean tree at LTX25_EXPECTED_REVISION — the repaired runtime
// at ~/.portos/ltx-2.5-mlx, or one named by PORTOS_LTX25_TEST_PYTHON — and
// skips otherwise (CI has no MLX runtime). No weights are read.
const probe = fileURLToPath(new URL('./ltx25_guard_probe.py', import.meta.url));
const runtimes = readFileSync(new URL('../../server/services/videoGen/runtimeRegistry.js', import.meta.url), 'utf8');
const pin = runtimes.match(/export const LTX25_EXPECTED_REVISION = '([a-f0-9]{40})'/)[1];

const python = [
  process.env.PORTOS_LTX25_TEST_PYTHON,
  join(homedir(), '.portos', 'ltx-2.5-mlx', '.venv', 'bin', 'python'),
].find((candidate) => candidate && existsSync(candidate)
  && spawnSync(candidate, [probe, '--check-pin', pin], { stdio: 'ignore', timeout: 60_000 }).status === 0) || null;

const runProbe = (args) => {
  const work = mkdtempSync(join(tmpdir(), 'ltx25-guards-'));
  try {
    const result = spawnSync(python, [probe, work, '--prompt', 'a red ball', '--width', '512', '--height', '320',
      '--num-frames', '41', '--fps', '24', ...args], {
      encoding: 'utf8', timeout: PY_SUBPROCESS_TIMEOUT_MS,
      env: { ...process.env, TMPDIR: work, PYTHONDONTWRITEBYTECODE: '1' },
    });
    return { status: result.status, log: result.stderr || '' };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
};

const FAST = ['--speed-profile', 'fast', '--steps', '8', '--stage2-steps', '3', '--cfg-scale', '1', '--teacache',
  '--require-adapter', 'ltx-2.5-22b-distilled-lora-450-bf16.safetensors'];

describe.skipIf(!python)('generate_ltx2.py options against the pinned LTX-2.5 guards', () => {
  it.each([
    ['quality one-stage text', ['--mode', 'text']],
    ['quality two-stage text', ['--mode', 'text', '--cfg-scale', '3', '--steps', '30']],
    ['image with strength', ['--mode', 'image', '--image', 'a.png', '--image-strength', '0.7']],
    ['inspire reference', ['--mode', 'image', '--image', 'a.png', '--i2v-reference-mode', 'inspire',
      '--image-strength', '0.35', '--cfg-scale', '3']],
    ['first/last frame', ['--mode', 'fflf', '--image', 'a.png', '--last-image', 'b.png', '--cfg-scale', '3']],
    ['audio-to-video', ['--mode', 'a2v', '--audio', 's.wav', '--image', 'a.png', '--cfg-scale', '3', '--no-teacache']],
  ])('%s reaches the first weight load without tripping a guard', (_name, args) => {
    const { status, log } = runProbe(args);
    expect(log).toMatch(/GUARDS-PASSED /);
    expect(status).toBe(0);
  }, PY_TEST_TIMEOUT_MS);

  // Upstream's `_check_teacache_supported` raises on an LTX-2.5 pack. A Fast
  // request (or a stale one that still asks for TeaCache) must render the
  // schedule without it and say so, never fail before sampling.
  it.each([
    ['fast text', ['--mode', 'text', ...FAST]],
    ['fast image', ['--mode', 'image', '--image', 'a.png', ...FAST]],
    ['audio-to-video without --no-teacache', ['--mode', 'a2v', '--audio', 's.wav', '--cfg-scale', '3']],
  ])('%s drops TeaCache and passes the guard', (_name, args) => {
    const { status, log } = runProbe(args);
    expect(log).toMatch(/STATUS:TeaCache dropped for this render: TeaCache is calibrated for LTX-2\.3 only/);
    expect(log).toMatch(/GUARDS-PASSED /);
    expect(log).not.toMatch(/"enable_teacache": true/);
    expect(status).toBe(0);
  }, PY_TEST_TIMEOUT_MS);
});
