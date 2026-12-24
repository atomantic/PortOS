import { SETUP_SCRIPT, createTempRoot, createVenv, existsHelper, helper, installTestHooks, pythonRequired, pythonRequiredHelper, resolveVenvPython, shellIfBlocks, source, venvExists } from './setup-image-video.testFixtures.js';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BYOV_RUNTIME_INFO } from '../server/services/videoGen/runtimes.js';

installTestHooks();

it('tells UI-driven BYOV installs that no manual Python configuration is needed', () => {
  expect(source).toContain('PortOS auto-discovers the requested runtime; no Python path or other manual configuration is needed.');
});

describe('setup-image-video venv layout handling (issue #4200)', () => {
  it('defines the shared venv interpreter resolver', () => {
    expect(helper).toBeTruthy();
  });

  it('defines the shared venv-exists predicate', () => {
    expect(existsHelper).toBeTruthy();
  });

  it.skipIf(process.platform === 'win32')('requires no Python only for an explicit mere.run-only install', () => {
    expect(pythonRequiredHelper).toBeTruthy();
    expect(pythonRequired({ INSTALL_MERERUN: '1' })).toBe(false);
    expect(pythonRequired({ INSTALL_MERERUN: '1', INSTALL_LTX25: '1' })).toBe(true);
    expect(pythonRequired({ INSTALL_MERERUN: '1', INSTALL_LTX25_CUDA: '1' })).toBe(true);
    expect(pythonRequired({ INSTALL_MERERUN: '1', INSTALL_WAN22_CUDA: '1' })).toBe(true);
    expect(pythonRequired({ INSTALL_MERERUN: '0' })).toBe(true);
  });

  it('requires both ffmpeg tools before reporting a mere.run install ready', () => {
    const strictGate = source.match(
      /if \[\[ "\$INSTALL_MERERUN" == "1" \]\]; then\n {2}MISSING_REF2VA_TOOLS=\(\)\n(?:.*\n)*?^fi$/m,
    )?.[0];
    expect(strictGate).toContain('for command_name in ffmpeg ffprobe');
    expect(strictGate).toContain('exit 1');
    expect(source).toContain('not required for this mere.run-only install');
  });

  // Windows CI runs Node directly; these bash-execution checks are POSIX-only,
  // while the portable structural guard below still covers every platform.
  it.skipIf(process.platform === 'win32')('passes Bash syntax validation', () => {
    expect(() => execFileSync('bash', ['-n', SETUP_SCRIPT])).not.toThrow();
  });

  it.skipIf(process.platform === 'win32')('resolves a POSIX venv interpreter', () => {
    const { venv, interpreter } = createVenv('posix');
    expect(resolveVenvPython(venv)).toBe(interpreter);
  });

  it.skipIf(process.platform === 'win32')('resolves a Windows venv interpreter', () => {
    const { venv, interpreter } = createVenv('windows');
    expect(resolveVenvPython(venv)).toBe(interpreter);
  });

  it.skipIf(process.platform === 'win32')('venv_exists is true for either layout, false for neither', () => {
    expect(venvExists(createVenv('posix').venv)).toBe(true);
    expect(venvExists(createVenv('windows').venv)).toBe(true);
    const empty = createTempRoot('portos-venv-python-');
    expect(venvExists(empty)).toBe(false);
  });

  it.each([
    ['MiniMax H3 CUDA', 'MINIMAX_H3_CUDA_VENV', 'MINIMAX_H3_CUDA_PY'],
    ['LTX-2.5 CUDA', 'LTX25_CUDA_VENV', 'LTX25_CUDA_PY'],
    ['Wan 2.2 CUDA', 'WAN22_CUDA_VENV', 'WAN22_CUDA_PY'],
    ['AudioLDM2', 'AUDIOLDM2_VENV', 'AUDIOLDM2_PY'],
    ['ACE-Step', 'ACESTEP_VENV', 'ACESTEP_PY'],
    ['MiniMax Music 3 MLX', 'MINIMAX_MUSIC3_MLX_VENV', 'MINIMAX_MUSIC3_MLX_PY'],
    ['MuScriptor', 'MUSCRIPTOR_VENV', 'MUSCRIPTOR_PY'],
    ['FLUX.2', 'FLUX2_VENV', 'FLUX2_PY'],
  ])('%s reuses an existing Windows venv and resolves it with the helper', (_name, venv, python) => {
    expect(source).toContain(`if ! venv_exists "$${venv}"; then`);
    expect(source).toContain(`${python}="$(venv_python "$${venv}")"`);
  });

  it('has no call site that hardcodes a venv interpreter path outside the shared helpers', () => {
    // A literal "$SOMETHING_VENV/bin/python3" assignment outside the helper
    // definitions means a call site bypassed venv_python() and reintroduced
    // the POSIX-only bug this file guards against — EXCEPT for venvs that are
    // gated behind is_macos and can never be created by Windows Python, which
    // legitimately hardcode the POSIX path: mflux (uv-managed, Apple Silicon
    // only) and MusicGen (MLX runtime, is_macos-gated).
    const macosOnlyVenvExemptions = ['MFLUX_VENV', 'MUSICGEN_VENV'];
    const body = macosOnlyVenvExemptions
      .reduce((text, name) => text.replaceAll(`\${${name}}`, '').replaceAll(`$${name}`, ''), source)
      .replace(helper, '')
      .replace(existsHelper, '');
    expect(body).not.toMatch(/\$\{?\w+_VENV\}?\/bin\/python3/);
  });

  it.skipIf(process.platform === 'win32')('treats Rosetta (uname x86_64, hw.optional.arm64=1) as Apple Silicon', () => {
    const helper = source.match(/^is_apple_silicon\(\) \{\n(?:.*\n)*?^\}\n/m)?.[0];
    expect(helper).toBeTruthy();
    expect(source).not.toMatch(/uname -m"\) != "arm64"/);
    expect(source).not.toMatch(/uname -m"\) == "arm64"/);
    expect(source).toMatch(/PORTOS_SETUP_NATIVE=1 exec \/usr\/bin\/arch -arm64 \/bin\/bash "\$0" "\$@"/);
    expect(helper).not.toContain('pin_venv_arm64');
    for (const root of [
      '$MFLUX_VENV', '$UV_PROJECT_ENVIRONMENT', '${FASTVIDEO_DIR}/.venv',
      '${MINIMAX_H3_DIR}/.venv', '$MUSICGEN_VENV', '$AUDIOLDM2_VENV',
      '$ACESTEP_VENV', '$ACESTEP15_VENV', '$MINIMAX_MUSIC3_VENV', '$MINIMAX_MUSIC3_MLX_VENV',
      '$MUSCRIPTOR_VENV', '$FLUX2_VENV', '$MINIMAX_H3_CUDA_VENV', '$LTX25_CUDA_VENV',
      '$WAN22_CUDA_VENV',
    ]) {
      expect(source).toContain(`reset_universal_venv "${root}"`);
      expect(source).toContain(`pin_venv_arm64 "${root}"`);
    }

    const probe = ({ system, machine, arm64Bit }) => {
      const dir = createTempRoot('portos-hwprobe-');
      const uname = join(dir, 'uname');
      const sysctl = join(dir, 'sysctl');
      writeFileSync(uname, `#!/bin/bash
case "$1" in
  -s) printf '%s\\n' '${system}' ;;
  -m) printf '%s\\n' '${machine}' ;;
  *) exit 1 ;;
esac
`);
      writeFileSync(sysctl, `#!/bin/bash
if [[ "$1" == "-n" && "$2" == "hw.optional.arm64" ]]; then
  printf '%s\\n' '${arm64Bit}'
  exit 0
fi
exit 1
`);
      chmodSync(uname, 0o755);
      chmodSync(sysctl, 0o755);
      return execFileSync('bash', ['-c', `${helper}\nis_apple_silicon && echo yes || echo no`], {
        encoding: 'utf8',
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
      }).trim();
    };

    expect(probe({ system: 'Darwin', machine: 'arm64', arm64Bit: '0' })).toBe('yes');
    expect(probe({ system: 'Darwin', machine: 'x86_64', arm64Bit: '1' })).toBe('yes');
    expect(probe({ system: 'Darwin', machine: 'x86_64', arm64Bit: '0' })).toBe('no');
    expect(probe({ system: 'Linux', machine: 'x86_64', arm64Bit: '1' })).toBe('no');
  });

  it.skipIf(process.platform === 'win32')('replaces a universal venv interpreter with an arm64 copy and leaves its target alone', () => {
    const pin = source.match(/^pin_venv_arm64\(\) \{\n(?:.*\n)*?^\}\n/m)?.[0];
    const apple = source.match(/^is_apple_silicon\(\) \{\n(?:.*\n)*?^\}\n/m)?.[0];
    expect(pin).toBeTruthy();
    const dir = createTempRoot('portos-lipo-');
    const uname = join(dir, 'uname');
    const lipo = join(dir, 'lipo');
    const venv = join(dir, 'venv');
    const outside = join(dir, 'outside-python');
    mkdirSync(join(venv, 'bin'), { recursive: true });
    writeFileSync(outside, 'ORIGINAL');
    writeFileSync(uname, `#!/bin/bash
case "$1" in
  -s) printf '%s\\n' 'Darwin' ;;
  -m) printf '%s\\n' "$MACHINE" ;;
  *) exit 1 ;;
esac
`);
    writeFileSync(lipo, `#!/bin/bash
if [[ "$1" == "-archs" ]]; then
  case "$2" in
    *.so|*.dylib) printf '%s\\n' "\${SO_ARCHES:-arm64}" ;;
    *) printf '%s\\n' "$ARCHES" ;;
  esac
  exit 0
fi
if [[ "$1" == "-thin" && "$2" == "arm64" && "$4" == "-output" ]]; then
  printf '%s\\n' 'THIN' > "$5"
  printf '%s\\n' thin >> "$LOG"
  exit 0
fi
exit 1
`);
    chmodSync(uname, 0o755);
    chmodSync(lipo, 0o755);
    const run = (machine, arches, soArches = '') => {
      const link = join(venv, 'bin', 'python3');
      rmSync(link, { force: true });
      rmSync(join(venv, 'lib'), { recursive: true, force: true });
      writeFileSync(outside, 'ORIGINAL');
      execFileSync('ln', ['-s', outside, link]);
      if (soArches) {
        mkdirSync(join(venv, 'lib'), { recursive: true });
        writeFileSync(join(venv, 'lib', 'ext.so'), 'SO');
      }
      const log = join(dir, `lipo-${machine}.log`);
      writeFileSync(log, '');
      execFileSync('bash', ['-c', `${apple}\n${pin}\npin_venv_arm64 "$1"`, 'bash', venv], {
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          ARCHES: arches,
          SO_ARCHES: soArches,
          LOG: log,
          MACHINE: machine,
        },
      });
      return { body: readFileSync(link, 'utf8'), target: readFileSync(outside, 'utf8'), log: readFileSync(log, 'utf8') };
    };
    const universal = run('arm64', 'x86_64 arm64');
    expect(universal.body).toBe('THIN\n');
    expect(universal.target).toBe('ORIGINAL');
    expect(universal.log).toContain('thin');
    const intelWheels = run('arm64', 'x86_64 arm64', 'x86_64');
    expect(intelWheels.body).toBe('ORIGINAL');
    expect(intelWheels.log).toBe('');
    const already = run('arm64', 'arm64');
    expect(already.body).toBe('ORIGINAL');
    expect(already.log).toBe('');
    const translated = run('x86_64', 'x86_64 arm64');
    expect(translated.body).toBe('ORIGINAL');
    expect(translated.log).toBe('');
  });

  it.skipIf(process.platform === 'win32')('deletes a universal venv before reinstall and keeps an arm64-only one', () => {
    const routes = source.match(/^path_routes_through\(\) \{\n(?:.*\n)*?^\}\n/m)?.[0];
    const reset = `${routes}${source.match(/^reset_universal_venv\(\) \{\n(?:.*\n)*?^\}\n/m)?.[0]}`;
    const apple = source.match(/^is_apple_silicon\(\) \{\n(?:.*\n)*?^\}\n/m)?.[0];
    const atLeast = ['python_at_least_minor', 'python_at_least_310']
      .map((name) => source.match(new RegExp(`^${name}\\(\\) \\{\\n(?:.*\\n)*?^\\}\\n`, 'm'))?.[0]).join('');
    expect(routes).toBeTruthy();
    expect(reset).toContain('reset_universal_venv() {');
    expect(atLeast).toBeTruthy();
    const dir = createTempRoot('portos-reset-venv-');
    const uname = join(dir, 'uname');
    const lipo = join(dir, 'lipo');
    const sysctl = join(dir, 'sysctl');
    writeFileSync(uname, `#!/bin/bash
case "$1" in
  -s) printf '%s\\n' 'Darwin' ;;
  -m) printf '%s\\n' "$MACHINE" ;;
  *) exit 1 ;;
esac
`);
    writeFileSync(lipo, `#!/bin/bash
if [[ "$1" == "-archs" ]]; then
  case "$(basename "$2")" in
    recreate) printf '%s\\n' "$RECREATE_ARCHES" ;;
    *) printf '%s\\n' "$ARCHES" ;;
  esac
  exit 0
fi
exit 1
`);
    writeFileSync(sysctl, `#!/bin/bash
printf '%s\\n' '0'
`);
    chmodSync(uname, 0o755);
    chmodSync(lipo, 0o755);
    chmodSync(sysctl, 0o755);
    // Linux CI's /bin is /usr/bin and contains python3. The lipo stub reports
    // ARCHES for every binary except "recreate", so that interpreter looks like
    // a universal replacement and the reset deletes the venv under test.
    const tools = join(dir, 'tools');
    mkdirSync(tools);
    symlinkSync('/bin/bash', join(tools, 'bash'));
    symlinkSync('/bin/rm', join(tools, 'rm'));
    symlinkSync('/usr/bin/readlink', join(tools, 'readlink'));
    const recreate = join(dir, 'recreate');
    writeFileSync(recreate, `#!/bin/bash
case "$*" in
  *version_info*) [[ "\${TOO_OLD:-}" == 1 ]] && exit 1; exit 0 ;;
  *) exit 1 ;;
esac
`);
    chmodSync(recreate, 0o755);
    const run = (machine, arches, recreateArches = 'arm64', tooOld = '') => {
      const venv = join(dir, 'venv');
      rmSync(venv, { recursive: true, force: true });
      mkdirSync(join(venv, 'bin'), { recursive: true });
      writeFileSync(join(venv, 'bin', 'python3'), 'PY');
      execFileSync('bash', ['-c', `${apple}\n${atLeast}\n${reset}\nreset_universal_venv "$1" "$2"`, 'bash', venv, recreate], {
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          ARCHES: arches,
          RECREATE_ARCHES: recreateArches,
          MACHINE: machine,
          TOO_OLD: tooOld,
        },
      });
      return existsSync(venv);
    };
    expect(run('arm64', 'x86_64 arm64')).toBe(false);
    expect(run('arm64', 'x86_64 arm64', 'arm64', '1')).toBe(true);
    expect(run('arm64', 'x86_64 arm64', 'x86_64')).toBe(true);
    expect(run('arm64', 'arm64')).toBe(true);
    expect(run('x86_64', 'x86_64 arm64')).toBe(true);
    const runNamed = (name, recreateArches) => {
      const venv = join(dir, 'venv');
      rmSync(venv, { recursive: true, force: true });
      mkdirSync(join(venv, 'bin'), { recursive: true });
      writeFileSync(join(venv, 'bin', 'python3'), 'PY');
      execFileSync('bash', ['-c', `${apple}\n${atLeast}\n${reset}\nreset_universal_venv "$1" "$2"`, 'bash', venv, name], {
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          ARCHES: 'x86_64 arm64',
          RECREATE_ARCHES: recreateArches,
          MACHINE: 'arm64',
        },
      });
      return existsSync(venv);
    };
    // PYTHON_BIN defaults to the command name python3. [[ -x python3 ]] does
    // not search PATH, so a bare name must still reach the arm64 check.
    expect(runNamed('recreate', 'arm64')).toBe(false);
    expect(runNamed('recreate', 'x86_64')).toBe(true);
    expect(runNamed('missing-python', 'arm64')).toBe(true);
    const inside = join(dir, 'venv');
    rmSync(inside, { recursive: true, force: true });
    mkdirSync(join(inside, 'bin'), { recursive: true });
    const insidePy = join(inside, 'bin', 'python3');
    writeFileSync(insidePy, '#!/bin/bash\nexit 0\n');
    chmodSync(insidePy, 0o755);
    execFileSync('bash', ['-c', `${apple}\n${atLeast}\n${reset}\nreset_universal_venv "$1" "$2"`, 'bash', inside, insidePy], {
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        ARCHES: 'x86_64 arm64',
        RECREATE_ARCHES: 'arm64',
        MACHINE: 'arm64',
      },
    });
    expect(existsSync(inside)).toBe(true);
    const namedRoot = join(dir, 'named-venv');
    const later = join(dir, 'later-python');
    const prepareNamed = () => {
      rmSync(namedRoot, { recursive: true, force: true });
      mkdirSync(join(namedRoot, 'bin'), { recursive: true });
      mkdirSync(later, { recursive: true });
      writeFileSync(join(namedRoot, 'bin', 'python3'), '#!/bin/bash\nexit 0\n');
      chmodSync(join(namedRoot, 'bin', 'python3'), 0o755);
      writeFileSync(join(later, 'python3'), '#!/bin/bash\nexit 0\n');
      chmodSync(join(later, 'python3'), 0o755);
    };
    prepareNamed();
    execFileSync('bash', ['-c', `${apple}\n${atLeast}\n${reset}\nreset_universal_venv "$1" python3`, 'bash', namedRoot], {
      env: {
        ...process.env,
        PATH: `${join(namedRoot, 'bin')}:${later}:${dir}:${process.env.PATH}`,
        ARCHES: 'x86_64 arm64',
        RECREATE_ARCHES: 'arm64',
        MACHINE: 'arm64',
      },
    });
    expect(existsSync(namedRoot)).toBe(false);
    prepareNamed();
    execFileSync('bash', ['-c', `${apple}\n${atLeast}\n${reset}\nreset_universal_venv "$1" python3`, 'bash', namedRoot], {
      env: {
        ...process.env,
        PATH: `${join(namedRoot, 'bin')}:${dir}:${tools}`,
        ARCHES: 'x86_64 arm64',
        RECREATE_ARCHES: 'arm64',
        MACHINE: 'arm64',
      },
    });
    expect(existsSync(namedRoot)).toBe(true);
    const versioned = join(dir, 'versioned-venv');
    rmSync(versioned, { recursive: true, force: true });
    mkdirSync(join(versioned, 'bin'), { recursive: true });
    writeFileSync(join(versioned, 'bin', 'python3.11'), '#!/bin/bash\nexit 0\n');
    chmodSync(join(versioned, 'bin', 'python3.11'), 0o755);
    writeFileSync(join(later, 'python3.13'), '#!/bin/bash\nexit 0\n');
    chmodSync(join(later, 'python3.13'), 0o755);
    execFileSync('bash', ['-c', `${apple}\n${atLeast}\n${reset}\nreset_universal_venv "$1" python3.11`, 'bash', versioned], {
      env: {
        ...process.env,
        PATH: `${join(versioned, 'bin')}:${later}:${dir}:${tools}`,
        ARCHES: 'x86_64 arm64',
        RECREATE_ARCHES: 'arm64',
        MACHINE: 'arm64',
      },
    });
    expect(existsSync(versioned)).toBe(true);
    const relativeHome = join(dir, 'home');
    const relativeVenv = join(relativeHome, 'venv');
    rmSync(relativeHome, { recursive: true, force: true });
    mkdirSync(join(relativeVenv, 'bin'), { recursive: true });
    writeFileSync(join(relativeVenv, 'bin', 'python3'), '#!/bin/bash\nexit 0\n');
    chmodSync(join(relativeVenv, 'bin', 'python3'), 0o755);
    execFileSync('bash', ['-c', `cd "$3"\n${apple}\n${atLeast}\n${reset}\nreset_universal_venv "$1" "$2"`, 'bash', relativeVenv, 'venv/bin/python3', relativeHome], {
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        ARCHES: 'x86_64 arm64',
        RECREATE_ARCHES: 'arm64',
        MACHINE: 'arm64',
      },
    });
    expect(existsSync(relativeVenv)).toBe(true);
    prepareNamed();
    writeFileSync(join(namedRoot, 'bin', 'python3'), '#!/bin/bash\necho INSIDE\n');
    chmodSync(join(namedRoot, 'bin', 'python3'), 0o755);
    writeFileSync(join(later, 'python3'), '#!/bin/bash\necho OUTSIDE\n');
    chmodSync(join(later, 'python3'), 0o755);
    const hashed = execFileSync('bash', ['-c', `set -e\n${apple}\n${atLeast}\n${reset}\npython3 >/dev/null\nreset_universal_venv "$1" python3\npython3`, 'bash', namedRoot], {
      env: {
        ...process.env,
        PATH: `${join(namedRoot, 'bin')}:${later}:${dir}:${tools}`,
        ARCHES: 'x86_64 arm64',
        RECREATE_ARCHES: 'arm64',
        MACHINE: 'arm64',
      },
      encoding: 'utf8',
    });
    expect(hashed).toContain('OUTSIDE');
    expect(hashed).not.toContain('INSIDE');
    // A replacement outside the venv that is a symlink to the venv's own
    // interpreter would dangle once the venv is deleted, whether the caller
    // named it by path or it is the later PATH match for a bare name.
    const aliases = join(dir, 'aliases');
    const runAlias = (python, pathDirs) => {
      prepareNamed();
      rmSync(aliases, { recursive: true, force: true });
      mkdirSync(aliases);
      symlinkSync(join(namedRoot, 'bin', 'python3'), join(aliases, 'python3'));
      execFileSync('bash', ['-c', `${apple}\n${atLeast}\n${reset}\nreset_universal_venv "$1" "$2"`, 'bash', namedRoot, python], {
        env: { ...process.env, PATH: pathDirs.join(':'), ARCHES: 'x86_64 arm64', RECREATE_ARCHES: 'arm64', MACHINE: 'arm64' },
      });
      return existsSync(namedRoot);
    };
    expect(runAlias(join(aliases, 'python3'), [dir, tools])).toBe(true);
    expect(runAlias('python3', [join(namedRoot, 'bin'), aliases, dir, tools])).toBe(true);
    expect(runAlias('python3', [join(namedRoot, 'bin'), aliases, later, dir, tools])).toBe(false);
    // A path that walks through a directory link inside the venv still depends
    // on the venv, even though that link resolves out of it.
    prepareNamed();
    symlinkSync(later, join(namedRoot, 'bin', 'alias'));
    execFileSync('bash', ['-c', `${apple}\n${atLeast}\n${reset}\nreset_universal_venv "$1" "$2"`, 'bash', namedRoot, join(namedRoot, 'bin', 'alias', 'python3')], {
      env: { ...process.env, PATH: [dir, tools].join(':'), ARCHES: 'x86_64 arm64', RECREATE_ARCHES: 'arm64', MACHINE: 'arm64' },
    });
    expect(existsSync(namedRoot)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('does not choose a python inside the venv it may delete', () => {
    const newest = source.match(/^newest_supported_python\(\) \{\n(?:.*\n)*?^\}\n/m)?.[0];
    const atLeast = ['python_at_least_minor', 'python_at_least_310']
      .map((name) => source.match(new RegExp(`^${name}\\(\\) \\{\\n(?:.*\\n)*?^\\}\\n`, 'm'))?.[0]).join('');
    const have = source.match(/^have\(\) \{.*\}\n/m)?.[0];
    expect(newest).toBeTruthy();
    expect(atLeast).toBeTruthy();
    expect(have).toBeTruthy();
    const dir = createTempRoot('portos-newest-py-');
    const venvBin = join(dir, 'venv', 'bin');
    const outside = join(dir, 'outside');
    const tools = join(dir, 'tools');
    mkdirSync(venvBin, { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(tools);
    // Host /bin can contain a newer python3.N than the stub. The search must
    // see only the interpreters this test creates.
    symlinkSync('/bin/bash', join(tools, 'bash'));
    const script = '#!/bin/bash\nexit 0\n';
    writeFileSync(join(venvBin, 'python3'), script);
    writeFileSync(join(outside, 'python3.12'), script);
    chmodSync(join(venvBin, 'python3'), 0o755);
    chmodSync(join(outside, 'python3.12'), 0o755);
    const run = (exclude) => execFileSync(
      'bash',
      ['-c', `${have}\n${atLeast}\n${newest}\nnewest_supported_python "$1"`, 'bash', exclude],
      {
        env: { ...process.env, PATH: `${venvBin}:${outside}:${tools}`, PYTHON_BIN: 'python3' },
        encoding: 'utf8',
      },
    );
    expect(run('').trim()).toBe(join(venvBin, 'python3'));
    expect(run(join(dir, 'venv')).trim()).toBe(join(outside, 'python3.12'));
  });

  it.skipIf(process.platform === 'win32')('points a thinned framework interpreter at its original library', () => {
    const pin = source.match(/^pin_venv_arm64\(\) \{\n(?:.*\n)*?^\}\n/m)?.[0];
    const apple = source.match(/^is_apple_silicon\(\) \{\n(?:.*\n)*?^\}\n/m)?.[0];
    expect(pin).toContain('install_name_tool');
    const dir = createTempRoot('portos-framework-pin-');
    const uname = join(dir, 'uname');
    const lipo = join(dir, 'lipo');
    const otool = join(dir, 'otool');
    const installName = join(dir, 'install_name_tool');
    const codesign = join(dir, 'codesign');
    writeFileSync(uname, `#!/bin/bash
case "$1" in
  -s) printf '%s\\n' 'Darwin' ;;
  -m) printf '%s\\n' 'arm64' ;;
  *) exit 1 ;;
esac
`);
    writeFileSync(lipo, `#!/bin/bash
if [[ "$1" == "-archs" ]]; then
  printf '%s\\n' 'x86_64 arm64'
  exit 0
fi
if [[ "$1" == "-thin" && "$2" == "arm64" && "$4" == "-output" ]]; then
  printf '%s\\n' 'THIN' > "$5"
  exit 0
fi
exit 1
`);
    writeFileSync(otool, `#!/bin/bash
printf '%s\\n' "$1:"
printf '%s\\n' '    @executable_path/../Python3 (compatibility version 3.9.0, current version 3.9.0)'
`);
    writeFileSync(installName, `#!/bin/bash
printf '%s\\n' "$*" >> "$LOG"
exit 0
`);
    writeFileSync(codesign, `#!/bin/bash
printf '%s\\n' codesign >> "$LOG"
exit 0
`);
    for (const bin of [uname, lipo, otool, installName, codesign]) chmodSync(bin, 0o755);
    const framework = join(dir, 'framework');
    const venv = join(dir, 'venv');
    mkdirSync(join(framework, 'bin'), { recursive: true });
    mkdirSync(join(venv, 'bin'), { recursive: true });
    const origin = join(framework, 'bin', 'python3.9');
    const library = join(framework, 'Python3');
    writeFileSync(origin, 'FRAMEWORK');
    writeFileSync(library, 'LIB');
    const link = join(venv, 'bin', 'python3');
    execFileSync('ln', ['-s', origin, link]);
    const log = join(dir, 'tool.log');
    writeFileSync(log, '');
    execFileSync('bash', ['-c', `${apple}\n${pin}\npin_venv_arm64 "$1"`, 'bash', venv], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, LOG: log },
    });
    expect(readFileSync(link, 'utf8')).toBe('THIN\n');
    expect(readFileSync(origin, 'utf8')).toBe('FRAMEWORK');
    expect(readFileSync(log, 'utf8')).toContain(`-change @executable_path/../Python3 ${library}`);
    rmSync(library);
    execFileSync('ln', ['-sfn', origin, link]);
    writeFileSync(log, '');
    execFileSync('bash', ['-c', `${apple}\n${pin}\npin_venv_arm64 "$1"`, 'bash', venv], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, LOG: log },
    });
    expect(readFileSync(link, 'utf8')).toBe('FRAMEWORK');
    expect(readFileSync(log, 'utf8')).toBe('');
  });

  it('captures diagnostics for every aborting install probe', () => {
    const abortProbeBlocks = shellIfBlocks(source)
      .filter((block) => block.includes('2>/dev/null') && /\bexit 1\b/.test(block));

    expect(abortProbeBlocks).toEqual([]);
  });
});

describe('setup-image-video clone/fetch progress reporting', () => {
  // The runtime installer streams the script's stdout AND stderr to the Video
  // Gen install modal, splitting on bare \r so progress redraws surface as log
  // lines. git only writes that progress when stderr is a TTY, which it never
  // is under the installer — so a clone without --progress prints its "Cloning
  // into ..." line and then nothing at all until it finishes. On FastVideo
  // (~434MB) that is a ~10 minute silent gap the UI cannot distinguish from a
  // hung install.
  it('passes --progress to every clone', () => {
    const silentClones = source
      .split('\n')
      .filter((line) => /^\s*git clone\b/.test(line) && !line.includes('--progress'));

    expect(silentClones).toEqual([]);
  });

  it('passes --progress to every fetch that is not deliberately quiet', () => {
    const silentFetches = source
      .split('\n')
      .filter((line) => /\bgit\b.*\bfetch\b/.test(line) && !/^\s*#/.test(line))
      .filter((line) => !line.includes('--progress') && !line.includes('--quiet'));

    expect(silentFetches).toEqual([]);
  });
});

// The pin the installer checks out and the revision the server verifies a
// checkout against are the SAME fact written in two languages. When they drift,
// every install silently provisions a runtime the server then reports as stale —
// and for LTX-2.5 the drifted revision is also the one whose sampler nobody read
// for the i2v frame-one anchor (#5422).
describe('pinned runtime revisions', () => {
  const pinned = Object.values(BYOV_RUNTIME_INFO)
    .filter((info) => info.pinEnvVar && info.expectedRevision);

  it('covers every runtime the registry pins', () => {
    expect(pinned.map((info) => info.id).sort()).toEqual(
      expect.arrayContaining(['ltx25', 'minimax_h3', 'wan22']));
  });

  it.each(pinned.map((info) => [info.id, info]))(
    'installs %s at the revision the registry verifies', (_id, info) => {
      const shellDefault = source.match(
        new RegExp(`^\\s*${info.pinEnvVar}="\\$\\{${info.pinEnvVar}:-([^}"]+)\\}"`, 'm'),
      )?.[1];
      const revision = shellDefault?.startsWith('$')
        ? source.match(new RegExp(`^\\s*${shellDefault.slice(1)}="([a-f0-9]{40})"`, 'm'))?.[1]
        : shellDefault;
      expect(revision).toBe(info.expectedRevision);
    });
});

describe('setup-image-video reproducibility and cleanup (issue #17745)', () => {
  const grabFunction = (name) => source.match(new RegExp(`^${name}\\(\\) \\{\\n(?:.*\\n)*?^\\}\\n`, 'm'))?.[0];

  it('defaults MusicGen mlx-examples to a 40-char commit SHA, not a floating branch', () => {
    const pin = source.match(/^\s*MLX_EXAMPLES_PIN="\$\{MLX_EXAMPLES_PIN:-([^}"]+)\}"/m)?.[1];
    expect(pin).toMatch(/^[a-f0-9]{40}$/);
  });

  it('fetches origin before checking out the pin on every existing ACE-Step clone', () => {
    for (const dir of ['ACESTEP_DIR', 'ACESTEP15_DIR']) {
      const lines = source.split('\n');
      const checkouts = lines.flatMap((line, i) => (line.includes(`git_checkout_pin "\${${dir}}"`) ? [i] : []));
      expect(checkouts).toHaveLength(2);
      for (const i of checkouts) {
        expect(lines.slice(i - 3, i).join('\n')).toContain(`git -C "\${${dir}}" fetch --progress origin`);
      }
    }
  });

  it.skipIf(process.platform === 'win32')('honors a 3.11 floor when choosing a base interpreter', () => {
    const script = ['have() { command -v "$1" >/dev/null 2>&1; }', grabFunction('python_at_least_minor'), grabFunction('newest_supported_python')].join('\n');
    const dir = createTempRoot('portos-py311-');
    symlinkSync('/bin/bash', join(dir, 'bash'));
    const stub = (name, minor) => {
      writeFileSync(join(dir, name), `#!/bin/bash\n[[ "$2" =~ \\(3,\\ ([0-9]+)\\) ]] && (( ${minor} >= BASH_REMATCH[1] ))\n`);
      chmodSync(join(dir, name), 0o755);
    };
    stub('python3', 10);
    stub('python3.11', 11);
    const run = (minor) => spawnSync('bash', ['-c', `${script}\nnewest_supported_python "" ${minor}`], {
      env: { ...process.env, PATH: dir, PYTHON_BIN: 'python3' },
      encoding: 'utf8',
    });
    expect(run(10).stdout.trim()).toBe(join(dir, 'python3'));
    expect(run(11).stdout.trim()).toBe(join(dir, 'python3.11'));
  });

  it('builds FLUX.2 from a 3.11+ base and recreates older venvs', () => {
    expect(source).toContain('newest_supported_python "$FLUX2_VENV" 11');
    expect(source).toContain('! python_at_least_minor 11 "$(venv_python "$FLUX2_VENV")"');
  });

  it.each(['PIN_VENV_TMP', 'MFLUX_SELF_REQ', 'VIDEO_SELF_REQ'])('removes %s on exit even when the script fails', (name) => {
    if (process.platform === 'win32') return;
    const trapLine = source.match(/^trap '.*' EXIT$/m)?.[0];
    expect(trapLine).toContain(`"$${name}"`);
    const dir = createTempRoot('portos-exit-trap-');
    const leaked = join(dir, 'leaked');
    writeFileSync(leaked, 'x');
    const decls = ['PIN_VENV_TMP', 'MFLUX_SELF_REQ', 'VIDEO_SELF_REQ'].map((n) => `${n}=""`).join('\n');
    const result = spawnSync('bash', ['-c', `set -euo pipefail\n${decls}\n${trapLine}\n${name}="$1"\nfalse`, 'bash', leaked]);
    expect(result.status).not.toBe(0);
    expect(existsSync(leaked)).toBe(false);
  });
});
