// Read and format the live clock in the configured timezone for Voice replies and tools.

import { getLocalParts } from '../../lib/timezone.js';
import { getUserTimezone } from '../userTimezone.js';

export const readVoiceClock = async () => {
  // Server runs TZ=UTC, so formatting must be scoped to the user's TZ.
  const tz = await getUserTimezone();
  const now = new Date();
  const fmt = (opts) => new Intl.DateTimeFormat('en-US', { timeZone: tz, ...opts }).format(now);
  const parts = getLocalParts(now, tz);
  const dayOfWeek = fmt({ weekday: 'long' });
  const time = fmt({ hour: 'numeric', minute: '2-digit' });
  const spokenDate = fmt({ month: 'long', day: 'numeric', year: 'numeric' });
  return {
    spokenDate,
    ok: true,
    iso: now.toISOString(),
    timezone: tz,
    date: `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`,
    dayOfWeek,
    time,
    summary: `${dayOfWeek}, ${spokenDate} at ${time}.`,
  };
};

export const voiceClockReply = async (kind) => {
  const clock = await readVoiceClock();
  if (kind === 'day') return `It's ${clock.dayOfWeek}.`;
  if (kind === 'time') return `It's ${clock.time}.`;
  return `Today is ${clock.dayOfWeek}, ${clock.spokenDate}.`;
};
