/**
 * Last-contact date bookkeeping for Tribe touchpoints.
 *
 * `tribe_people.last_contact_on` is the newer of two things: a date the user set by
 * hand (`last_contact_manual_on`) and the latest touchpoint day. Keeping the
 * hand-set date apart is what lets a touchpoint delete or re-date recompute it.
 * Every helper runs inside the caller's transaction, after it locked the person row.
 */

// A touchpoint's calendar day: the browser's local day when it was logged by hand,
// else the instant in the user's timezone ($2).
export const touchpointDaySql = `COALESCE((t.metadata->>'contactDay')::date, (t.happened_at AT TIME ZONE $2)::date)`;

/**
 * Keep a date no touchpoint accounts for (hand-set, or written before
 * `last_contact_manual_on` existed) before touchpoints move or recompute it.
 */
export async function captureHandSetDates(client, personIds, timezone) {
  await client.query(
    `UPDATE tribe_people AS p
     SET last_contact_manual_on = p.last_contact_on
     WHERE p.id = ANY($1::uuid[])
       AND p.last_contact_on IS NOT NULL
       AND (p.last_contact_manual_on IS NULL OR p.last_contact_manual_on < p.last_contact_on)
       AND NOT EXISTS (
         SELECT 1 FROM tribe_touchpoints t
         WHERE t.person_id = p.id AND ${touchpointDaySql} >= p.last_contact_on
       )`,
    [personIds, timezone],
  );
}

/** Rebuild the date from the hand-set one and the remaining touchpoints. */
export async function recomputeLastContact(client, personId, timezone) {
  await client.query(
    `UPDATE tribe_people AS p
     SET last_contact_on = GREATEST(
           p.last_contact_manual_on,
           (SELECT MAX(${touchpointDaySql}) FROM tribe_touchpoints t WHERE t.person_id = p.id)
         ),
         updated_at = NOW()
     WHERE p.id = $1`,
    [personId, timezone],
  );
}
