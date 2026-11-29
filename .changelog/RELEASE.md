# Release v2.133.0 - Sovereign Heron

Released: 2026-11-29

## Highlights

- **Video & Music Video Studio**: Erase unwanted objects with the new Video Object Eraser / Inpaint tool, upscale low-resolution clips inline, build Making Of posts with per-part media pickers and Fill X drafts, render unlisted festival variants, and finish Creative Director videos with CRT transitions, animated Canvas compositions, and shared local voice-over.
- **Voice & Transceiver**: Switch across a 6-channel avatar strip on a streamlined transceiver handset, auto-preload the local LLM, control theme and transceiver settings by voice, and enjoy cleaner barge-in interruption backed by audible playback reference.
- **Leaner Sovereign Core**: Replaced third-party routing, 3D scene host, icon, PDF export, SVG mark, and YAML libraries with owned, built-in implementations for lighter dependencies and consistent rendering.
- **Apps, Ask & Privacy**: View the quality chart and every category score above the fold, brief Ask and creative prompts with Digital Twin context, receive new YouTube comment notifications, and manage household subjects with tighter OAuth and backup isolation.

## Added

- Added the Video Object Eraser / Inpaint tool supporting fal VOID and Bria video cleanup.
- Added an inline Upscale clip button to low-resolution clip warnings in Music Video projects.
- Added Making Of capture tools, a post-publish management page, a per-part media picker, Fill X draft generation with closing published X video links, and collapsible post cards.
- Added festival variant renders with unlisted YouTube publishing for Music Video projects.
- Added CRT finishing effects, power transitions, an animated Canvas composition lens, reusable vector marks, composition director notes, shared local voice-over, target lengths, and scheduled autopilot review authority for Creative Director and Music Video workflows.
- Added launch video tone families, source-grounded scene audits, rendered text audits, and cut/seek determinism proofs.
- Added a 6-channel avatar strip, functional transceiver telemetry, auto-preloaded local LLM, theme and transceiver voice controls, and audible playback reference for Realtime Voice speech detection.
- Added Digital Twin context briefing for Ask and creative prompts.
- Added notifications for new YouTube video comments.
- Added household subject editing and removal-only change declarations in Privacy settings.
- Added above-the-fold quality chart and category score summaries on the Apps page.

## Changed

- Replaced third-party client routing, React Three Fiber 3D scene hosting, Lucide icon rendering, PDF generation, SVG mark parsing, and YAML loading with owned, dependency-free implementations.
- Streamlined the voice transceiver handset layout and improved Voice Call contrast, focus indicators, and toggle accessibility.
- Updated Music Video shot merging to preserve both shots' take histories.
- Restored legacy CUDA LTX video generation and trimmed unused CUDA training and inference dependencies across ACE-Step, AudioLDM2, and LTX-2.5.

## Fixed

- Fixed Realtime Voice interruption timing so earlier replies stop cleanly and wait briefly for browser playback cut reports, and skipped avatar idle frames when the worker is offline.
- Fixed Music Video production review retries to reuse rendered clips, enabled local production review, compiled missing Autopilot medium plans, and parked autonomous runs cleanly during Cast & Sets vision outages.
- Fixed PDF colophon wrapping inside page margins for comic and volume exports.
- Fixed Google OAuth credential serialization and disconnect races, Beeper OAuth caching, and backup/personal file restrictions.
- Fixed iMessage conversation switching, pending destructive operation tracking, contact imports, and Wiki Graph/Browse error states.
- Fixed Ask headless provider argument handling, Persistent Mind ownership checks, AI assignment preservation, and Digital Twin context token bounds.

## Full Changelog

**Full Diff**: https://github.com/atomantic/PortOS/compare/v2.132.0...v2.133.0
