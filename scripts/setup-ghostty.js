#!/usr/bin/env node
// Copy the PortOS Ghostty themes into the user's config and add shell integration to ~/.zshrc.
import { existsSync, mkdirSync, cpSync, readFileSync, appendFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { commandExists } from './ensure-ffmpeg.js';
import { isDirectlyInvoked } from './lib/directInvocation.js';

const defaultRootDir = join(import.meta.dirname, '..');

/** Single-quotes a value for POSIX shells, where nothing inside expands. */
const shellQuote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

/** Copies the themes and, outside Windows, sources shell/ghostty.sh from ~/.zshrc. */
export function setupGhostty({
  platform = process.platform,
  env = process.env,
  home = homedir(),
  rootDir = defaultRootDir,
  exists = existsSync,
  log = console.log,
} = {}) {
  const isMac = platform === 'darwin';
  const hasApp = isMac && [
    '/Applications/Ghostty.app',
    join(home, 'Applications/Ghostty.app'),
    join(home, 'Documents/Ghostty.app'),
  ].some(p => exists(p));

  if (!hasApp && !commandExists('ghostty', { platform, env })) {
    log('👻 Ghostty not detected — skipping shell integration setup');
    return;
  }

  log('👻 Setting up Ghostty shell integration...');

  // 1. Copy themes → platform-specific themes directory
  const themeSrc = join(rootDir, 'shell/themes');
  const themeDest = isMac
    ? join(home, 'Library/Application Support/com.mitchellh.ghostty/themes')
    : join(home, '.config/ghostty/themes');
  mkdirSync(themeDest, { recursive: true });

  const themeFiles = readdirSync(themeSrc).filter(f => f.endsWith('.conf'));
  for (const file of themeFiles) {
    cpSync(join(themeSrc, file), join(themeDest, file));
  }
  log(`✅ Copied ${themeFiles.length} themes → ${themeDest}`);

  if (platform === 'win32') {
    log('⚠️  Skipping shell integration — it is zsh-only and not supported on Windows');
    return;
  }

  // 2. Add source line to zshrc (ghostty.sh uses zsh-specific hooks)
  const zshrcPath = join(home, '.zshrc');
  const scriptPath = join(rootDir, 'shell/ghostty.sh');
  const sourceLine = `source ${shellQuote(scriptPath)}`;
  // Earlier releases wrote the path double-quoted; that entry still counts.
  const legacyLine = `source "${scriptPath}"`;

  if (!existsSync(zshrcPath)) {
    log('⚠️  ~/.zshrc not found — Ghostty shell integration requires zsh');
    log('   To set up manually, add this to your zsh config:');
    log(`   ${sourceLine}`);
  } else {
    const rcContent = readFileSync(zshrcPath, 'utf8');
    if (rcContent.includes(sourceLine) || rcContent.includes(legacyLine)) {
      log(`✅ Shell integration already in ${zshrcPath}`);
    } else {
      appendFileSync(zshrcPath, `\n# PortOS Ghostty shell integration\n${sourceLine}\n`);
      log(`✅ Added source line to ${zshrcPath}`);
    }
  }

  log('');
  log('👻 Ghostty setup complete!');
  log('   Restart your shell or run: source ~/.zshrc');
  log('   Try: proj . blue');
}

if (isDirectlyInvoked(import.meta.url)) setupGhostty();
