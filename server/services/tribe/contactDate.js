/**
 * Last-contact date bookkeeping for Tribe touchpoints.
 *
 * INVARIANT: a hand-set date is the truth as of when it was set. `last_contact_on`
 * is the newer of `last_contact_manual_on` and the days of the touchpoints logged
 * (or re-dated, or first synced) after `last_contact_manual_at`. A touchpoint from
 * before the hand edit never moves the date again, even when it is later than the
 * hand-set date. With no hand edit (`last_contact_manual_at` NULL) every
 * touchpoint counts.
 *
 * Every helper runs inside the caller's transaction, after it locked the person row.
 */

import { EARLIEST_ZONE_OFFSET_HOURS, LATEST_ZONE_OFFSET_HOURS } from '../../lib/tribeCadence.js';

// A touchpoint's calendar day: the day it was logged as, else (rows from before
// the day was stored) the instant in the user's timezone ($2).
export const touchpointDaySql = `COALESCE((t.metadata->>'contactDay')::date, (t.happened_at AT TIME ZONE $2)::date)`;

// What the invariant says `p.last_contact_on` should be.
const expectedSql = `GREATEST(
  p.last_contact_manual_on,
  (SELECT MAX(${touchpointDaySql}) FROM tribe_touchpoints t
   WHERE t.person_id = p.id
     AND (p.last_contact_manual_at IS NULL OR COALESCE(t.dated_at, t.created_at) > p.last_contact_manual_at))
)`;

/**
 * Bring stored rows in line with the invariant before a write moves touchpoints.
 * Call it first in every touchpoint write.
 *
 * 1. A row from before `contactDay` was stored may have recorded a day one off
 *    from the configured zone (a hand log used the browser's day; a synced row
 *    used the zone configured then). When it is the only thing that can explain
 *    the date, give it that day. (A date the user hand-set exactly one day beside
 *    such a row, hand-logged or synced, is indistinguishable and is read the same:
 *    losing that edit with its row beats keeping a deleted contact's date.)
 * 2. Whatever the invariant still cannot explain was set by hand (or survived a
 *    source erase): adopt it, as of now.
 */
export async function captureHandSetDates(client, personIds, timezone) {
  await client.query(
    `UPDATE tribe_touchpoints AS target
     SET metadata = target.metadata || jsonb_build_object('contactDay', found.day)
     FROM (
       SELECT DISTINCT ON (p.id) t.id, p.last_contact_on::text AS day
       FROM tribe_people p JOIN tribe_touchpoints t ON t.person_id = p.id
       WHERE p.id = ANY($1::uuid[])
         AND p.last_contact_manual_at IS NULL
         AND t.metadata->>'contactDay' IS NULL
         AND p.last_contact_on BETWEEN ((t.happened_at + make_interval(hours => $3)) AT TIME ZONE 'UTC')::date
                                   AND ((t.happened_at + make_interval(hours => $4)) AT TIME ZONE 'UTC')::date
         AND NOT EXISTS (
           SELECT 1 FROM tribe_touchpoints t WHERE t.person_id = p.id AND ${touchpointDaySql} = p.last_contact_on
         )
       ORDER BY p.id, t.happened_at DESC
     ) AS found
     WHERE target.id = found.id`,
    [personIds, timezone, EARLIEST_ZONE_OFFSET_HOURS, LATEST_ZONE_OFFSET_HOURS],
  );
  await client.query(
    `UPDATE tribe_people AS p
     SET last_contact_manual_on = p.last_contact_on, last_contact_manual_at = clock_timestamp()
     WHERE p.id = ANY($1::uuid[]) AND p.last_contact_on IS DISTINCT FROM ${expectedSql}`,
    [personIds, timezone],
  );
}

/** Apply the invariant after a touchpoint was removed or re-dated. */
export async function recomputeLastContact(client, personId, timezone) {
  await client.query(
    `UPDATE tribe_people AS p
     SET last_contact_on = ${expectedSql}, updated_at = NOW()
     WHERE p.id = $1`,
    [personId, timezone],
  );
}
