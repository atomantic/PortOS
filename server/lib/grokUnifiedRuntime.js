/** Fixed native Grok distribution managed by this PortOS install. */
import { accessSync, constants, lstatSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { PATHS } from './paths.js';

export const GROK_UNIFIED_FEED = 'https://x.ai/cli/unified';

// Resolve only at use time: process/spawn helpers also import this module in
// contexts that don't set up managed tools.
export function grokUnifiedBin() {
  const tools = PATHS.tools;
  return tools ? join(tools, 'grok-unified', 'bin', 'grok') : null;
}

export function grokUnifiedTarget(platform = process.platform, arch = process.arch) {
  const os = { darwin: 'macos', linux: 'linux' }[platform];
  const cpu = { arm64: 'aarch64', x64: 'x86_64' }[arch];
  return os && cpu ? `${os}-${cpu}` : null;
}

export function isGrokUnifiedBanner(banner) {
  return /^grok \d+\.\d+\.\d+\b[^\r\n]*\[unified\]\s*$/m.test(banner ?? '');
}

export function managedGrokCommand() {
  if (!grokUnifiedTarget()) return null;
  const binary = grokUnifiedBin();
  if (!binary) return null;
  try {
    if (!lstatSync(binary).isFile()) return null;
    accessSync(binary, constants.X_OK);
    return binary;
  }
  catch { return null; }
}

export function withGrokUnifiedPath(env) {
  const binary = managedGrokCommand();
  if (!binary) return env;
  const directory = dirname(binary);
  if (env.PATH?.split(delimiter)[0] === directory) return env;
  return { ...env, PATH: [directory, env.PATH].filter(Boolean).join(delimiter) };
}
