/**
 * Read-time view of a goal's creation date and dated progress, for both PortOS and companion-app goals.
 *
 * PortOS records `createdAt` and `progressHistory`; companion-app goals carry
 * `createdDate` and `checkIns[].progressPct` instead. Browser-safe. Derive only:
 * never write these points back, since goal sync turns a stored
 * `progressHistory` change into a new check-in.
 */

const isDate = (value) => typeof value === 'string' && !Number.isNaN(Date.parse(value));

/**
 * @returns {{ createdAt: string|null, points: {date: string, value: number}[], lastUpdateAt: string|null }}
 *   `points` holds one value per calendar day, oldest first. Undated or
 *   non-numeric entries are dropped; `null` means no usable date. `lastUpdateAt`
 *   also counts a companion-app check-in that holds a note and no number, and
 *   each entry of the progress log.
 */
export function goalTimeline(goal) {
  const createdAt = [goal?.createdAt, goal?.createdDate].find(isDate) ?? null;
  const byDay = new Map();
  let lastUpdateAt = null;
  const add = (entry, value, noteOnly = false) => {
    const date = [entry?.date, entry?.timestamp].find(isDate);
    if (!date || (!Number.isFinite(value) && !noteOnly)) return;
    if (Number.isFinite(value)) byDay.set(date.slice(0, 10), { date, value });
    const at = isDate(entry.timestamp) ? entry.timestamp : date;
    if (!lastUpdateAt || Date.parse(at) > Date.parse(lastUpdateAt)) lastUpdateAt = at;
  };
  // Check-ins go last: the companion app's value wins a same-day tie, as it
  // does for the goal's current `progress`.
  for (const entry of goal?.progressHistory ?? []) add(entry, entry?.value);
  // PortOS's own `ci-` check-ins are its assessment of the goal, not an update of it.
  for (const entry of goal?.checkIns ?? []) add(entry, entry?.progressPct, !!entry?.note && !entry.id?.startsWith('ci-'));
  for (const entry of goal?.progressLog ?? []) add(entry, null, true);
  const points = [...byDay.values()].sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
  return { createdAt, points, lastUpdateAt };
}

const DAY_MS = 86400000;
export const STALL_DAYS = 14;
// The companion app stores a muted signal by the title it shows.
const OVERDUE_SIGNAL = 'Check-in overdue';

/**
 * When a goal counts as stalled: after two weeks without an update, or after the
 * goal's own check-in interval when that is longer, and never before the end of
 * its deferral.
 *
 * @returns {{ lastUpdate: string|null, stalledAt: number|null }} `stalledAt` is
 *   an epoch time that can lie ahead; `null` means the goal never stalls,
 *   because it has no usable date or its overdue signal is muted.
 */
export function goalStall(goal) {
  const { lastUpdateAt, createdAt } = goalTimeline(goal);
  const lastUpdate = lastUpdateAt ?? createdAt;
  if (!lastUpdate || goal.mutedSignals?.includes(OVERDUE_SIGNAL)) return { lastUpdate, stalledAt: null };
  const idleAt = Date.parse(lastUpdate) + Math.max(STALL_DAYS, goal.checkInIntervalDays ?? 0) * DAY_MS;
  const deferredTo = Date.parse(`${goal.deferredUntil?.slice(0, 10)}T00:00:00`);
  return { lastUpdate, stalledAt: Number.isNaN(deferredTo) ? idleAt : Math.max(idleAt, deferredTo) };
}
