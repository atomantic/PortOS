/** Fixed native Grok distribution managed by this PortOS install. */
import { accessSync, constants, lstatSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { PATHS } from './paths.js';

export const GROK_UNIFIED_FEED = 'https://x.ai/cli/unified';
export const GROK_UNIFIED_BIN = join(PATHS.tools, 'grok-unified', 'bin', 'grok');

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
  try {
    if (!lstatSync(GROK_UNIFIED_BIN).isFile()) return null;
    accessSync(GROK_UNIFIED_BIN, constants.X_OK);
    return GROK_UNIFIED_BIN;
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
