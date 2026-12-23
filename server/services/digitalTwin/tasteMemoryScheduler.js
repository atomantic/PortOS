/** Runs the aesthetic memory's learning call on the schedule in `settings.tasteMemory`, off until the user turns it on. */
import { createSettingsGatedScheduler } from '../createSettingsGatedScheduler.js';
import { getUserTimezone } from '../userTimezone.js';
import { resolveTasteMemorySettings } from '../../lib/digitalTwin/tasteMemorySettings.js';

const scheduler = createSettingsGatedScheduler({
  id: 'taste-memory',
  label: 'Taste memory scheduler',
  source: 'tasteMemoryScheduler',
  toRegistration: async (settings) => {
    const { enabled, recurrence } = resolveTasteMemorySettings(settings);
    return enabled ? { recurrence, timezone: await getUserTimezone().catch(() => 'UTC') } : null;
  },
  run: async () => {
    const [{ getSettings }, { maintenance }] = await Promise.all([import('../settings.js'), import('../../lib/maintenanceAdmission.js')]);
    if (!resolveTasteMemorySettings(await getSettings()).enabled) return { skipped: true, reason: 'disabled since registration' };
    if (maintenance.held()) return { skipped: true, reason: 'maintenance is in progress' };
    const { learnOnSchedule } = await import('./tasteMemory.js');
    const { status, newReactions } = await learnOnSchedule();
    if (status === 'running') return { skipped: true, reason: 'already learning' };
    return status === 'too-few' ? { skipped: true, reason: `${newReactions} new reactions` } : undefined;
  },
  onDisabled: (wasScheduled) => wasScheduled && console.log('🎨 Taste memory scheduler: turned off'),
  onRegistered: ({ recurrence }) => console.log(`🎨 Taste memory scheduler: learns ${recurrence.frequency} at ${recurrence.time || recurrence.cron}`),
  onRegistrationError: (_, err) => console.error(`❌ Taste memory scheduler: the schedule has no next run${err ? `: ${err.message}` : ''}`),
});

export const startTasteMemoryScheduler = () => scheduler.reconcile();
export const stopTasteMemoryScheduler = () => scheduler.stop();
