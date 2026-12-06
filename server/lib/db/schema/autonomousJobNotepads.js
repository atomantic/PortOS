// Define the machine-local key/value notepad for CoS autonomous jobs (#17392).
//
// Jobs live in data/cos/autonomous-jobs.json, so their string IDs have no foreign key.
// deleteJob clears the associated rows. Notepads stay local to each install.

export const autonomousJobNotepadsDdl = [
  `CREATE TABLE IF NOT EXISTS autonomous_job_notepads (
    job_id TEXT NOT NULL,
    key TEXT COLLATE "C" NOT NULL,
    value TEXT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (job_id, key)
  )`,
];
