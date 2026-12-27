// Define creative-director projects, music video projects, mood boards, and media assets.
//
// This idempotent DDL runs on every boot.

// Gallery read columns on media_assets (#18631). Every gallery predicate used to
// decode the whole `data` blob of every row; PostgreSQL now computes these from
// `data` and `kind` alone, so the JSONB record stays the only thing a writer
// produces and an older build's INSERT keeps working against the upgraded table.
//   search_text  everything a gallery search matches: the record's JSON text plus
//                the derived kind / WxH / lineage words, lower-cased once.
//                mediaAssetIndex/logic.js recordSearchText() is its JS twin for
//                the video rows, which never come from this table.
//   is_hidden    the visibility flag every page and count filters on.
//   universe_id… the picker facets: strings only, as the facet reader always was.
// The expressions are frozen: ADD COLUMN IF NOT EXISTS never revisits a column
// that exists, so a changed definition needs a NEW column name, not an edit here.
const facetColumn = (column, field) =>
  `${column} TEXT GENERATED ALWAYS AS (CASE WHEN jsonb_typeof(data->'${field}') = 'string' THEN data->>'${field}' END) STORED`;
const MEDIA_ASSET_READ_COLUMNS = [
  `search_text TEXT GENERATED ALWAYS AS (lower(data::text || ' ' || kind
        || COALESCE(' ' || (data->>'width') || 'x' || (data->>'height'), '')
        || CASE WHEN data->>'extractedFromVideoId' IS NOT NULL THEN ' extracted frame' ELSE '' END
        || CASE WHEN data->>'stitchedFrom' IS NOT NULL THEN ' stitched' ELSE '' END
        || CASE WHEN data->>'upscaledFrom' IS NOT NULL THEN ' upscaled 2x' ELSE '' END)) STORED`,
  `is_hidden BOOLEAN GENERATED ALWAYS AS (COALESCE(data->>'hidden', 'false') = 'true') STORED`,
  facetColumn('universe_id', 'universeId'),
  facetColumn('universe_name', 'universeName'),
  facetColumn('entry_category', 'entryCategory'),
  facetColumn('entry_kind', 'entryKind'),
];

// The typed timestamps/status are write-safe fallbacks and can differ from
// old records' JSON values. Preserve the existing page comparator/filter inputs.
const PROJECT_PAGE_COLUMNS = [
  `name TEXT GENERATED ALWAYS AS (data->>'name') STORED`,
  `page_created_at JSONB GENERATED ALWAYS AS (data->'createdAt') STORED`,
  `page_updated_at JSONB GENERATED ALWAYS AS (data->'updatedAt') STORED`,
  `page_status TEXT GENERATED ALWAYS AS (data->>'status') STORED`,
];
// Add together so PostgreSQL rewrites each existing table only once.
const projectPageDdl = table => `ALTER TABLE ${table}
      ${PROJECT_PAGE_COLUMNS.map(column => `ADD COLUMN IF NOT EXISTS ${column}`).join(',\n      ')}`;

export const mediaDdl = [
    `CREATE TABLE IF NOT EXISTS media_prompt_examinations (
      id TEXT PRIMARY KEY,
      source_key TEXT NOT NULL,
      data JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_media_prompt_examinations_created ON media_prompt_examinations (created_at DESC, id DESC)`,
    // Music Video render spend ledger (#16506): one row per paid render a project's
    // media jobs completed, keyed `render:<jobId>`, plus manual adjustments. Machine-
    // local (spend is billed to this install's provider accounts), never federated.
    `CREATE TABLE IF NOT EXISTS music_video_render_spend (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      data JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_music_video_render_spend_project ON music_video_render_spend (project_id, created_at)`,
    // Creative Director projects (Phase 3, issue #997). One row per project;
    // the full record lives in `data` JSONB, with status/created_at/updated_at
    // mirrored into columns (kept in lockstep on every write) for future
    // queries. `listProjects` sorts by created_at. `status` is app-layer gated
    // (PROJECT_STATUSES), no DB CHECK. As of #1564 projects FEDERATE across peers
    // via the per-record peer-sync push pipeline (record kind
    // `creativeDirectorProject`, sync category `creativeDirectorProjects`), so
    // the soft-delete tombstone trio (deleted/deleted_at + LWW updated_at) mirrors
    // the authors table — a delete is a tombstone the merge keeps an out-of-date
    // peer from resurrecting. Mirrors the creative_director_projects block in
    // init-db.sql; the ADD COLUMN upgrades below backfill existing installs.
    `CREATE TABLE IF NOT EXISTS creative_director_projects (
      id TEXT PRIMARY KEY,
      status VARCHAR(32) NOT NULL DEFAULT 'draft',
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      deleted BOOLEAN DEFAULT FALSE,
      deleted_at TIMESTAMPTZ
    )`,
    // Backfill the tombstone columns on installs created before #1564 (the
    // CREATE above is a no-op once the table exists). The partial index serves
    // the live-list filter (deleted = FALSE).
    `ALTER TABLE creative_director_projects ADD COLUMN IF NOT EXISTS deleted BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE creative_director_projects ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ`,
    projectPageDdl('creative_director_projects'),
    `CREATE INDEX IF NOT EXISTS idx_creative_director_projects_live_created ON creative_director_projects (created_at ASC) WHERE deleted = FALSE`,
    `CREATE INDEX IF NOT EXISTS idx_creative_director_projects_live_commission_created ON creative_director_projects ((data->>'commissionId'), created_at ASC) WHERE deleted = FALSE`,

    // Three.js procedural models. The user-authored/generative record (gallery
    // image reference, provider/model attribution, validated scene spec, status,
    // and refinement history) lives in JSONB; generated image bytes remain in
    // data/images and are referenced by filename. Soft deletes keep recovery and
    // future peer-sync additive.
    `CREATE TABLE IF NOT EXISTS threejs_models (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      status VARCHAR(32) NOT NULL DEFAULT 'draft',
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      deleted BOOLEAN DEFAULT FALSE,
      deleted_at TIMESTAMPTZ
    )`,
    `CREATE INDEX IF NOT EXISTS idx_threejs_models_live_updated ON threejs_models (updated_at DESC) WHERE deleted = FALSE`,

    // Image-to-3D models (issue #2952). The neural image→GLB record — distinct
    // from the procedural threejs_models above (that authors JS source; this
    // lands a real .glb mesh). Source gallery image reference, selected target
    // (trellis2 today), status, run history, and the exported GLB's served path
    // live in JSONB; the binary GLB stays on disk at data/image-to-3d/<id>/
    // model.glb and is referenced by path. Soft deletes keep recovery and future
    // peer-sync additive (the GLB is a local, host-specific render, so this is
    // NOT federated in this phase — like threejs_models).
    `CREATE TABLE IF NOT EXISTS image_to_3d_models (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      status VARCHAR(32) NOT NULL DEFAULT 'draft',
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      deleted BOOLEAN DEFAULT FALSE,
      deleted_at TIMESTAMPTZ
    )`,
    `CREATE INDEX IF NOT EXISTS idx_image_to_3d_models_live_updated ON image_to_3d_models (updated_at DESC) WHERE deleted = FALSE`,

    // Blender Models (issue #17874). An operator-authored Blender Python model
    // (src/model.py) built into checked, versioned GLB builds. Name, status and
    // timestamps are mirrored columns; the build index, the published build id
    // and the last describe() live in JSONB. The source, builds and renders stay
    // on disk at data/blender-models/<id>/. Machine-local (never federated), like
    // image_to_3d_models; soft deletes keep recovery additive.
    `CREATE TABLE IF NOT EXISTS blender_models (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      status VARCHAR(32) NOT NULL DEFAULT 'draft',
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      deleted BOOLEAN DEFAULT FALSE,
      deleted_at TIMESTAMPTZ
    )`,
    `CREATE INDEX IF NOT EXISTS idx_blender_models_live_updated ON blender_models (updated_at DESC) WHERE deleted = FALSE`,

    // World Builder projects (issue #25617): style links, concepts, assets, scenes, agent roles,
    // runs and shots in JSONB. Machine-local (never federated), soft-deleted.
    `CREATE TABLE IF NOT EXISTS world_projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      status VARCHAR(32) NOT NULL DEFAULT 'idle',
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      deleted BOOLEAN DEFAULT FALSE,
      deleted_at TIMESTAMPTZ
    )`,
    `CREATE INDEX IF NOT EXISTS idx_world_projects_live_updated ON world_projects (updated_at DESC) WHERE deleted = FALSE`,

    // HTML Pages bench runs: one local model's generated pages for the fixed
    // creative brief, kept as a reference gallery. The full record, generated
    // HTML included (at most five bounded pages), lives in `data` JSONB; a
    // precomputed list projection lives in `summary` JSONB so list queries
    // avoid detoasting multi-megabyte HTML blobs. Soft deletes keep peer-sync
    // additive; machine-local like threejs_models.
    `CREATE TABLE IF NOT EXISTS html_page_runs (
      id TEXT PRIMARY KEY,
      backend VARCHAR(32) NOT NULL,
      model_id TEXT NOT NULL,
      status VARCHAR(32) NOT NULL DEFAULT 'queued',
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      summary JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      deleted BOOLEAN DEFAULT FALSE,
      deleted_at TIMESTAMPTZ
    )`,
    `ALTER TABLE html_page_runs ADD COLUMN IF NOT EXISTS summary JSONB`,
    `CREATE INDEX IF NOT EXISTS idx_html_page_runs_live_created ON html_page_runs (created_at DESC) WHERE deleted = FALSE`,

    // Music Video projects (issue #1760). The director scene board's db-primary
    // record: id/status/created_at/updated_at mirrored as columns, the full
    // project (track link, cached audioAnalysis, scenes[]) in `data` JSONB —
    // same shape as creative_director_projects. The soft-delete tombstone trio is
    // present so peer-sync federation (a follow-up) is additive. Mirrors the
    // music_video_projects block in init-db.sql.
    `CREATE TABLE IF NOT EXISTS music_video_projects (
      id TEXT PRIMARY KEY,
      status VARCHAR(32) NOT NULL DEFAULT 'draft',
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      deleted BOOLEAN DEFAULT FALSE,
      deleted_at TIMESTAMPTZ
    )`,
    `ALTER TABLE music_video_projects ADD COLUMN IF NOT EXISTS deleted BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE music_video_projects ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ`,
    projectPageDdl('music_video_projects'),
    // Project cards and pickers read these mirrors without detoasting the record.
    `ALTER TABLE music_video_projects
      ADD COLUMN IF NOT EXISTS page_version JSONB GENERATED ALWAYS AS (data->'version') STORED,
      ADD COLUMN IF NOT EXISTS page_root_project_id TEXT GENERATED ALWAYS AS (data->>'rootProjectId') STORED,
      ADD COLUMN IF NOT EXISTS page_parent_project_id TEXT GENERATED ALWAYS AS (data->>'parentProjectId') STORED,
      ADD COLUMN IF NOT EXISTS page_track_id TEXT GENERATED ALWAYS AS (data->>'trackId') STORED,
      ADD COLUMN IF NOT EXISTS page_uploaded_audio_filename TEXT GENERATED ALWAYS AS (data->>'uploadedAudioFilename') STORED,
      ADD COLUMN IF NOT EXISTS page_library_archived BOOLEAN GENERATED ALWAYS AS (COALESCE(data->'libraryArchived' = 'true'::jsonb, FALSE)) STORED,
      ADD COLUMN IF NOT EXISTS page_completion JSONB GENERATED ALWAYS AS (data->'completion') STORED,
      ADD COLUMN IF NOT EXISTS page_render_history_key JSONB GENERATED ALWAYS AS (data->'renderHistoryId') STORED,
      ADD COLUMN IF NOT EXISTS page_needs_completion_check BOOLEAN GENERATED ALWAYS AS (
        (NULLIF(data->>'renderHistoryId', '') IS NOT NULL AND jsonb_typeof(data->'renderDependencies') = 'object')
        OR data#>>'{composition,mode}' = 'blender'
      ) STORED`,
    `CREATE INDEX IF NOT EXISTS idx_music_video_projects_live_created ON music_video_projects (created_at ASC) WHERE deleted = FALSE`,
    // One local release per exact Film / Timeline render. Existing Music Video kits stay on their owner.
    `CREATE TABLE IF NOT EXISTS media_releases (
      id TEXT PRIMARY KEY,
      data JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    // Named cuts of a Music Video (#25763): saved edits the director can restore. Rows never
    // change after insert. Machine-local, never federated; a synced tombstone keeps them until
    // the project row itself is pruned, since a newer edit elsewhere can still bring it back.
    `CREATE TABLE IF NOT EXISTS music_video_cuts (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL REFERENCES music_video_projects(id) ON DELETE CASCADE,
      label TEXT NOT NULL,
      note TEXT,
      data JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_music_video_cuts_project ON music_video_cuts (project_id, created_at DESC)`,

    // Mood boards (issue #911). A dedicated inspiration/mood-board canvas,
    // distinct from raw Media History, for collecting visual + textual
    // references that feed the Create suite. One row per board, the full record
    // (name/description/items[]) in `data` JSONB. Items (image-by-media-key or
    // external URL, or a text note + optional caption/source backref) live
    // inline in the board's JSONB rather than a child table — a board is read/
    // written whole, has a small bounded item list, and there are no cross-board
    // item queries. `name` mirrors a column for the live-list sort. As of #1564
    // mood boards FEDERATE across peers via the per-record peer-sync push pipeline
    // (record kind `moodBoard`, sync category `moodBoards`), so the soft-delete
    // tombstone trio (deleted/deleted_at + LWW updated_at) mirrors
    // creative_director_projects — a delete is a tombstone the merge keeps an
    // out-of-date peer from resurrecting. Mirrors the mood_boards block in
    // init-db.sql; the ADD COLUMN upgrades below backfill existing installs.
    `CREATE TABLE IF NOT EXISTS mood_boards (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      deleted BOOLEAN DEFAULT FALSE,
      deleted_at TIMESTAMPTZ
    )`,
    // Backfill the tombstone columns on installs created before #1564 (the
    // CREATE above is a no-op once the table exists).
    `ALTER TABLE mood_boards ADD COLUMN IF NOT EXISTS deleted BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE mood_boards ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ`,
    // updated_at DESC is the board-list "recently touched" sort.
    `CREATE INDEX IF NOT EXISTS idx_mood_boards_updated ON mood_boards (updated_at DESC)`,
    // Partial index for the live-list filter (deleted = FALSE).
    `CREATE INDEX IF NOT EXISTS idx_mood_boards_live_updated ON mood_boards (updated_at DESC, id ASC) WHERE deleted = FALSE`,

    // Storyboards (Create › Storyboards): one row per board, beats → panels →
    // art takes inline in `data` JSONB (a board is read and written whole).
    // name/universe_id/updated_at mirror for the list sort and universe filter;
    // the tombstone pair carries peer-sync deletes (record kind `storyboard`). Panel art
    // bytes stay in data/images and data/media-sketches.
    `CREATE TABLE IF NOT EXISTS storyboards (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      universe_id TEXT,
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      deleted BOOLEAN DEFAULT FALSE,
      deleted_at TIMESTAMPTZ
    )`,
    `ALTER TABLE storyboards ADD COLUMN IF NOT EXISTS list_summary JSONB,
      ADD COLUMN IF NOT EXISTS list_summary_write_id UUID`,
    // An older build can still write data without updating the projection.
    `CREATE OR REPLACE FUNCTION invalidate_storyboard_list_summary()
     RETURNS TRIGGER AS $$
     BEGIN
       NEW.list_summary := NULL;
       RETURN NEW;
     END;
     $$ LANGUAGE plpgsql`,
    `CREATE OR REPLACE TRIGGER trg_storyboards_invalidate_list_summary
     BEFORE UPDATE OF data ON storyboards FOR EACH ROW
     WHEN (NEW.list_summary_write_id IS NOT DISTINCT FROM OLD.list_summary_write_id)
     EXECUTE FUNCTION invalidate_storyboard_list_summary()`,
    `CREATE INDEX IF NOT EXISTS idx_storyboards_updated ON storyboards (updated_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_storyboards_live_updated ON storyboards (updated_at DESC, id ASC) WHERE deleted = FALSE`,
    // Saved storyboard recipes (the Make tab's library): one named node graph
    // per row in `data` JSONB, loaded onto any board as a copy.
    `CREATE TABLE IF NOT EXISTS storyboard_recipes (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      deleted BOOLEAN DEFAULT FALSE,
      deleted_at TIMESTAMPTZ
    )`,
    `CREATE INDEX IF NOT EXISTS idx_storyboard_recipes_updated ON storyboard_recipes (updated_at DESC)`,

    // Sprite records (issue #2895, phase 1). One row per sprite subject — a
    // character or a props atlas family; the full record (spec, chromaKey,
    // publishBinding, importedFrom) in `data` JSONB with kind/status mirrored
    // for queries. Binary assets live under data/sprites/<id>/ — the row is
    // metadata + workflow state only. Not federated in phase 1; the tombstone
    // trio keeps peer-sync additive later.
    `CREATE TABLE IF NOT EXISTS sprite_records (
      id TEXT PRIMARY KEY,
      kind VARCHAR(16) NOT NULL DEFAULT 'character',
      status VARCHAR(32) NOT NULL DEFAULT 'draft',
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      deleted BOOLEAN DEFAULT FALSE,
      deleted_at TIMESTAMPTZ
    )`,
    `CREATE INDEX IF NOT EXISTS idx_sprite_records_live ON sprite_records (deleted) WHERE deleted = FALSE`,

    // Game studio (#3177). One row per managed-app asset plan; reusable sprite
    // and music bindings, compile pointers/history, and user-requested AI
    // feedback history live in `data` JSONB. app_id/name/updated_at are mirrored
    // for list and relationship queries. Compiled manifests stay on disk under
    // data/games/<id>/manifests. Machine-local: app registry and referenced
    // asset bytes are machine-local, so there is no peer-sync/tombstone shape.
    `CREATE TABLE IF NOT EXISTS games (
      id TEXT PRIMARY KEY,
      app_id TEXT NOT NULL,
      name TEXT NOT NULL,
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_games_app_updated ON games (app_id, updated_at DESC)`,

    // Tabletop (board game) studio records. Components, rulebook sections,
    // render bookkeeping and writer history live in `data` JSONB; name and
    // updated_at are mirrored for the list. Machine-local: component art is a
    // gallery file on this machine, so there is no peer-sync/tombstone shape.
    `CREATE TABLE IF NOT EXISTS tabletop_games (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_tabletop_games_updated ON tabletop_games (updated_at DESC)`,

    // Media asset index (Phase 3.2, issue #1000). One row per generated image
    // or video; the bytes stay on disk (data/images, data/videos) and the
    // sidecar/.json history files remain authoritative — this table is a
    // DERIVED, queryable index, reconciled from disk at boot + kept warm by a
    // generation-completed hook. `media_key` is the shared `<kind>:<ref>`
    // vocabulary (mediaItemKey.js); `kind`/`ref` are mirrored into columns for
    // queries, the full metadata record lives in `data` JSONB. created_at is
    // the asset's own timestamp; indexed_at is when this index row was written.
    // No sync_sequence/tombstone: the index is local-only (rebuilt from disk),
    // not federated — a row vanishes when its file does (prune on reconcile).
    // Mirrors the media_assets block in init-db.sql.
    `CREATE TABLE IF NOT EXISTS media_assets (
      media_key TEXT PRIMARY KEY,
      kind VARCHAR(16) NOT NULL,
      ref TEXT NOT NULL,
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      provenance_refs TEXT[] NOT NULL DEFAULT '{}',
      created_at TIMESTAMPTZ DEFAULT NOW(),
      indexed_at TIMESTAMPTZ DEFAULT NOW(),
      ${MEDIA_ASSET_READ_COLUMNS.join(',\n      ')}
    )`,
    // Upgrade path for the read columns: ONE statement, because adding a stored
    // generated column rewrites the table under an exclusive lock and one
    // statement per column would rewrite it six times. The rewrite happens once
    // (later boots skip every column) and scales with the library, measured at
    // about 0.4 s per 1,000 indexed images; docs/STORAGE.md ("Boot schema
    // upgrades & lock windows") records why it is not batched.
    `ALTER TABLE media_assets
      ${MEDIA_ASSET_READ_COLUMNS.map(column => `ADD COLUMN IF NOT EXISTS ${column}`).join(',\n      ')}`,
    // provenance_refs (#17754): distinct filenames an image's sidecar names as
    // provenance, so listRelatedImages hits a GIN index instead of scanning the
    // gallery. Upgrade path: add nullable, backfill (mirrors
    // extractImageProvenanceRefs in mediaAssetIndex/logic.js), then lock down.
    // The backfill is gated on IS NULL, so it is a no-op after the first boot.
    `ALTER TABLE media_assets ADD COLUMN IF NOT EXISTS provenance_refs TEXT[]`,
    `UPDATE media_assets SET provenance_refs = COALESCE((
       SELECT array_agg(DISTINCT v) FROM (
         SELECT CASE WHEN jsonb_typeof(data->'cleanedFrom') = 'string' THEN data->>'cleanedFrom' END AS v
         UNION ALL SELECT CASE WHEN jsonb_typeof(data->'upscaledFrom') = 'string' THEN data->>'upscaledFrom' END
         UNION ALL SELECT CASE WHEN jsonb_typeof(data->'initImageFilename') = 'string' THEN data->>'initImageFilename' END
         UNION ALL SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(data->'referenceImageFilenames') = 'array'
           THEN data->'referenceImageFilenames' ELSE '[]'::jsonb END)
         UNION ALL SELECT asset->>'filename' FROM jsonb_array_elements(CASE
           WHEN jsonb_typeof(data #> '{visualConditioning,assets}') = 'array'
           THEN data #> '{visualConditioning,assets}' ELSE '[]'::jsonb END) AS asset
         UNION ALL SELECT asset->>'filename' FROM jsonb_array_elements(CASE
           WHEN jsonb_typeof(data->'requestedInputImages') = 'array'
           THEN data->'requestedInputImages' ELSE '[]'::jsonb END) AS asset
       ) AS refs WHERE v IS NOT NULL AND v <> ''
     ), '{}') WHERE provenance_refs IS NULL AND kind = 'image'`,
    `UPDATE media_assets SET provenance_refs = '{}' WHERE provenance_refs IS NULL`,
    `ALTER TABLE media_assets ALTER COLUMN provenance_refs SET DEFAULT '{}'`,
    `ALTER TABLE media_assets ALTER COLUMN provenance_refs SET NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_media_assets_provenance_refs ON media_assets USING gin (provenance_refs) WHERE kind = 'image'`,
    // created_at DESC is the gallery/history sort order; kind narrows
    // images-vs-videos. A composite (kind, created_at DESC) serves both.
    `CREATE INDEX IF NOT EXISTS idx_media_assets_kind_created ON media_assets (kind, created_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_media_assets_visible_images_created ON media_assets (created_at DESC, media_key ASC) WHERE kind = 'image' AND NOT is_hidden`,
    `CREATE INDEX IF NOT EXISTS idx_media_assets_visible_image_facets ON media_assets (universe_id, universe_name, entry_category, entry_kind) WHERE kind = 'image' AND NOT is_hidden`,
    `CREATE INDEX IF NOT EXISTS idx_media_assets_kind_ref ON media_assets (kind, ref)`,
    // Concept Explorer lineage: an explored image's children, and the starting points (NULL parent).
    `CREATE INDEX IF NOT EXISTS idx_media_assets_explore_parent ON media_assets ((data->'explore'->>'parent'), created_at DESC) WHERE kind = 'image' AND data ? 'explore'`,

    // Code Animation jobs. The searchable gallery fields are mirrored into
    // columns; the full brief/provider/status record lives in JSONB, while the
    // generated HTML is a managed file at data/code-animations/<id>.html.
    // Machine-local generated work: it has no peer-sync cursor or tombstone.
    `CREATE TABLE IF NOT EXISTS code_animation_jobs (
      id TEXT PRIMARY KEY,
      status VARCHAR(16) NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      concept TEXT NOT NULL DEFAULT '',
      provider_id TEXT,
      model TEXT,
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_code_animation_jobs_created ON code_animation_jobs (created_at DESC, id DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_code_animation_jobs_status_created ON code_animation_jobs (status, created_at DESC)`,

    // Machine-local Production metadata; immutable bytes remain managed assets.
    `CREATE TABLE IF NOT EXISTS code_animation_projects (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '',
  data JSONB NOT NULL,
  accepted_revision_id TEXT,
  candidate_revision_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
)`,
    `CREATE INDEX IF NOT EXISTS idx_code_animation_projects_created ON code_animation_projects (created_at DESC, id DESC)`,
    `CREATE TABLE IF NOT EXISTS code_animation_project_revisions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES code_animation_projects(id) ON DELETE CASCADE,
  package_hash TEXT NOT NULL,
  source_hash TEXT NOT NULL,
  total_bytes BIGINT NOT NULL,
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (project_id, id)
)`,
    `CREATE INDEX IF NOT EXISTS idx_code_animation_project_revisions_project ON code_animation_project_revisions (project_id, created_at DESC, id DESC)`,
    `CREATE TABLE IF NOT EXISTS code_animation_project_runs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES code_animation_projects(id) ON DELETE CASCADE,
  revision_id TEXT,
  status VARCHAR(16) NOT NULL,
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  FOREIGN KEY (project_id, revision_id) REFERENCES code_animation_project_revisions(project_id, id)
)`,
    `CREATE INDEX IF NOT EXISTS idx_code_animation_project_runs_project ON code_animation_project_runs (project_id, created_at DESC, id DESC)`,
    `DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'code_animation_projects_accepted_fk' AND conrelid = 'code_animation_projects'::regclass) THEN
    ALTER TABLE code_animation_projects ADD CONSTRAINT code_animation_projects_accepted_fk
      FOREIGN KEY (id, accepted_revision_id) REFERENCES code_animation_project_revisions(project_id, id) DEFERRABLE INITIALLY DEFERRED;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'code_animation_projects_candidate_fk' AND conrelid = 'code_animation_projects'::regclass) THEN
    ALTER TABLE code_animation_projects ADD CONSTRAINT code_animation_projects_candidate_fk
      FOREIGN KEY (id, candidate_revision_id) REFERENCES code_animation_project_revisions(project_id, id) DEFERRABLE INITIALLY DEFERRED;
  END IF;
END $$`,

];
