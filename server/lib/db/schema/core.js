// Define core database schema objects, including memory sync columns, migration tracking, and
// restore receipts.
//
// Boot applies these idempotent statements. The fresh-install SQL is generated from schema
// modules (#16092).

// Machine-local replay receipts for snapshot database restores (#9725). The
// restore writes one row for its unique operation id INSIDE the replay
// transaction, after the dump, so a lost response or crash at COMMIT is
// resolved from the database instead of guessed. pg_dump excludes its rows
// (they describe this machine's restores, not application data); historical
// receipts can never match a fresh operation id. The restore appends this exact
// statement to its replay, so an older dump that predates the table still gets it.
export const restoreReceiptsDdl = [
    `CREATE TABLE IF NOT EXISTS restore_receipts (
      operation_id UUID PRIMARY KEY,
      dump_sha256 TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
];

// Store the same lexemes the old expression index used so ranking does not
// tokenize every matching memory body again on every agent/search request.
// PostgreSQL backfills existing rows and maintains the value after text edits.
export const memorySearchDdl = [
    `ALTER TABLE memories ADD COLUMN IF NOT EXISTS search_tsv tsvector
      GENERATED ALWAYS AS (
        to_tsvector('english', coalesce(content, '') || ' ' || coalesce(summary, ''))
      ) STORED`,
    `CREATE INDEX IF NOT EXISTS idx_memories_search_tsv ON memories USING gin (search_tsv)`,
];

// Local history also captures current-row replacements arriving through federation.
const memoryReviewDdl = [
    `ALTER TABLE memories ADD COLUMN IF NOT EXISTS last_review JSONB`,
    `ALTER TABLE memories ADD COLUMN IF NOT EXISTS review_origin JSONB`,
    `CREATE INDEX IF NOT EXISTS idx_memories_mind_reflection ON memories (source_agent_id, created_at, id) WHERE status = 'active' AND source_agent_id IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_memories_source_agent_active ON memories (source_agent_id, importance DESC) WHERE status = 'active' AND source_agent_id IS NOT NULL`,
];

export const memoryHistoryDdl = [
    `ALTER TABLE memory_links ADD COLUMN IF NOT EXISTS id UUID NOT NULL DEFAULT gen_random_uuid()`,
    `ALTER TABLE memory_links ADD COLUMN IF NOT EXISTS link_type VARCHAR(32) NOT NULL DEFAULT 'related'`,
    `ALTER TABLE memory_links ADD COLUMN IF NOT EXISTS note TEXT`,
    `ALTER TABLE memory_links ADD COLUMN IF NOT EXISTS created_by VARCHAR(100)`,
    `DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY (c.conkey)
     WHERE c.conrelid = 'memory_links'::regclass AND c.contype = 'p' AND a.attname = 'link_type'
  ) THEN
    ALTER TABLE memory_links DROP CONSTRAINT memory_links_pkey;
    ALTER TABLE memory_links ADD PRIMARY KEY (source_id, target_id, link_type);
  END IF;
END$$`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_links_id ON memory_links (id)`,
    `CREATE INDEX IF NOT EXISTS idx_memory_links_target ON memory_links (target_id)`,

    `ALTER TABLE memories ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 1`,
    `ALTER TABLE memories ADD COLUMN IF NOT EXISTS archive_reason TEXT`,
    `CREATE TABLE IF NOT EXISTS memory_versions (
  memory_id UUID NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  version INT NOT NULL,
  content TEXT NOT NULL,
  summary TEXT,
  type VARCHAR(20) NOT NULL,
  category VARCHAR(100),
  tags TEXT[],
  changed_by VARCHAR(100),
  change_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (memory_id, version)
)`,
    `CREATE OR REPLACE FUNCTION record_memory_version() RETURNS TRIGGER AS $$
BEGIN
  IF ROW(OLD.content, OLD.summary, OLD.type, OLD.category, OLD.tags)
     IS DISTINCT FROM ROW(NEW.content, NEW.summary, NEW.type, NEW.category, NEW.tags) THEN
    INSERT INTO memory_versions
      (memory_id, version, content, summary, type, category, tags, changed_by, change_reason)
    VALUES (OLD.id, OLD.version, OLD.content, OLD.summary, OLD.type, OLD.category, OLD.tags,
      NULLIF(current_setting('portos.memory_changed_by', true), ''),
      NULLIF(current_setting('portos.memory_change_reason', true), ''));
    NEW.version := OLD.version + 1;
  ELSE
    NEW.version := OLD.version;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql`,
    `DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'memories'::regclass AND tgname = 'memory_version_history') THEN
    CREATE TRIGGER memory_version_history BEFORE UPDATE ON memories
    FOR EACH ROW EXECUTE FUNCTION record_memory_version();
  END IF;
END$$`,
];

// Existing installs already have the trigger; replacing its function at boot
// upgrades the memory clock without rebuilding tables or rewriting records.
// The trigger itself is created once, by init-db.base.sql.
const memoryTimestampDdl = [
    `CREATE OR REPLACE FUNCTION update_memory_timestamp()
RETURNS TRIGGER AS $$
DECLARE
  content_changed BOOLEAN;
BEGIN
  content_changed := (
    NEW.type IS DISTINCT FROM OLD.type OR
    NEW.content IS DISTINCT FROM OLD.content OR
    NEW.summary IS DISTINCT FROM OLD.summary OR
    NEW.category IS DISTINCT FROM OLD.category OR
    NEW.tags IS DISTINCT FROM OLD.tags OR
    NEW.embedding IS DISTINCT FROM OLD.embedding OR
    NEW.embedding_model IS DISTINCT FROM OLD.embedding_model OR
    NEW.confidence IS DISTINCT FROM OLD.confidence OR
    NEW.importance IS DISTINCT FROM OLD.importance OR
    NEW.status IS DISTINCT FROM OLD.status OR
    NEW.expires_at IS DISTINCT FROM OLD.expires_at OR
    NEW.source_task_id IS DISTINCT FROM OLD.source_task_id OR
    NEW.source_agent_id IS DISTINCT FROM OLD.source_agent_id OR
    NEW.source_app_id IS DISTINCT FROM OLD.source_app_id OR
    NEW.updated_at IS DISTINCT FROM OLD.updated_at
  );

  -- Access-stat-only update: skip sync_sequence and updated_at bump
  IF NOT content_changed THEN
    RETURN NEW;
  END IF;

  IF NEW.updated_at IS NULL OR NEW.updated_at = OLD.updated_at THEN
    -- Wire clocks are milliseconds; advance even within one transaction or
    -- after a future peer clock. NOW() would reuse transaction-start time.
    NEW.updated_at := GREATEST(
      date_trunc('milliseconds', clock_timestamp()),
      date_trunc('milliseconds', OLD.updated_at) + INTERVAL '1 millisecond'
    );
  END IF;
  NEW.sync_sequence := nextval(pg_get_serial_sequence('memories', 'sync_sequence'));
  RETURN NEW;
END;
$$ LANGUAGE plpgsql`,
];

export const coreDdl = [
    ...memorySearchDdl,
    // Deliberately no FK: the bridge repairs a purged target on its next sync.
    `CREATE TABLE IF NOT EXISTS brain_memory_links (
      bridge_key TEXT PRIMARY KEY,
      memory_id UUID NOT NULL
    )`,
    // creative_sketches began as brain_idea_drafts. One atomic step gives an upgraded install the
    // shape the CREATE TABLE below gives a new one. Both names present means an older release ran in
    // between and made its table again: take over the ideas only that one has, and drop it once empty.
    `DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = current_schema() AND tablename = 'brain_idea_drafts')
    AND NOT EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = current_schema() AND tablename = 'creative_sketches') THEN
    ALTER TABLE brain_idea_drafts RENAME TO creative_sketches;
    ALTER TABLE creative_sketches RENAME CONSTRAINT brain_idea_drafts_pkey TO creative_sketches_pkey;
    ALTER TABLE creative_sketches RENAME CONSTRAINT brain_idea_drafts_status_check TO creative_sketches_status_check;
    ALTER TABLE creative_sketches RENAME CONSTRAINT brain_idea_drafts_parent_id_fkey TO creative_sketches_parent_id_fkey;
    ALTER TABLE creative_sketches RENAME CONSTRAINT brain_idea_drafts_instance_id_idea_id_version_key TO creative_sketches_instance_id_idea_id_version_key;
    ALTER TABLE creative_sketches DROP CONSTRAINT brain_idea_drafts_instance_id_attempted_day_key;
    DROP INDEX IF EXISTS idx_brain_idea_drafts_active;
    ALTER INDEX IF EXISTS idx_brain_idea_drafts_queue RENAME TO idx_creative_sketches_queue;
    ALTER TABLE creative_sketches
      ADD COLUMN IF NOT EXISTS failure_reason TEXT,
      ADD COLUMN kind TEXT,
      ADD COLUMN source TEXT,
      ADD COLUMN source_id TEXT,
      ADD COLUMN run_id TEXT,
      ADD COLUMN seed JSONB,
      ADD COLUMN media_key TEXT,
      ADD COLUMN job_id TEXT,
      ADD COLUMN rating TEXT CHECK (rating IN ('good', 'bad')),
      ADD COLUMN note TEXT,
      ADD COLUMN rated_at TIMESTAMPTZ,
      ALTER COLUMN idea_id DROP NOT NULL;
    UPDATE creative_sketches SET kind = request->>'kind', source = 'idea';
    ALTER TABLE creative_sketches ALTER COLUMN kind SET NOT NULL, ALTER COLUMN source SET NOT NULL;
  ELSIF EXISTS (SELECT 1 FROM pg_tables WHERE schemaname = current_schema() AND tablename = 'brain_idea_drafts') THEN
    ALTER TABLE brain_idea_drafts ADD COLUMN IF NOT EXISTS failure_reason TEXT;
    WITH moved AS (
      DELETE FROM brain_idea_drafts draft WHERE NOT EXISTS (
        SELECT 1 FROM creative_sketches known WHERE known.instance_id = draft.instance_id AND known.idea_id = draft.idea_id)
      RETURNING *)
    INSERT INTO creative_sketches (id, instance_id, idea_id, version, title, status, request, parent_id, feedback, output, sent_prompt, attempted_day, created_at, updated_at, failure_reason, kind, source)
      SELECT id, instance_id, idea_id, version, title, status, request, parent_id, feedback, output, sent_prompt, attempted_day, created_at, updated_at, failure_reason, request->>'kind', 'idea' FROM moved;
    IF NOT EXISTS (SELECT 1 FROM brain_idea_drafts) THEN DROP TABLE brain_idea_drafts; END IF;
  END IF;
END$$`,
    // Machine-local; source snapshots and approved context never federate. kind and source are
    // checked in lib/creative/creativeSketchValidation.js, so a new one needs no schema change.
    `CREATE TABLE IF NOT EXISTS creative_sketches (
      id UUID PRIMARY KEY,
      instance_id TEXT NOT NULL,
      idea_id TEXT,
      version INTEGER NOT NULL,
      title TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'ready', 'failed', 'kept', 'parked', 'superseded', 'deleted')),
      request JSONB NOT NULL,
      parent_id UUID REFERENCES creative_sketches(id),
      feedback TEXT,
      output TEXT,
      sent_prompt TEXT,
      attempted_day DATE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      failure_reason TEXT,
      kind TEXT NOT NULL,
      source TEXT NOT NULL,
      source_id TEXT,
      run_id TEXT,
      seed JSONB,
      media_key TEXT,
      job_id TEXT,
      rating TEXT CHECK (rating IN ('good', 'bad')),
      note TEXT,
      rated_at TIMESTAMPTZ,
      UNIQUE (instance_id, idea_id, version)
    )`,
    // Deleted commission sketches keep only the identity and review evidence; old idea drafts are unchanged.
    `DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'creative_sketches'::regclass
          AND conname = 'creative_sketches_status_check' AND pg_get_constraintdef(oid) LIKE '%''deleted''%') THEN
        ALTER TABLE creative_sketches DROP CONSTRAINT IF EXISTS creative_sketches_status_check;
        ALTER TABLE creative_sketches ADD CONSTRAINT creative_sketches_status_check
          CHECK (status IN ('queued', 'running', 'ready', 'failed', 'kept', 'parked', 'superseded', 'deleted'));
      END IF;
    END $$`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_creative_sketches_active ON creative_sketches (instance_id, idea_id)
      WHERE idea_id IS NOT NULL AND status IN ('queued', 'running', 'ready', 'failed')`,
    `CREATE INDEX IF NOT EXISTS idx_creative_sketches_queue ON creative_sketches (instance_id, status, created_at, id)`,
    ...memoryHistoryDdl,
    ...memoryReviewDdl,
    `CREATE TABLE IF NOT EXISTS app_quality_measurements (
      app_id TEXT NOT NULL,
      category TEXT NOT NULL,
      agent_id TEXT NOT NULL,
      assessed_at TIMESTAMPTZ NOT NULL,
      report JSONB NOT NULL,
      PRIMARY KEY (app_id, category, agent_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_app_quality_history ON app_quality_measurements (app_id, assessed_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_app_quality_app_category_assessed ON app_quality_measurements (app_id, category, assessed_at DESC, agent_id DESC)`,
    // The AUDIT_SLICE line of the run's completion summary (#12090): which paths
    // or areas the lane deep-reviewed, so later runs rotate. Null for runs that
    // predate it; the report JSON stays the scoring record.
    `ALTER TABLE app_quality_measurements ADD COLUMN IF NOT EXISTS slice TEXT`,
    `ALTER TABLE memories ADD COLUMN IF NOT EXISTS sync_sequence BIGSERIAL`,
    `ALTER TABLE memories ADD COLUMN IF NOT EXISTS origin_instance_id VARCHAR(36)`,
    `CREATE INDEX IF NOT EXISTS idx_memories_origin_instance ON memories (origin_instance_id)`,
    `CREATE INDEX IF NOT EXISTS idx_memories_sync_sequence ON memories (sync_sequence)`,
    `CREATE TABLE IF NOT EXISTS memory_tombstones (
      id UUID PRIMARY KEY,
      deleted_at TIMESTAMPTZ NOT NULL,
      sync_sequence BIGSERIAL NOT NULL UNIQUE
    )`,
    ...memoryTimestampDdl,
    // Versioned DB-migration tracker (#1029). Records which ordered migration
    // files in server/scripts/db-migrations/ have been applied on THIS install.
    // It's part of the base schema (so also in the generated init-db.sql) so
    // the runner — which executes AFTER ensureSchema() at boot — can always
    // read it. ensureSchema()'s
    // additive CREATE/ADD IF NOT EXISTS gates handle fresh-install schema; the
    // runner handles DELTAS that those gates can't express (renames, type
    // changes, data transforms, embedding-dimension changes).
    `CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ DEFAULT NOW()
    )`,
    ...restoreReceiptsDdl,
];
