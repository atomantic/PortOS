import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runPixal3dCudaGenerate } from './pixal3dCuda.js';
import { runPixal3dMpsGenerate } from './pixal3dMps.js';
import { pinRmbgRevision, RMBG_REVISION } from './rmbgRevision.js';
import { runTrellis2Generate, trellis2VenvPython } from './trellis2.js';
import { runTrellis2CudaGenerate } from './trellis2Cuda.js';

const LOAD_LINE = '            model_name, trust_remote_code=True';
const PINNED_LINE = `            model_name, revision="${RMBG_REVISION}", trust_remote_code=True`;
// Line layout of the upstream wrapper at the source commits the lanes pin.
const UPSTREAM = `class BiRefNet:
    def __init__(self, model_name: str = "ZhengPeng7/BiRefNet"):
        self.model = AutoModelForImageSegmentation.from_pretrained(
${LOAD_LINE}
        )
        self.model.eval()
`;
const PINNED = UPSTREAM.replace(LOAD_LINE, PINNED_LINE);
const WRAPPER = 'pipelines/rembg/BiRefNet.py';

let base;
beforeEach(() => { base = mkdtempSync(join(tmpdir(), 'rmbg-pin-')); });
afterEach(() => { rmSync(base, { recursive: true, force: true }); });

const put = (path, content = '') => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
};

describe('pinRmbgRevision', () => {
  const wrapper = (content) => put(join(base, 'BiRefNet.py'), content);

  it('pins the upstream wrapper, leaves it unchanged after that, and replaces an older pin', () => {
    const path = wrapper(UPSTREAM);
    pinRmbgRevision(path);
    expect(readFileSync(path, 'utf8')).toBe(PINNED);
    pinRmbgRevision(path);
    expect(readFileSync(path, 'utf8')).toBe(PINNED);
    writeFileSync(path, PINNED.replace(RMBG_REVISION, '0'.repeat(40)));
    pinRmbgRevision(path);
    expect(readFileSync(path, 'utf8')).toBe(PINNED);
  });

  it.each([
    ['no remote-code load', 'class BiRefNet: pass\n'],
    ['a floating revision', UPSTREAM.replace('model_name, ', 'model_name, revision="main", ')],
    ['a second remote-code load', `${UPSTREAM}other(name, trust_remote_code=True)\n`],
    ['two matching loads', UPSTREAM + UPSTREAM],
  ])('refuses %s without touching the file', (_name, content) => {
    const path = wrapper(content);
    expect(() => pinRmbgRevision(path)).toThrow(/Repair/);
    expect(readFileSync(path, 'utf8')).toBe(content);
  });

  it('refuses a missing wrapper', () => {
    expect(() => pinRmbgRevision(join(base, 'absent.py'))).toThrow(/Repair/);
  });
});

// Every lane, each in the current and the older source layout it still runs from.
// `files` make the lane look installed; `source` is the root holding the upstream package.
const LANES = [
  ['TRELLIS.2 MPS, private profile', runTrellis2Generate, () => ({
    files: [trellis2VenvPython(base), join(base, 'trellis2/.venv/portos-profile.json'), join(base, 'trellis2/.venv/portos-source/generate.py')],
    source: 'trellis2/.venv/portos-source/TRELLIS.2/trellis2',
  })],
  ['TRELLIS.2 MPS, legacy clone', runTrellis2Generate, () => ({
    files: [trellis2VenvPython(base), join(base, 'trellis2/generate.py')],
    source: 'trellis2/TRELLIS.2/trellis2',
  })],
  ['TRELLIS.2 CUDA, private profile', runTrellis2CudaGenerate, () => ({
    files: [join(base, 'trellis2-cuda/.conda/bin/python'), join(base, 'trellis2-cuda/.conda/portos-profile.json')],
    source: 'trellis2-cuda/.conda/portos-source/trellis2',
  })],
  ['TRELLIS.2 CUDA, legacy clone', runTrellis2CudaGenerate, () => ({
    files: [join(base, 'conda/envs/trellis2/bin/python')],
    source: 'trellis2-cuda/trellis2',
  })],
  ['Pixal3D MPS, private profile', runPixal3dMpsGenerate, () => ({
    files: [join(base, 'pixal3d-mps/.venv/bin/python'), join(base, 'pixal3d-mps/.venv/portos-source/generate_mps.py')],
    source: 'pixal3d-mps/.venv/portos-source/pixal3d',
  })],
  ['Pixal3D MPS, legacy clone', runPixal3dMpsGenerate, () => ({
    files: [join(base, 'pixal3d-mps/.venv/bin/python'), join(base, 'pixal3d-mps/generate_mps.py')],
    source: 'pixal3d-mps/pixal3d',
  })],
  ['Pixal3D CUDA, private profile', runPixal3dCudaGenerate, () => ({
    files: [join(base, 'pixal3d/.conda/bin/python'), join(base, 'pixal3d/.conda/portos-profile.json'), join(base, 'pixal3d/.conda/portos-source/Pixal3D/inference.py')],
    source: 'pixal3d/.conda/portos-source/Pixal3D/pixal3d',
  })],
  ['Pixal3D CUDA, legacy clone', runPixal3dCudaGenerate, () => ({
    files: [join(base, 'conda/envs/pixal3d/bin/python'), join(base, 'pixal3d/Pixal3D/inference.py')],
    source: 'pixal3d/Pixal3D/pixal3d',
  })],
];

describe.each(LANES)('%s', (_name, run, layout) => {
  const start = (content) => {
    const { files, source } = layout();
    for (const file of files) put(file);
    mkdirSync(join(base, source), { recursive: true });
    const wrapper = join(base, source, WRAPPER);
    if (content !== null) put(wrapper, content);
    let atSpawn;
    const spawnImpl = vi.fn(() => {
      atSpawn = readFileSync(wrapper, 'utf8');
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = vi.fn();
      process.nextTick(() => child.emit('close', 1));
      return child;
    });
    // Confine discovery to the temp install, so a real conda env on the host is never picked up.
    const exists = (path) => path.startsWith(base) && existsSync(path);
    const render = () => run({
      base, exists, spawnImpl, imagePath: 'input.png', env: { CONDA_ROOT: join(base, 'conda') }, postprocessGlb: vi.fn(),
    }).promise;
    return { render, spawnImpl, atSpawn: () => atSpawn };
  };

  it('pins the wrapper before the render process starts', async () => {
    const lane = start(UPSTREAM);
    // The fake child writes no GLB; only what was on disk at spawn time matters here.
    await lane.render().catch(() => {});
    expect(lane.spawnImpl).toHaveBeenCalledOnce();
    expect(lane.atSpawn()).toBe(PINNED);
  });

  it.each([['an unexpected', 'class BiRefNet: pass\n'], ['a missing', null]])(
    'refuses %s wrapper before any process starts',
    (_case, content) => {
      const lane = start(content);
      expect(lane.render).toThrow(expect.objectContaining({ code: 'IMAGE_TO_3D_RMBG_UNPINNED' }));
      expect(lane.spawnImpl).not.toHaveBeenCalled();
    },
  );
});
