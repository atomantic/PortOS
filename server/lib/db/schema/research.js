// Web research questions, the versions of their reports (#28167) and their refresh schedules (#28169).
//
// Machine-local: no record events and no peer write path. `question_key` is the
// normalized question; the partial unique index admits one running report per
// question. `sources` is NULL until an answer was read in full, so "no answer"
// and "an answer without sources" never look the same. `raw_text` is kept only
// when the answer could not be read.
//
// Researching a report again adds a version. Every later version holds the first
// one's id in `series_id`, which is NULL on the first, and the id stays the name of the
// series after that row is deleted. `claimed_at` is taken before a scheduled
// run starts, so one slot can never start two.
export const researchDdl = [
  `CREATE TABLE IF NOT EXISTS research_reports (
    id UUID PRIMARY KEY,
    question TEXT NOT NULL,
    question_key TEXT NOT NULL,
    depth TEXT NOT NULL CHECK (depth IN ('quick', 'thorough')),
    provider_id TEXT NOT NULL,
    model TEXT,
    effort TEXT,
    status TEXT NOT NULL CHECK (status IN ('running', 'complete', 'partial', 'failed', 'cancelled', 'interrupted')),
    sent_prompt TEXT NOT NULL,
    prompt_additions JSONB NOT NULL,
    body TEXT,
    sources JSONB,
    raw_text TEXT,
    problem TEXT,
    run_id TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    finished_at TIMESTAMPTZ,
    CHECK (status <> 'complete' OR (body IS NOT NULL AND sources IS NOT NULL)),
    CHECK (status <> 'partial' OR raw_text IS NOT NULL)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_research_reports_running ON research_reports (question_key) WHERE status = 'running'`,
  `CREATE INDEX IF NOT EXISTS idx_research_reports_recent ON research_reports (created_at DESC, id DESC)`,
  `ALTER TABLE research_reports ADD COLUMN IF NOT EXISTS series_id UUID`,
  `ALTER TABLE research_reports ADD COLUMN IF NOT EXISTS pinned BOOLEAN NOT NULL DEFAULT FALSE`,
  `ALTER TABLE research_reports ADD COLUMN IF NOT EXISTS scheduled BOOLEAN NOT NULL DEFAULT FALSE`,
  `CREATE INDEX IF NOT EXISTS idx_research_reports_series ON research_reports ((COALESCE(series_id, id)), created_at DESC, id DESC)`,
  `CREATE TABLE IF NOT EXISTS research_schedules (
    series_id UUID PRIMARY KEY,
    cadence TEXT NOT NULL CHECK (cadence IN ('weekly', 'monthly')),
    anchor_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    claimed_at TIMESTAMPTZ,
    skipped_at TIMESTAMPTZ,
    skip_reason TEXT
  )`,
];
