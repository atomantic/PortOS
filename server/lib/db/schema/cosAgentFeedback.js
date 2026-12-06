// Track machine-local references to completed manual CoS runs awaiting a user rating.
//
// The agent archive remains authoritative for the run and rating. Persisting its ID and date
// bucket keeps the prompt available across restart and archive retention.

export const cosAgentFeedbackDdl = [
  `CREATE TABLE IF NOT EXISTS cos_pending_agent_feedback (
    agent_id TEXT PRIMARY KEY,
    archive_date TEXT
  )`,
];
