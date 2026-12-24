// Set up the macOS FaceTime call helpers and, if the user agrees, BlackHole audio devices.
import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { commandExists } from '../server/lib/commandExists.js';
import { isDirectlyInvoked } from './lib/directInvocation.js';

// BlackHole is GPLv3 and is deliberately NOT bundled: PortOS asks, the user
// installs it themselves through their own Homebrew. Declining is a supported
// outcome — the control plane (dial / hang up) works without it; only the
// two-way audio bridge needs the virtual devices.
const BREW_ARGS = ['install', 'blackhole-2ch', 'blackhole-16ch'];
const PROBE_TIMEOUT_MS = 30_000;

// Compile beside the target and rename into place, so an interrupted or failed
// build never leaves a truncated helper where a working one was.
export function compileHelper(sources, output, { exec = execFileSync } = {}) {
  mkdirSync(dirname(output), { recursive: true });
  const staged = `${output}.${randomUUID()}.tmp`;
  try {
    exec('swiftc', ['-O', ...sources, '-o', staged], { stdio: 'inherit' });
    renameSync(staged, output);
  } finally {
    rmSync(staged, { force: true });
  }
}

export function blackHoleInstalled({ exec = execFileSync } = {}) {
  try {
    const probe = exec('system_profiler', ['SPAudioDataType', '-json'], { encoding: 'utf8', timeout: PROBE_TIMEOUT_MS });
    return /blackhole 2ch/i.test(probe) && /blackhole 16ch/i.test(probe);
  } catch (err) {
    console.log(`ℹ️ Could not list audio devices (${err.code ?? 'probe failed'}); assuming BlackHole is missing.`);
    return false;
  }
}

async function askToInstall(question) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(question)).trim().toLowerCase();
  rl.close();
  return answer === 'y' || answer === 'yes';
}

export async function offerBlackHole({
  exec = execFileSync, hasCommand = commandExists, ask = askToInstall, isTTY = process.stdin.isTTY,
} = {}) {
  const manual = `brew ${BREW_ARGS.join(' ')}`;
  if (blackHoleInstalled({ exec })) {
    console.log('✅ BlackHole 2ch and 16ch are already installed.');
  } else if (!await hasCommand('brew')) {
    console.log(`ℹ️ Two-way call audio needs BlackHole and Homebrew was not found. Install Homebrew, then run: ${manual}`);
  } else if (!isTTY) {
    console.log(`ℹ️ Two-way call audio needs BlackHole. Install it yourself with: ${manual}`);
  } else if (await ask(`Install BlackHole virtual audio devices (GPLv3, via Homebrew)?\n  ${manual}\nRun it now? [y/N] `)) {
    exec('brew', BREW_ARGS, { stdio: 'inherit' });
    console.log('✅ BlackHole installed. In FaceTime, set output to BlackHole 16ch and microphone to BlackHole 2ch.');
  } else {
    console.log(`ℹ️ Skipped. Two-way call audio stays unavailable until you run: ${manual}`);
  }
}

async function main() {
  if (process.platform !== 'darwin') {
    console.error('FaceTime Audio setup requires macOS.');
    process.exit(1);
  }
  const nativeDir = join(import.meta.dirname, '..', 'server', 'native', 'facetime-ax');
  const sources = ['identityMatcher.swift', 'main.swift'].map((name) => join(nativeDir, name));
  if (!sources.every((path) => existsSync(path))) throw new Error('FaceTime helper source is missing');
  const helperName = 'facetime-ax-v2';
  compileHelper(sources, join(homedir(), '.portos', 'voice', helperName));
  console.log(`✅ FaceTime Audio helper installed. Grant ${helperName} Accessibility access before use.`);
  await offerBlackHole();
}

if (isDirectlyInvoked(import.meta.url)) await main();
