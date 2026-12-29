/** Preview a Mind video threshold against the exact Grok media CLI's live weekly subscription reading. */

import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { CREDENTIALS } from '../../lib/credentialRegistry.js';
import { bufferedSpawn, prepareCliSpawn } from '../../lib/bufferedSpawn.js';
import { withoutServerSecretsEnv } from '../../lib/serverSecretEnv.js';
import { withSpawnCwdEnv } from '../../lib/spawnCwd.js';
import { rmGuarded } from '../../lib/fileUtils.js';
import { normalizeResetAt } from '../../lib/quota/quotaReset.js';
import { normalizePersistentMindWakeSignals } from '../../lib/persistent/persistentMindWakeSignals.js';

const HOUR = 3600_000;
const GROK_API_ENV = CREDENTIALS.find(({ id }) => id === 'xai').envVars;
const unknown = (reason) => ({ decision: 'unknown', reason });

export function evaluateGrokVideoRule(reading, rule, now = Date.now()) {
  if (reading?.status !== 'ok' || reading.period !== 'weekly' || reading.partialFailure) {
    return unknown('Grok did not report a complete weekly subscription reading.');
  }
  const { usedPercent } = reading;
  const { epochMs, source } = normalizeResetAt(reading, { now });
  if (!Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100
    || source !== 'iso' || epochMs <= now || epochMs > now + 169 * HOUR) {
    return unknown('Grok did not report an active weekly allowance and reset.');
  }
  const remaining = 100 - usedPercent;
  // Compare the original used percentage with its complementary threshold;
  // rounding the displayed remaining percentage must not change the verdict.
  const nearReset = rule.withinHours > 0 && epochMs - now <= rule.withinHours * HOUR;
  const canUse = usedPercent < 100 - rule.normalAbove
    || (nearReset && usedPercent <= 100 - rule.nearResetAtLeast);
  return {
    decision: canUse ? 'matches' : 'hold',
    remaining,
    resetsAt: new Date(epochMs).toISOString(),
    checkedAt: new Date(now).toISOString(),
  };
}

export async function previewGrokVideoRule() {
  const [{ getSettings }, { getConfig }] = await Promise.all([
    import('../settings.js'), import('../cos/cosState.js'),
  ]);
  const [settings, config] = await Promise.all([getSettings(), getConfig()]);
  const grok = settings.imageGen?.grok;
  if (!grok?.enabled) return unknown('Enable Grok in Media Gen settings first.');
  if (GROK_API_ENV.some(key => process.env[key])) {
    return unknown('The video process has an API key in its environment; subscription quota cannot be assumed.');
  }
  const bin = grok.grokPath || 'grok';
  const resolvedBin = !isAbsolute(bin) && (bin.includes('/') || bin.includes(sep)) ? resolve(bin) : bin;
  const launch = prepareCliSpawn(resolvedBin, ['usage', '--json']);
  const { grokVideoRule } = normalizePersistentMindWakeSignals(config.persistentMindWakeSignals);
  let cwd;
  try {
    cwd = await mkdtemp(join(tmpdir(), 'portos-mind-grok-usage-'));
    const result = await bufferedSpawn(launch.command, launch.args, {
      cwd, env: withSpawnCwdEnv(withoutServerSecretsEnv(), cwd), timeoutMs: 15_000, shell: false,
    });
    if (!result.success) return unknown('The Grok media CLI could not read its subscription allowance.');
    return evaluateGrokVideoRule(JSON.parse(result.stdout), grokVideoRule);
  } catch {
    return unknown('The Grok media CLI returned no usable subscription reading.');
  } finally {
    if (cwd) await rmGuarded(cwd, { recursive: true, force: true }).catch(() => {});
  }
}
