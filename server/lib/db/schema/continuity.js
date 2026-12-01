// Machine-local creative records. Reference stills use the existing image gallery.
export const continuityDdl = [
  `CREATE TABLE IF NOT EXISTS continuity_entities (
    id UUID PRIMARY KEY,
    scope_kind TEXT NOT NULL CHECK (scope_kind IN ('creative-director', 'music-video', 'universe')),
    scope_id TEXT NOT NULL,
    data JSONB NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_continuity_entities_scope ON continuity_entities (scope_kind, scope_id, id)`,
  `CREATE TABLE IF NOT EXISTS shot_continuity_bindings (
    project_kind TEXT NOT NULL CHECK (project_kind IN ('creative-director', 'music-video')),
    project_id TEXT NOT NULL,
    shot_id TEXT NOT NULL,
    entity_id UUID NOT NULL REFERENCES continuity_entities(id) ON DELETE CASCADE,
    data JSONB NOT NULL,
    PRIMARY KEY (project_kind, project_id, shot_id, entity_id)
  )`,
];
