# Release v2.139.0 - Tactical Otter

Released: 2026-12-04

## Highlights

- Chief of Staff gains a dedicated Dashboard landing page with a Today panel, a side call rail, and content-sized cards, while Process supervision moves to System Resources.
- Local LLM tooling updates managed Splash to 1.7.6, adds multi-pass coding trials and cold side-by-side benchmarks, curates task-based model recommendations, and refreshes Performance results for easier reading.
- Media creation connects Runway Creative, adds edge-drag audio trimming and one-click instrumental mode in Music Video, and expands single-Pin Mood Board imports.

## Added

- Chief of Staff now opens on a dedicated Dashboard landing page with a Today panel, a call rail, and responsive cards, replacing the old Health tab and moving the Process supervisor to System Resources.
- Scheduled Chief of Staff tasks can now be unparked, and failure parks are investigated automatically.
- Ask turns are now recorded in Usage, and Review Center lets you acknowledge notifications without running their source actions.
- Media tools now connect Runway Creative and index it in navigation search.
- Music Video adds edge-drag trimming for timeline audio layers and a one-click "No lyrics (instrumental)" option on the Lyrics step.
- Local LLM adds curated model recommendations by task, multi-pass coding trials (1, 3, or 5 passes with per-fixture pass rates), and cold side-by-side benchmarks on long code answers with run-to-run spread.
- Managed Splash updates to 1.7.6, serves a chosen reviewed model, and defaults context length to a memory-scaled recommendation instead of a fixed 64K.

## Changed

- Performance results rows and tabs use a clearer, more readable layout.
- Settings > Software uses a responsive multi-column layout on desktop.
- Chief of Staff tasks now include the Digital Twin only when they opt in, and superseded held checkouts are backed up and retired cleanly.
- Music Video Cast & Sets follows the director's current image tools over stored routes, and the Look step treats unlinked catalog subjects as optional.
- Media queue restarts deliver failed jobs through the completion hook path and hold queued GPU jobs while another workload claims the accelerator.
- Brain excludes archived records from header counts, digests, reviews, and On This Day, and Add to collection uses a summary view with a load-error state.

## Fixed

- Hardened request Host validation, local-only and cross-site guards on the Eidoverse proxy, multipart upload bounds, and path canonicalization across proxy and router boundaries.
- Scrubbed host home paths from Gmail MBOX import errors, sanitized URLs during Chrome browser history imports, and routed CLI vision reviews through the tool-free hub.
- Cascaded timeline event erasure into observed Digital Twin evidence and tribe touchpoints, and bounded extracted memories for federation sync.
- Fixed Mood Board single-Pin imports when closeups render inside the related-pin grid, and preserved Music Video publish-kit frames and track patches under write locks.
- Fixed Share bucket deletion cleanup, unreadable bucket surfacing, and automatic inbox draining when switching a bucket to auto-merge.
- Fixed macOS backup restore type conflicts, directory subtree recopying, and manifest traversal bounds, plus Browser Back scroll restoration and accessibility across app and Jira configuration panels.

## Full Changelog

[Compare v2.138.0 and v2.139.0](https://github.com/atomantic/PortOS/compare/v2.138.0...v2.139.0)
