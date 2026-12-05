/** Verify a macOS app bundle against an Apple-issued signing certificate and a pinned team. */
import { softwareInstallerEnv } from './processEnv.js';
import { runStreamingCommand } from './streamingSpawn.js';

const CODESIGN = '/usr/bin/codesign';

/** Verify an Apple-signed bundle from the pinned developer. Returns null or an error message. */
export async function verifyMacAppSignature(bundlePath, expectedTeamId, { run = runStreamingCommand } = {}) {
  if (!/^[A-Z0-9]{10}$/.test(expectedTeamId)) return 'invalid expected code-signing TeamIdentifier';

  // The signed certificate must chain to Apple and belong to this team. The
  // display report alone does not establish certificate trust.
  const requirement = `=anchor apple generic and certificate leaf[subject.OU] = "${expectedTeamId}"`;
  const env = softwareInstallerEnv();
  const verify = await run(CODESIGN, ['--verify', '--deep', '--strict', '-R', requirement, bundlePath], null, { timeoutMs: 120_000, env, inheritEnv: false });
  if (!verify.success) return `codesign verification failed: ${verify.error}`;

  // codesign writes the display report to stderr; the runner reads both streams.
  const teams = [];
  const display = await run(CODESIGN, ['-dv', '--verbose=2', bundlePath], (line) => {
    const match = /^TeamIdentifier=(\S+)$/.exec(line.trim());
    if (match) teams.push(match[1]);
  }, { timeoutMs: 30_000, env, inheritEnv: false });
  if (!display.success) return `codesign identity lookup failed: ${display.error}`;
  if (teams.length !== 1 || teams[0] !== expectedTeamId) {
    return `unexpected code-signing TeamIdentifier (${teams.length === 1 ? teams[0] : 'missing or ambiguous'})`;
  }
  return null;
}
