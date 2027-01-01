// Define the machine-local record of structured permission requests raised by live CoS runs.
//
// One row per provider request. The record column holds the redacted request, PortOS's own checkpoint
// of the checkout and the decision. Status changes lock the row, so a decision is applied at most once.

export const cosPermissionRequestsDdl = [
  `CREATE TABLE IF NOT EXISTS cos_permission_requests (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    invocation_id TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    record JSONB NOT NULL,
    UNIQUE (agent_id, invocation_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_cos_permission_requests_created ON cos_permission_requests (created_at DESC)`,
];
