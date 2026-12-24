/**
 * Retired with the agent run rating requests. This migration once enrolled
 * finished runs that were waiting for a rating into `cos_pending_agent_feedback`.
 * A fresh install no longer creates that table, and an upgraded install keeps it
 * only until the user deletes it (lib/retiredFeatures.js), so there is nothing
 * left to enroll. The id stays recorded in `schema_migrations`, so it must keep
 * existing.
 */
export async function up() {}
