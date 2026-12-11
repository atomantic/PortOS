# ADR: AI Usage Metrics Federate, On By Default

- **Date:** 2026-09-01
- **Status:** Accepted
- **Related:**
  [`server/services/peer/peerUsage.js`](../../server/services/peer/peerUsage.js),
  [`server/services/usage/usage.js`](../../server/services/usage/usage.js) (`buildUsageDigest`),
  [`server/services/dataSync.js`](../../server/services/dataSync.js) (`usage` category),
  ADR [privacy records machine-local](./2026-08-08-privacy-records-machine-local.md),
  ADR [federated visual prompts](./2026-08-20-federated-visual-prompts.md).



## Context

The owner's installs record usage independently. The dashboard needs fleet
visibility while preserving per-machine counts and the locality of raw records.

## Decision

The `usage` category defaults on within configured sync. Existing peer
approval, master switch and category settings control it. Each instance owns
its digest. Validate and rebuild incoming slots to bounded wire shapes, apply
newer timestamps and tombstones, and keep source-machine attribution. Never
write received metrics back into the local usage ledger.

The digest contains aggregate counts and model IDs, with optional quota cards
and daily Claude Code model token counts. Prompt text, transcripts, session IDs,
project paths and account credentials stay local. Quotas are readings recorded
locally from ordinary provider workflows. Locally retained app histories fold
into daily stores and enter the digest from there. No federation read calls a
model or launches a provider fetch.

Saved-image accounting also shares compact rows with hashed output and render
identities, timestamps, and driver token totals. Usage sync v1 negotiates a
receipt manifest per slot. Segments cover UTC days and receipt-ID prefixes,
with up to 128 rows per segment and 4,096 segments per manifest. Receivers reuse
verified segments from the last applied projection and publish the new slot
only after every segment matches its manifest. Forwarders serve the same
projection fingerprint. Legacy peers receive up to 10,000 rows per slot with a
partial indicator when history is truncated. Histories beyond the versioned
manifest limit use the same partial fallback. Original receipts stay local.

## Consequences

Absent peer data remains unknown. Legacy peers may omit additive fields.
Native report v1/v2 exchange is retired (#15272), and older payloads carrying
the retired cutover stamp are skipped (#15279). Local history and peer history
are reported as aggregates with provenance, without implying shared ledgers.
