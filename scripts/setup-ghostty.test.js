import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setupGhostty } from './setup-ghostty.js';

let base;
let home;
let bin;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'ghostty-setup-'));
  home = join(base, 'home');
  bin = join(base, 'bin');
  mkdirSync(home);
  mkdirSync(bin);
  writeFileSync(join(home, '.zshrc'), '# existing\n');
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

function makeRoot(name = 'repo') {
  const rootDir = join(base, name);
  mkdirSync(join(rootDir, 'shell/themes'), { recursive: true });
  writeFileSync(join(rootDir, 'shell/themes/blue.conf'), 'background = 000000\n');
  writeFileSync(join(rootDir, 'shell/ghostty.sh'), 'echo sourced\n');
  return rootDir;
}

function installBinary(name = 'ghostty') {
  writeFileSync(join(bin, name), '');
  chmodSync(join(bin, name), 0o755);
}

function run(platform, { rootDir = makeRoot(), env = { PATH: bin } } = {}) {
  const lines = [];
  // Ignore any real /Applications/Ghostty.app on the host.
  const exists = (p) => p.startsWith(base) && existsSync(p);
  setupGhostty({ platform, env, home, rootDir, exists, log: (line) => lines.push(line) });
  return lines.join('\n');
}

const zshrc = () => readFileSync(join(home, '.zshrc'), 'utf8');
const macThemes = () => join(home, 'Library/Application Support/com.mitchellh.ghostty/themes/blue.conf');
const xdgThemes = () => join(home, '.config/ghostty/themes/blue.conf');

describe('setupGhostty', () => {
  it('does nothing when Ghostty is absent', () => {
    expect(run('darwin')).toContain('not detected');
    expect(existsSync(macThemes())).toBe(false);
    expect(zshrc()).toBe('# existing\n');
  });

  it('detects the macOS app bundle and installs themes and the source line', () => {
    mkdirSync(join(home, 'Applications/Ghostty.app'), { recursive: true });
    const rootDir = makeRoot();
    run('darwin', { rootDir });
    expect(existsSync(macThemes())).toBe(true);
    expect(zshrc()).toContain(`source '${join(rootDir, 'shell/ghostty.sh')}'`);
  });

  it('detects a Linux PATH binary and uses the XDG themes directory', () => {
    installBinary();
    run('linux');
    expect(existsSync(xdgThemes())).toBe(true);
    expect(zshrc()).toContain('# PortOS Ghostty shell integration');
  });

  it('finds a PATHEXT binary on Windows and never touches ~/.zshrc', () => {
    installBinary('ghostty.EXE');
    const output = run('win32', { env: { Path: bin, PATHEXT: '.EXE' } });
    expect(existsSync(xdgThemes())).toBe(true);
    expect(output).toContain('zsh-only');
    expect(zshrc()).toBe('# existing\n');
  });

  it('adds the source line only once', () => {
    installBinary();
    const rootDir = makeRoot();
    run('linux', { rootDir });
    const once = zshrc();
    expect(run('linux', { rootDir })).toContain('already in');
    expect(zshrc()).toBe(once);
  });

  it('keeps a legacy double-quoted entry', () => {
    installBinary();
    const rootDir = makeRoot();
    const legacy = `source "${join(rootDir, 'shell/ghostty.sh')}"\n`;
    writeFileSync(join(home, '.zshrc'), legacy);
    run('linux', { rootDir });
    expect(zshrc()).toBe(legacy);
  });

  it.skipIf(process.platform === 'win32')('quotes shell-active characters so the shell reads them literally', () => {
    installBinary();
    const rootDir = makeRoot(`it's $HOME \`id\` "q" \\n`);
    run('linux', { rootDir });
    expect(execFileSync('bash', ['-c', `. ${JSON.stringify(join(home, '.zshrc'))}`], { encoding: 'utf8' })).toBe('sourced\n');
  });
});
