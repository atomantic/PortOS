/**
 * Erase the audit snapshots of voice profiles deleted before #25311, which hold
 * the performer's transcript and consent record. Profiles that still exist keep
 * their history.
 */
export async function up(client) {
  const { rowCount } = await client.query(
    `DELETE FROM record_audit a
     WHERE a.table_name = 'voice_profiles'
       AND NOT EXISTS (SELECT 1 FROM voice_profiles p WHERE p.id = a.record_id)`,
  );
  console.log(`🧹 voice profile audit: erased ${rowCount} snapshot${rowCount === 1 ? '' : 's'} of deleted profiles`);
}
