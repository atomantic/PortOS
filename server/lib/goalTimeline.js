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
 * @returns {{ createdAt: string|null, points: {date: string, value: number}[], lastProgressAt: string|null }}
 *   `points` holds one value per calendar day, oldest first. Undated or
 *   non-numeric entries are dropped; `null` means no usable date.
 */
export function goalTimeline(goal) {
  const createdAt = [goal?.createdAt, goal?.createdDate].find(isDate) ?? null;
  const byDay = new Map();
  let lastProgressAt = null;
  const add = (entry, value) => {
    const date = [entry?.date, entry?.timestamp].find(isDate);
    if (!date || !Number.isFinite(value)) return;
    byDay.set(date.slice(0, 10), { date, value });
    const at = isDate(entry.timestamp) ? entry.timestamp : date;
    if (!lastProgressAt || Date.parse(at) > Date.parse(lastProgressAt)) lastProgressAt = at;
  };
  // Check-ins go last: the companion app's value wins a same-day tie, as it
  // does for the goal's current `progress`.
  for (const entry of goal?.progressHistory ?? []) add(entry, entry?.value);
  for (const entry of goal?.checkIns ?? []) add(entry, entry?.progressPct);
  const points = [...byDay.values()].sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
  return { createdAt, points, lastProgressAt };
}
