// Pure Tribe care-cadence rules (`cadenceStatus`, `daysSinceDate`), mirrored to the client.
//
// Authoritative, pure Tribe care-cadence rules, the single source of truth for "who needs care" (mirrored to `client/src/lib/tribeCadence.js`, so both sides run this code): `cadenceStatus(entity)` → `{ state: external/missing/overdue/soon/steady, daysRemaining, daysOverdue }`, `daysSinceDate(dateStr)`, `DEFAULT_CADENCE_DAYS` (45), `SOON_WINDOW_DAYS` (7).
// Consumed by `personCadenceStatus` / `getCareSummary` in `services/tribe.js` (proactive alert + Care widget) and the client Tribe page/map. Keep it pure: no Node built-in, nothing outside `server/lib`.

// The four inner rings owe a care cadence; `external` (former contacts, a
// nemesis) is outside the tribe and is never nagged.
export const DEFAULT_CADENCE_DAYS = 45;
// A member with <= this many days left before their next check-in is "soon".
export const SOON_WINDOW_DAYS = 7;
// The span of timezone offsets (UTC-12 to UTC+14): which calendar days an
// instant can be logged as.
export const EARLIEST_ZONE_OFFSET_HOURS = -12;
export const LATEST_ZONE_OFFSET_HOURS = 14;

// Default check-in cadence (days) per ring, used by server/services/tribe.js for new people and mirrored in `client/src/lib/tribe.js` (RINGS `cadenceDays`); the SQL column default is a flat 45 (`cadence_days` in db.js / init-db.sql) because the ring-aware default resolves here before insert.
export const DEFAULT_RING_CADENCE = {
  support: 7,
  core: 21,
  tribe: 45,
  village: 90,
  // `external` is for people outside the active tribe (former contacts, a nemesis):
  // no care cadence is owed, so this default is a neutral yearly nudge and the UI
  // excludes external people from the care queue entirely.
  external: 365,
};

// Whole days from an ISO date (YYYY-MM-DD…) to today, or null when unparseable.
export function daysSinceDate(dateStr) {
  if (!dateStr) return null;
  const start = new Date(`${String(dateStr).slice(0, 10)}T00:00:00`);
  if (Number.isNaN(start.getTime())) return null;
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  // Both operands are LOCAL midnights, so the gap is whole days give or take an hour across a DST change (23h/25h days); `floor` lost a day on spring-forward, rounding recovers the calendar-day count in every zone.
  return Math.round((today - start) / 86400000);
}

// Cadence health for a tribe member: external / missing / overdue / soon / steady. `daysRemaining` is cadenceDays - elapsed (negative once overdue), null with no recorded last contact (distinct from 0 remaining); `daysOverdue` is 0 unless overdue and null for `missing` so callers sort those to the top without a magic number; external members carry no cadence.
export function cadenceStatus(entity) {
  if (entity.ring === 'external') return { state: 'external', daysRemaining: null, daysOverdue: 0 };
  const elapsed = daysSinceDate(entity.lastContact);
  if (elapsed == null) return { state: 'missing', daysRemaining: null, daysOverdue: null };
  const daysRemaining = Number(entity.cadenceDays || DEFAULT_CADENCE_DAYS) - elapsed;
  if (daysRemaining < 0) return { state: 'overdue', daysRemaining, daysOverdue: Math.abs(daysRemaining) };
  if (daysRemaining <= SOON_WINDOW_DAYS) return { state: 'soon', daysRemaining, daysOverdue: 0 };
  return { state: 'steady', daysRemaining, daysOverdue: 0 };
}
