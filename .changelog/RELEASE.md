# Release v2.138.0 - Vivid Lynx

Released: 2026-12-03

## Highlights

- Generate images with Gemini Web using your shared browser session, and refine music video clips with Kling O3 Pro video-to-video editing and start/end frame handoffs.
- Back up faster and save disk space by sharing unchanged files and checksums across snapshots, with resumable snapshot deletion and interrupted-snapshot recovery.
- Navigate the app more smoothly with restored scroll positions on browser Back/Forward, clearer sidebar route announcements, and more resilient realtime connections.

## Added

- Image generation now supports a Gemini Web browser backend that shares authenticated browser sessions across media tools.
- Video generation now supports start and end frames and keeps the Gemini Omni tab open across runs.
- Music Video clip refinement adds Kling O3 Pro video-to-video editing, end-frame import, and next-shot handoff.
- Backups now share unchanged snapshot files and checksums across runs to reduce disk usage and copy time.

## Changed

- Backups link unchanged snapshot files before pausing writes and index snapshot summaries for faster lookups.
- POST history endpoints load history once per request and bound fan-out reads for snappier responses.
- Chief of Staff completes scheduled releases through their pull requests and wakes parked swarms when a pull request needs action or required checks settle.
- Headed Chrome supervision on macOS waits through a 30-second grace period during system reboots before relaunching the browser.

## Fixed

- Backups recover interrupted snapshots and their writers, reconcile read-only staging directories, tolerate files vanishing during live copies, verify snapshot paths and destination ownership, pass full context when pruning failed snapshots, and support resumable snapshot deletion.
- Browser navigation restores scroll positions on Back and Forward, recovers blocked history traversals, and improves sidebar navigation and route announcements.
- Realtime sockets keep a single namespace handshake in flight, enforce heartbeat deadlines, and bound send queues and input sizes.
- Windows git helper settles compiler timeouts before starting inline compilation, and superseded checkouts with uncommitted changes are retained and reported.

## Full Changelog

[Compare v2.137.0 and v2.138.0](https://github.com/atomantic/PortOS/compare/v2.137.0...v2.138.0)
