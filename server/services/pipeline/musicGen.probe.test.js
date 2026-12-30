// Runs each music engine's real readiness probe against stub packages, in the
// states the sidecars report as broken. A failing probe is what puts
// "Install runtime" on the Music page.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { PY_SUBPROCESS_TIMEOUT_MS, PY_TEST_TIMEOUT_MS, resolveTestPython } from '../../lib/testHelper.js';
import { MUSICGEN_RUNTIME_DIR } from '../../lib/pythonSetup.js';
import { ENGINES } from './musicGen.js';

const python = resolveTestPython();
const root = mkdtempSync(join(tmpdir(), 'portos-music-probe-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const musicgen = {
  'musicgen.py': 'from encodec import EncodecModel\nfrom t5 import T5\nclass MusicGen:\n    def sanitize(weights): return weights\n',
  'encodec.py': 'class EncodecModel: pass\n',
  't5.py': 'class Tokenizer: pass\nclass T5: pass\n',
};

function probe(engineId, files) {
  const dir = mkdtempSync(join(root, `${engineId}-`));
  for (const [name, source] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), source);
  }
  const source = ENGINES[engineId].healthProbe.replace(MUSICGEN_RUNTIME_DIR, dir);
  // -S keeps site-packages out, so only the stubs can satisfy an import.
  execFileSync(python, ['-S', '-c', source], {
    stdio: 'pipe',
    timeout: PY_SUBPROCESS_TIMEOUT_MS,
    env: { ...process.env, PYTHONPATH: dir, PYTHONDONTWRITEBYTECODE: '1' },
  });
}

describe.skipIf(!python)('music engine readiness probes', () => {
  it('passes a MusicGen runtime without torch, which its lock does not install', () => {
    expect(() => probe('musicgen', musicgen)).not.toThrow();
  }, PY_TEST_TIMEOUT_MS);

  it('passes an ACE-Step runtime without the packages its Apple Silicon lock omits', () => {
    const pipeline = 'from loguru import logger\nimport torchvision.transforms as transforms\nimport librosa\n'
      + 'from spacy.lang.en import English\nclass ACEStepPipeline: pass\n';
    expect(() => probe('acestep', {
      'torch.py': '', 'acestep/__init__.py': '', 'acestep/pipeline_ace_step.py': pipeline,
    })).not.toThrow();
  }, PY_TEST_TIMEOUT_MS);

  it.each([
    ['musicgen', 'a missing MusicGen class', { ...musicgen, 'musicgen.py': '' }],
    ['musicgen', 'loader names PortOS does not pin', { ...musicgen, 't5.py': 'class T5: pass\n' }],
    ['audioldm2', 'a diffusers without AudioLDM2Pipeline', { 'torch.py': '', 'diffusers.py': '' }],
    ['acestep', 'an acestep without ACEStepPipeline', { 'torch.py': '', 'acestep/__init__.py': '', 'acestep/pipeline_ace_step.py': '' }],
  ])('reports %s not ready for %s', (engineId, _state, files) => {
    expect(() => probe(engineId, files)).toThrow();
  }, PY_TEST_TIMEOUT_MS);
});
