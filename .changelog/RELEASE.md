# Release v2.134.0 - Nimble Griffin

Released: 2026-11-30

## Highlights

- **Faster, Safer LTX-2.5 Video Generation**: Switched LTX-2.5 MLX DiT compute to float16 for faster Apple Silicon rendering, moved to the upstream LTX-2.5 runtime and weights, and added Hugging Face token/license checks, payload scanning, and resumable verified downloads.
- **Music Video & Video Studio Controls**: Cancel in-flight clip renders (including busy provider waits) directly from the shot header, accept production pilots manually even when marked for revision, and refine clip takes with Gemini and Seedance.
- **Voice Call & UI Polish**: Manage Voice Call avatar references and gallery edits, view pending software updates in Notifications, and enjoy compact headers in Media Gen and Power On Self Test.
- **Provider & Review Safeguards**: Warn on personal Antigravity sign-ins that carry ToS risk for automated reviews, and add a per-provider "never use for code review" switch.

## Added

- Added Hugging Face token and license verification before downloading gated video models, along with security scanning for hidden payloads and poisoned chat templates.
- Added resumable, verified pinned model downloads with server-owned cancellation and reattached progress visibility.
- Added shot-header cancellation for in-flight Music Video clip renders, including busy provider resend waits.
- Added manual acceptance for Autopilot production pilots marked for revision, preserving pilot video, status, and acceptance across reloads.
- Added Gemini and Seedance clip take refinement in Music Video.
- Added Voice Call avatar references and gallery editing.
- Added pending software update surfacing in Notifications.
- Added a per-provider "never use for code review" switch and personal Antigravity sign-in ToS risk notices in the reviewer picker.

## Changed

- Switched LTX-2.5 DiT compute on Apple Silicon to float16 and migrated the LTX-2.5 MLX runtime and q8 weights to upstream.
- Offered LTX-2.3 and FastMetal only when already installed, shifting the default Apple Silicon video model to LTX-2.5.
- Updated the Antigravity fallback catalog with Gemini 4 Carbon and Orchestrator models.
- Compacted the Media Gen video header and Power On Self Test header.

## Fixed

- Fixed LTX-2.5 Fast renders requesting unsupported TeaCache, unusable audio queueing before local video renders, missing audio end times when only one start time is reported, and memory-hold wait/cancel handling.
- Fixed Music Video production runs re-rendering clips from stale plates, revised sections stalling after diverted plate repairs, and Gemini video retries opening new chats instead of retrying.
- Fixed Code Animation export seeks stalling when the hidden render tab does not fire animation frames.
- Fixed stale video runtime currency verdict caching and unreadable virtual environment state handling.
- Updated `sharp` to 0.35.6 in the server.

## Full Changelog

**Full Diff**: https://github.com/atomantic/PortOS/compare/v2.133.0...v2.134.0
