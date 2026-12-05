/**
 * Verify a macOS app bundle's code signature and pinned Apple TeamIdentifier.
 *
 * Installers call this before copying or swapping a downloaded `.app`. A matching
 * SHA-256 only proves the bytes match a file from the same host; `codesign
 * --verify --deep --strict` plus the publisher's TeamIdentifier rejects a
 * tampered bundle that ships with a matching checksum. The absolute
 * `/usr/bin/codesign` is intentional so a PATH entry cannot substitute the tool.
 */
import { promisify } from 'node:util';
import { execFile } from './childProcess.js';

export const CODESIGN_BIN = '/usr/bin/codesign';

const teamIn = (text) => String(text || '').split('\n').map((line) => /^TeamIdentifier=(\S+)/.exec(line.trim())?.[1]).find(Boolean);

async function defaultRun(file, args, timeoutMs) {
  // Promisify at call time so a test can replace `execFile`'s custom hook, and so a
  // partial mock of child_process cannot freeze a broken promisified function.
  const exec = promisify(execFile);
  try {
    const { stdout, stderr } = await exec(file, args, { timeout: timeoutMs, maxBuffer: 1024 * 1024 });
    return { success: true, stdout: String(stdout || ''), stderr: String(stderr || '') };
  } catch (error) {
    return {
      success: false,
      error: String(error.stderr || error.message || 'codesign failed').trim().slice(0, 500),
      stdout: String(error.stdout || ''),
      stderr: String(error.stderr || ''),
    };
  }
}

/**
 * @param {string} bundlePath absolute path of a `.app` bundle
 * @param {string} expectedTeamId Apple Developer Team ID that must have signed it
 * @param {{ run?: (file: string, args: string[], timeoutMs: number) => Promise<{success?: boolean, error?: string, stdout?: string, stderr?: string, output?: string}> }} [options]
 * @returns {Promise<string|null>} an error string, or null when the bundle is trusted
 */
export async function verifyMacAppSignature(bundlePath, expectedTeamId, { run = defaultRun } = {}) {
  if (!bundlePath || !expectedTeamId) return 'codesign verification failed: missing bundle or TeamIdentifier';
  const verify = await run(CODESIGN_BIN, ['--verify', '--deep', '--strict', bundlePath], 120_000);
  if (!verify?.success) return `codesign verification failed: ${verify?.error || 'codesign --verify failed'}`;
  // `codesign -dv` writes the certificate report to stderr and exits 0.
  const described = await run(CODESIGN_BIN, ['-dv', '--verbose=2', bundlePath], 30_000);
  if (!described?.success) return `codesign verification failed: ${described?.error || 'codesign -dv failed'}`;
  const team = teamIn(`${described.stdout || ''}\n${described.stderr || ''}\n${described.output || ''}`);
  if (team !== expectedTeamId) return `unexpected code-signing TeamIdentifier (${team || 'none'})`;
  return null;
}
