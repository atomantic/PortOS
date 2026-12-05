/** A read-only update advisory. Never reads or writes the firewall configuration. */
import { promisify } from 'node:util';
import { access } from 'node:fs/promises';
import { execFile } from '../lib/childProcess.js';
import { managedGrokCommand } from '../lib/grokUnifiedRuntime.js';

const run = promisify(execFile);
const CODESIGN = '/usr/bin/codesign';
const TEAM = '5Y6N3AJ54S';
const HOST = /^agent-host-(\d{1,6})\.(\d{1,6})\.(\d{1,6})-macos-(aarch64|x86_64)$/;
const LITTLE_SNITCH = '/Applications/Little Snitch.app/Contents/Info.plist';
const SIGNATURE_OPTIONS = { timeout: 2000, maxBuffer: 8192, killSignal: 'SIGKILL' };

export async function verifyGrokHost(path, runCodeSign = run) {
  if (!path) return null;
  try {
    const { stderr } = await runCodeSign(CODESIGN, ['-d', '--verbose=2', path], SIGNATURE_OPTIONS);
    const id = stderr.match(/^Identifier=(.+)$/m)?.[1];
    if (!id || !HOST.test(id)) return null;
    await runCodeSign(CODESIGN, ['--verify', '--strict',
      `-R=anchor apple generic and identifier "${id}" and certificate leaf[subject.OU] = "${TEAM}"`,
      path], SIGNATURE_OPTIONS);
    return id;
  } catch {
    return null;
  }
}

export function grokRuleReview(before, after) {
  if (typeof before !== 'string' || typeof after !== 'string') return null;
  const oldHost = HOST.exec(before);
  const newHost = HOST.exec(after);
  if (!oldHost || !newHost || oldHost[4] !== newHost[4]) return null;
  const comparison = [1, 2, 3].map(i => Number(newHost[i]) - Number(oldHost[i])).find(n => n !== 0);
  if (!(comparison > 0)) return null;
  return {
    type: 'alert',
    title: 'Review Little Snitch rules after Grok update',
    description: `Grok’s verified signing identity changed from ${before} to ${after}. In Little Snitch, check rules for the previous host. If you carry one forward, change only its executable: keep the owner, profile, lifetime, action, direction, destinations, ports, helpers, and any existing denies. No firewall rules were changed. If no old host rule exists, there is nothing to copy.`,
    metadata: {
      category: 'little-snitch-review',
      referenceId: `little-snitch:grok:${before}:${after}`,
      link: '/ai/harnesses/grok',
      previousCodeId: `${TEAM}/${before}`,
      currentCodeId: `${TEAM}/${after}`,
    },
  };
}

export async function snapshotManagedGrokForLittleSnitch({
  enabled = process.env.PORTOS_LITTLE_SNITCH_REVIEW === '1',
  platform = process.platform,
  appAvailable = () => access(LITTLE_SNITCH).then(() => true, () => false),
  pathFor = managedGrokCommand,
  verify = verifyGrokHost,
} = {}) {
  if (!enabled || platform !== 'darwin' || !await appAvailable()) return null;
  return verify(pathFor());
}

export async function publishGrokLittleSnitchReview(before, after, create) {
  const item = grokRuleReview(before, after);
  if (!item) return false;
  const createItem = create ?? (await import('./review.js')).createItem;
  await createItem(item);
  return true;
}
