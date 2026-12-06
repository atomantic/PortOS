// Define the machine-local user and internal CoS task queues, with one row per task.
//
// The task column holds the stored form defined in cosTaskRows.js. Status, priority, position,
// and completed_at serve queue ordering, history paging, and the recent-completed window. Every
// write bumps cos_task_lists.version so cached reads can detect changes before loading rows.

export const cosTasksDdl = [
  `CREATE TABLE IF NOT EXISTS cos_tasks (
    source TEXT NOT NULL CHECK (source IN ('user', 'internal')),
    task_id TEXT COLLATE "C" NOT NULL,
    status TEXT NOT NULL,
    priority_value INTEGER NOT NULL DEFAULT 2,
    position DOUBLE PRECISION NOT NULL,
    completed_at TIMESTAMPTZ,
    description TEXT NOT NULL DEFAULT '',
    task JSONB NOT NULL,
    PRIMARY KEY (source, task_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_cos_tasks_open ON cos_tasks (source, status) WHERE status <> 'completed'`,
  `CREATE INDEX IF NOT EXISTS idx_cos_tasks_completed ON cos_tasks (source, completed_at DESC NULLS LAST, task_id DESC) WHERE status = 'completed'`,
  `CREATE INDEX IF NOT EXISTS idx_cos_tasks_completed_id ON cos_tasks (source, task_id DESC) WHERE status = 'completed'`,
  `CREATE TABLE IF NOT EXISTS cos_task_lists (
    source TEXT PRIMARY KEY CHECK (source IN ('user', 'internal')),
    version BIGINT NOT NULL DEFAULT 0
  )`,
];
