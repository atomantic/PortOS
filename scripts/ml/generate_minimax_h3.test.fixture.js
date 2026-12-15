import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { resolveTestPython } from '../../server/lib/testHelper.js';

const script = join(dirname(fileURLToPath(import.meta.url)), 'generate_minimax_h3.py');

// Probe for an interpreter that actually RUNS rather than assuming a name.
// On Windows a machine with no Store-installed Python still has `python` on
// PATH as an alias STUB: it exists, exits non-zero, and prints "Python was
// not found". A name-only choice passes there and then every case dies with
// an opaque "Command failed" — and PortOS provisions its own interpreters
// (~/.portos venvs), so a box can be set up for image/video gen while the
// bare name is still a stub. Null when there is genuinely none, so the suite
// skips instead of failing.
const pyBin = resolveTestPython();
const runPython = (source) => execFileSync(pyBin, ['-c', source, script], {
  encoding: 'utf8',
});

// Route the runner's warnings into stdout so a case can assert on them, with
// the same reconfigure the runnable script tests use: Windows CI's python
// writes cp1252, and PortOS's ⚠️-prefixed log lines are unencodable there — the
// print would abort the case before its assertion rather than fail it.
const captureWarnings = [
  'import sys',
  'if hasattr(sys.stdout, "reconfigure"):',
  '    sys.stdout.reconfigure(encoding="utf-8", errors="replace")',
  'sys.stderr = sys.stdout',
].join('\n');

// A stand-in for the decoded PIL keyframe `encode` receives: the cache reads
// only the three attributes the digest is taken from, so the suite can exercise
// keying without Pillow (which CI's bare python3 does not have either).
const stubImage = [
  'class StubImage:',
  '    def __init__(self, mode, size, data):',
  '        self.mode, self.size, self._data = mode, size, data',
  '    def tobytes(self): return self._data',
].join('\n');

// The pin facts these corrections guard against moved to `_minimax_h3_mlx_pins.py`
// so the install-time probe and these render-time guards read one copy. Reach the
// module the RUNNER imported rather than loading a second one by spec: a private
// copy would let a rebinding here pass while the code under test still read the
// shipped digest.
const importPins = 'pins = sys.modules["_minimax_h3_mlx_pins"]';

const importRunner = [
  'import importlib.util, sys',
  'from pathlib import Path',
  'script = Path(sys.argv[1])',
  'spec = importlib.util.spec_from_file_location("generate_minimax_h3", script)',
  'runner = importlib.util.module_from_spec(spec)',
  'spec.loader.exec_module(runner)',
].join('\n');

// validate_args reads the namespace argparse produces, so every field it touches
// has to be present here — a hand-built literal per test drifts the moment a flag
// is added (and fails as an AttributeError rather than an assertion). One builder
// carries the parser's own defaults; each test overrides only what it exercises.
const VALIDATE_ARGS_DEFAULTS = {
  fps: 24,
  width: 512,
  height: 320,
  num_frames: 124,
  steps: 9,
  image: [],
  anchor: [],
  lora: [],
  lora_scale: [],
  text_encoder_id: null,
  text_encoder_file: [],
  text_encoder_shim_root: null,
  text_encoder_key_prefix: [],
  text_encoder_final_norm_key: null,
  // Not read by validate_args — prompt_embedding_identity (#5443) reads these
  // off the same Namespace, and one builder keeps both from drifting.
  runtime_revision: "runtime-revision",
  checkpoint_repo: "example/checkpoint",
  checkpoint_revision: "checkpoint-revision",
};
const argsExpr = (overrides = {}) => {
  const fields = Object.entries({ ...VALIDATE_ARGS_DEFAULTS, ...overrides })
    .map(([key, value]) => `${key}=${value === null ? 'None' : JSON.stringify(value)}`);
  return `args = SimpleNamespace(${fields.join(', ')})`;
};

// Stand-in for the pinned runtime: the installers below reach for
// `minimax_h3_mlx.text_encoder.MiniMaxH3TextEncoder`, so every case that
// exercises one has to put a class there first. `preamble` runs before the
// class body, for recorders the stub's methods close over.
const stubPin = (classBody, preamble = []) => [
  'import sys, types',
  ...preamble,
  'class MiniMaxH3TextEncoder:',
  ...classBody,
  'module = types.ModuleType("minimax_h3_mlx.text_encoder")',
  'module.MiniMaxH3TextEncoder = MiniMaxH3TextEncoder',
  'sys.modules["minimax_h3_mlx"] = types.ModuleType("minimax_h3_mlx")',
  'sys.modules["minimax_h3_mlx.text_encoder"] = module',
].join('\n');

// The merge correction guards itself with `inspect.getsource`, which needs a
// real file — so that stand-in is written out and imported rather than declared
// inline. Each `encodeBody` entry is a PYTHON expression evaluated against the
// already-imported runner, so the line under test comes from the runner's own
// constant instead of a copy that could drift from it. The result is carried as
// a COMMENT: the stub only has to look like the pin to `getsource`, not run.
const filePin = (encodeBody) => [
  'import atexit, importlib.util, shutil, sys, tempfile, types',
  'temp = tempfile.mkdtemp()',
  'atexit.register(shutil.rmtree, temp, True)',
  'pin = Path(temp) / "pinned_text_encoder.py"',
  'pin.write_text("\\n".join([',
  '    "class MiniMaxH3TextEncoder:",',
  '    "    def encode(self, prompt, images=None):",',
  ...encodeBody.map((expr) => `    "        # " + ${expr},`),
  '    "        return (\'pinned\', prompt, images)",',
  ']))',
  'spec = importlib.util.spec_from_file_location("minimax_h3_mlx.text_encoder", pin)',
  'module = importlib.util.module_from_spec(spec)',
  'sys.modules["minimax_h3_mlx"] = types.ModuleType("minimax_h3_mlx")',
  'sys.modules["minimax_h3_mlx.text_encoder"] = module',
  'spec.loader.exec_module(module)',
  'MiniMaxH3TextEncoder = module.MiniMaxH3TextEncoder',
].join('\n');

export { argsExpr, captureWarnings, filePin, importPins, importRunner, pyBin, runPython, stubImage, stubPin };
