-- Drop tables retired by shipped DB migrations during PostgreSQL cutover imports.
-- pg_dump --clean only drops objects present in the source dump, so a target
-- database initialized by an older schema can retain retired tables even when
-- schema_migrations already records the migrations that dropped them.
-- Guarded by server/lib/db.ddlParity.test.js against all DROP TABLE migrations.
DROP TABLE IF EXISTS public.native_usage_snapshots, public.native_usage_sources, public.cos_release_synchronizations, public.cos_task_archive, public.deep_audit_ledgers RESTRICT;
