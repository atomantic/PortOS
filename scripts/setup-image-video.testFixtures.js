import { execFileSync } from 'child_process';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { afterEach } from 'vitest';
import { resolveBashBinary } from '../server/lib/bashResolver.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const SETUP_SCRIPT = join(REPO_ROOT, 'scripts', 'setup-image-video.sh');

const REQUIREMENTS_DIR = join(REPO_ROOT, 'scripts', 'ml', 'requirements');

const source = readFileSync(SETUP_SCRIPT, 'utf8');

const helper = source.match(/^venv_python\(\) \{\n(?:.*\n)*?^\}\n/m)?.[0];

const existsHelper = source.match(/^venv_exists\(\) \{.*\}\n/m)?.[0];

const pythonRequiredHelper = source.match(/^python_required\(\) \{\n(?:.*\n)*?^\}\n/m)?.[0];

const tempVenvs = [];

const installFlags = [
  'INSTALL_MFLUX', 'INSTALL_VIDEO', 'INSTALL_LTX2', 'INSTALL_LTX25',
  'INSTALL_LTX25_CUDA', 'INSTALL_FASTVIDEO', 'INSTALL_WAN22', 'INSTALL_WAN22_CUDA', 'INSTALL_MINIMAX_H3',
  'INSTALL_MERERUN', 'INSTALL_MINIMAX_H3_CUDA', 'INSTALL_MUSICGEN',
  'INSTALL_AUDIOLDM2', 'INSTALL_ACESTEP', 'INSTALL_ACESTEP15',
  'INSTALL_MINIMAX_MUSIC3', 'INSTALL_MINIMAX_MUSIC3_MLX',
  'INSTALL_MUSCRIPTOR', 'INSTALL_FLUX2',
];

// Install the fixture's uv function at the private executable boundary. An
// ambient executable is deliberately unnecessary; production must select this
// path for both POSIX and native Windows venv layouts.
const seedPrivateUv = `
for layout in bin/uv Scripts/uv.exe; do
  tool="$HOME/.portos/tools/uv-0.13.7/$layout"
  mkdir -p "$(dirname "$tool")"
  {
    printf '#!/usr/bin/env bash\\n'
    printf 'if [[ "$1" == --version ]]; then echo "uv 0.13.7"; exit 0; fi\\n'
    declare -f uv
    printf 'uv "$@"\\n'
  } > "$tool"
  chmod +x "$tool"
done
uv() { echo "Ambient uv must not execute" >&2; return 96; }
`;

function createTempRoot(prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  tempVenvs.push(root);
  return root;
}

function createVenv(layout) {
  const venv = createTempRoot('portos-venv-python-');
  const interpreter = join(venv, layout === 'posix' ? 'bin/python3' : 'Scripts/python.exe');
  mkdirSync(dirname(interpreter), { recursive: true });
  writeFileSync(interpreter, '');
  chmodSync(interpreter, 0o755);
  return { venv, interpreter };
}

function resolveVenvPython(venv) {
  return execFileSync('bash', ['-c', `${helper}\nvenv_python "$1"`, 'bash', venv], {
    encoding: 'utf8',
  }).trim();
}

function venvExists(venv) {
  const result = execFileSync(
    'bash',
    ['-c', `${existsHelper}\nvenv_exists "$1" && echo yes || echo no`, 'bash', venv],
    { encoding: 'utf8' }
  ).trim();
  return result === 'yes';
}

function pythonRequired(env = {}) {
  const installEnv = Object.fromEntries(installFlags.map((name) => [name, env[name] ?? '0']));
  const assignments = Object.entries(installEnv)
    .map(([name, value]) => `${name}=${JSON.stringify(value)}`)
    .join('\n');
  const result = execFileSync(
    'bash',
    ['-c', `${assignments}\n${pythonRequiredHelper}\npython_required && echo yes || echo no`],
    { encoding: 'utf8', env: process.env },
  ).trim();
  return result === 'yes';
}

function shellIfBlocks(text) {
  const blocks = [];
  const stack = [];

  for (const line of text.split('\n')) {
    stack.forEach((block) => block.lines.push(line));

    if (/^[ \t]*if\b/.test(line)) {
      stack.push({
        abortProbe: /^[ \t]*if[ \t]+!/.test(line),
        lines: [line],
      });
    }

    if (/^[ \t]*fi\b/.test(line)) {
      const block = stack.pop();
      if (block?.abortProbe) blocks.push(block.lines.join('\n'));
    }
  }

  return blocks;
}

// Runs the real installer with uv/python stubbed: only `uv venv` and `uv pip sync`
// are allowed, so any unlocked install fails the run.
function lockedCudaInstaller(target, { flag, probe }) {
  const home = createTempRoot('portos-cuda-install-');
  const log = join(home, 'commands.log');
  const stub = join(home, 'python-stub');
  writeFileSync(stub, `#!/usr/bin/env bash
printf 'python %s\\n' "$*" >> "$LOG"
if [[ "$*" == *sys.version_info* ]]; then exit "\${COMPAT_EXIT:-0}"; fi
if [[ "$*" == *"$PROBE_MARKER"* ]]; then exit "\${PROBE_EXIT:-0}"; fi
exit 0
`);
  const run = (env = {}) => execFileSync(resolveBashBinary(), ['-c', `
set -euo pipefail
export HOME="$TEST_HOME"
uname() { if [[ "\${1:-}" == -m ]]; then echo x86_64; else echo "$TARGET"; fi; }
git() {
  printf 'git %s\\n' "$*" >> "$LOG"
  if [[ "$1" == clone ]]; then mkdir -p "\${@: -1}/.git"; fi
}
uv() {
  printf 'uv %s\\n' "$*" >> "$LOG"
  if [[ "$1" == venv ]]; then
    local root="\${@: -1}" layout=bin/python3
    if [[ "$TARGET" == MINGW64_NT* ]]; then layout=Scripts/python.exe; fi
    mkdir -p "$(dirname "$root/$layout")"
    cp "$STUB" "$root/$layout"
    chmod +x "$root/$layout"
  elif [[ "$1 $2" == 'pip sync' ]]; then
    return "\${SYNC_EXIT:-0}"
  elif [[ "$1 $2 $3" == 'pip install --no-deps' && -n "\${ALLOW_LOCAL_INSTALL:-}" ]]; then
    return 0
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
      PYTHON_BIN: 'true', [flag]: '1', PROBE_MARKER: probe,
      PORTOS_TORCH_CUDA_INDEX: 'https://download.pytorch.org/whl/cu126',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return { run, commands: () => readFileSync(log, 'utf8') };
}

function installTestHooks() {
  afterEach(() => {
    while (tempVenvs.length) rmSync(tempVenvs.pop(), { recursive: true, force: true });
  });
}

export {
  REPO_ROOT,
  REQUIREMENTS_DIR,
  SETUP_SCRIPT,
  createTempRoot,
  createVenv,
  existsHelper,
  helper,
  installFlags,
  installTestHooks,
  lockedCudaInstaller,
  pythonRequired,
  pythonRequiredHelper,
  resolveVenvPython,
  seedPrivateUv,
  shellIfBlocks,
  source,
  venvExists,
};
