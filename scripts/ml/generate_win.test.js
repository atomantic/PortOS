import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolveTestPython, PY_SUBPROCESS_TIMEOUT_MS } from '../../server/lib/testHelper.js';

const script = fileURLToPath(new URL('./generate_win.py', import.meta.url));
const pyBin = resolveTestPython();
const pin = 'e58e28c39631af4d1468ee57a853764e11c1d37e';
const stockRepo = 'Lightricks/LTX-Video-0.9.5';

const runLoader = (args) => JSON.parse(execFileSync(pyBin, ['-B', '-c', [
  'import json, os, runpy, sys',
  'from types import SimpleNamespace',
  'for name in ("numpy", "cv2"):',
  '    sys.modules[name] = SimpleNamespace()',
  'sys.modules["torch"] = SimpleNamespace(bfloat16="bfloat16", version=SimpleNamespace(cuda=None))',
  'sys.modules["PIL"] = SimpleNamespace(Image=None)',
  'sys.modules["_runner_common"] = SimpleNamespace(emit_runtime_fingerprint=lambda *a, **kw: None)',
  'class LoaderReached(Exception): pass',
  'def model_loader(mode):',
  '    def load(source, **kwargs):',
  '        print(json.dumps(dict(mode=mode, source=source, **kwargs)))',
  '        raise LoaderReached',
  '    return SimpleNamespace(from_pretrained=load)',
  'sys.modules["diffusers"] = SimpleNamespace(LTXPipeline=model_loader("text"), LTXImageToVideoPipeline=model_loader("image"))',
  'os.makedirs = lambda *a, **kw: None',
  'sys.argv = sys.argv[1:]',
  'try: runpy.run_path(sys.argv[0], run_name="__main__")',
  'except LoaderReached: pass',
].join('\n'), script, '--prompt', 'clouds', '--output', 'probe.mp4', ...args], {
  encoding: 'utf8',
  timeout: PY_SUBPROCESS_TIMEOUT_MS,
}).trim());

describe.skipIf(!pyBin)('legacy CUDA LTX checkpoint selection', () => {
  it('pins the standalone default', () => {
    expect(runLoader([])).toEqual({
      mode: 'text', source: stockRepo, revision: pin, torch_dtype: 'bfloat16', local_files_only: false,
    });
  });

  it.each([
    ['text', []],
    ['image', ['--image', 'test.png']],
  ])('loads the exact cached snapshot offline for %s', (mode, imageArgs) => {
    const repo = 'example-org/ltx-fork';
    const revision = 'f'.repeat(40);
    expect(runLoader(['--repo', repo, '--revision', revision, '--snapshot', 'cached-snapshot', ...imageArgs])).toEqual({
      mode, source: 'cached-snapshot', revision, torch_dtype: 'bfloat16', local_files_only: true,
    });
  });

  it('does not apply the stock pin to an unpinned fork', () => {
    expect(runLoader(['--repo', 'example-org/ltx-fork']).revision).toBeNull();
  });
});
