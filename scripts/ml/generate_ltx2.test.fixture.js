import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { resolveTestPython } from '../../server/lib/testHelper.js';

const script = join(dirname(fileURLToPath(import.meta.url)), 'generate_ltx2.py');

// Probe for an interpreter that actually RUNS rather than assuming a name — on
// Windows a bare `python` can be a Store alias STUB that exists and exits
// non-zero. Null when there is genuinely none, so the suite skips rather than
// failing. Every helper exercised here is import-free by design (stdlib only),
// so no mlx/ltx wheel is needed.
const pyBin = resolveTestPython();
const runPython = (source) => execFileSync(pyBin, ['-c', source, script], { encoding: 'utf8' });

const importRunner = [
  'import importlib.util, sys',
  // The bridge probes MLX at import time; these stdlib fixtures must not
  // accidentally initialize an installed native wheel or its Metal device.
  'sys.modules.setdefault("mlx", None)',
  'from pathlib import Path',
  'script = Path(sys.argv[1])',
  'spec = importlib.util.spec_from_file_location("generate_ltx2", script)',
  'runner = importlib.util.module_from_spec(spec)',
  'spec.loader.exec_module(runner)',
].join('\n');

export { importRunner, pyBin, runPython, script };
