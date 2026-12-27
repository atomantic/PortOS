// Define MeatSpace POST runs and attempts as normalized, machine-local practice evidence
// (#4441).
//
// Personal performance history stays outside federation and the generic record-audit stream.

export const postDdl = [
  `CREATE TABLE IF NOT EXISTS post_runs (
    id TEXT PRIMARY KEY,
    mode TEXT NOT NULL CHECK (mode IN ('benchmark', 'test', 'training')),
    local_day DATE NOT NULL,
    started_at TIMESTAMPTZ NOT NULL,
    completed_at TIMESTAMPTZ,
    status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('planned', 'in_progress', 'completed', 'lapsed')),
    planned JSONB NOT NULL DEFAULT '{}'::jsonb,
    data JSONB NOT NULL DEFAULT '{}'::jsonb,
    legacy BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  // Upgrade installs created before `lapsed` joined post_runs.status without
  // re-validating the CHECK constraint on every boot.
  `DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'post_runs'::regclass
        AND conname = 'post_runs_status_check' AND pg_get_constraintdef(oid) LIKE '%''lapsed''%') THEN
      ALTER TABLE post_runs DROP CONSTRAINT IF EXISTS post_runs_status_check;
      ALTER TABLE post_runs ADD CONSTRAINT post_runs_status_check
        CHECK (status IN ('planned', 'in_progress', 'completed', 'lapsed'));
    END IF;
  END $$`,
  `CREATE INDEX IF NOT EXISTS idx_post_runs_mode_day ON post_runs (mode, local_day DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_post_runs_started ON post_runs (started_at DESC)`,
  `CREATE TABLE IF NOT EXISTS post_attempts (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES post_runs(id) ON DELETE CASCADE,
    position INTEGER NOT NULL CHECK (position >= 0),
    module TEXT NOT NULL,
    drill_type TEXT NOT NULL,
    difficulty JSONB,
    config_version TEXT,
    correct BOOLEAN,
    score DOUBLE PRECISION CHECK (score IS NULL OR (score >= 0 AND score <= 100)),
    latency_ms BIGINT NOT NULL DEFAULT 0 CHECK (latency_ms >= 0),
    completion DOUBLE PRECISION CHECK (completion IS NULL OR (completion >= 0 AND completion <= 1)),
    hint_used BOOLEAN NOT NULL DEFAULT FALSE,
    confidence DOUBLE PRECISION CHECK (confidence IS NULL OR (confidence >= 0 AND confidence <= 1)),
    input_mode TEXT NOT NULL DEFAULT 'unknown',
    scorer_provenance TEXT NOT NULL DEFAULT 'unknown',
    data JSONB NOT NULL DEFAULT '{}'::jsonb,
    legacy BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (run_id, position)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_post_attempts_run ON post_attempts (run_id, position)`,
  `CREATE INDEX IF NOT EXISTS idx_post_attempts_skill ON post_attempts (module, drill_type)`,
];
