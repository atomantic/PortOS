// Machine-local creative records. Reference stills use the existing image gallery.

// A Film binding belongs to one draft version (`draft_id`); the unversioned kinds keep ''.
// `draft_id` is the bindings' last column, where the upgrade's ADD COLUMN puts it, so fresh
// and upgraded installs share one layout.
export const continuityDdl = [
  `CREATE TABLE IF NOT EXISTS continuity_entities (
    id UUID PRIMARY KEY,
    scope_kind TEXT NOT NULL CHECK (scope_kind IN ('creative-director', 'music-video', 'film', 'universe')),
    scope_id TEXT NOT NULL,
    data JSONB NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_continuity_entities_scope ON continuity_entities (scope_kind, scope_id, id)`,
  `CREATE TABLE IF NOT EXISTS shot_continuity_bindings (
    project_kind TEXT NOT NULL CHECK (project_kind IN ('creative-director', 'music-video', 'film')),
    project_id TEXT NOT NULL,
    shot_id TEXT NOT NULL,
    entity_id UUID NOT NULL REFERENCES continuity_entities(id) ON DELETE CASCADE,
    data JSONB NOT NULL,
    draft_id TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (project_kind, project_id, draft_id, shot_id, entity_id)
  )`,
  // Upgrade an install created before Film joined the ledger (#25124): admit the kind in
  // both CHECKs and key bindings by draft version. Existing rows keep their kinds and get ''.
  `ALTER TABLE shot_continuity_bindings ADD COLUMN IF NOT EXISTS draft_id TEXT NOT NULL DEFAULT ''`,
  `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'continuity_entities'::regclass
      AND conname = 'continuity_entities_scope_kind_check' AND pg_get_constraintdef(oid) LIKE '%''film''%') THEN
    ALTER TABLE continuity_entities DROP CONSTRAINT IF EXISTS continuity_entities_scope_kind_check;
    ALTER TABLE continuity_entities ADD CONSTRAINT continuity_entities_scope_kind_check
      CHECK (scope_kind IN ('creative-director', 'music-video', 'film', 'universe'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'shot_continuity_bindings'::regclass
      AND conname = 'shot_continuity_bindings_project_kind_check' AND pg_get_constraintdef(oid) LIKE '%''film''%') THEN
    ALTER TABLE shot_continuity_bindings DROP CONSTRAINT IF EXISTS shot_continuity_bindings_project_kind_check;
    ALTER TABLE shot_continuity_bindings ADD CONSTRAINT shot_continuity_bindings_project_kind_check
      CHECK (project_kind IN ('creative-director', 'music-video', 'film'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
      WHERE i.indrelid = 'shot_continuity_bindings'::regclass AND i.indisprimary AND a.attname = 'draft_id') THEN
    ALTER TABLE shot_continuity_bindings DROP CONSTRAINT shot_continuity_bindings_pkey;
    ALTER TABLE shot_continuity_bindings ADD CONSTRAINT shot_continuity_bindings_pkey
      PRIMARY KEY (project_kind, project_id, draft_id, shot_id, entity_id);
  END IF;
END $$`,
  `CREATE TABLE IF NOT EXISTS continuity_shot_settings (
    project_kind TEXT NOT NULL,
    project_id TEXT NOT NULL,
    shot_id TEXT NOT NULL,
    data JSONB NOT NULL,
    PRIMARY KEY (project_kind, project_id, shot_id)
  )`,
  `CREATE TABLE IF NOT EXISTS continuity_reports (
    job_id UUID PRIMARY KEY,
    asset_id TEXT NOT NULL,
    project_kind TEXT NOT NULL,
    project_id TEXT NOT NULL,
    shot_id TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    data JSONB NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_continuity_reports_asset ON continuity_reports (asset_id, created_at DESC, job_id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_continuity_reports_shot ON continuity_reports (project_kind, project_id, shot_id, created_at DESC, job_id DESC)`,
];
