/**
 * Retired with the Beeper integration. This migration once promoted legacy
 * cached Beeper participant links into `tribe_identities` claims. A fresh
 * install no longer creates either table, and an upgraded install keeps them
 * only until the user deletes them (lib/retiredFeatures.js), so there is
 * nothing left to promote. The id stays recorded in `schema_migrations`, so it
 * must keep existing.
 */
export async function up() {}
