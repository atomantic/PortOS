/**
 * Human Activity timeline (#2150) — unified, machine-local event store.
 *
 * All ingestion sources (message/calendar syncs today; iMessage, Spotify,
 * YouTube, Signal in later phases) write normalized events into the
 * `human_activity_events` Postgres table via `recordEvents()`. The store is:
 *
 * - **Idempotent.** Every event carries a stable `dedupeKey`; the unique
 *   `(source, dedupe_key)` index makes re-syncs no-ops. A YouTube Takeout import
 *   can refine a day-only watch with the exact time once.
 * - **Privacy-preserving.** Events store metadata + a SHORT summary line only —
 *   full message bodies stay in the per-source caches (`data/messages/cache/`,
 *   chat.db, …). `metadata` carries pointers (threadId / externalId / account) back
 *   to the source so a consumer can rehydrate the full body on demand.
 * - **Machine-local.** Coupled to per-machine accounts and OS databases; NOT
 *   federated (ADR docs/decisions/2026-06-26-tribe-and-universe-runs-local.md,
 *   guarded in sharing/peerSync.test.js). Derived summaries federate via existing
 *   rails (Brain journals, digital-twin), not the raw events.
 *
 * Ingestion is LLM-free and deterministic; identity matching reuses the tribe
 * email/handle index. No AI-provider calls happen here.
 */

// Compatibility barrel: the implementation lives in lib/humanActivity/normalizers.js,
// humanActivity/ingest.js and humanActivity/queries.js. Importers and vi.mock
// targets keep using this path.
export * from '../lib/humanActivity/normalizers.js';
export * from './humanActivity/ingest.js';
export * from './humanActivity/queries.js';
