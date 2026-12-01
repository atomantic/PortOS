# Release v2.135.0 - Lucid Pegasus

Released: 2026-12-01

## Highlights

- **Interactive Knowledge & Brain Upgrades**: Turned Wiki into an interactive knowledge workbench, made the life timeline interactive, added automatic watches on saved Brain sources, upgraded Ask Yourself conversations with provider selection and early stop, attached source cards to Voice Call answers, and added inline action forms and expanded search to the command palette.
- **Music Video & Media Studio Exports**: Export animated GIFs from PortOS clips, export editable music-video cuts as OpenTimelineIO packages, audition takes against the same song and cut, preview shot editor greybox motion guides, and generate music with the Gemini app's Create music tool.
- **Guided Setup, Coding Trials & Backup Rehearsals**: Added an initial and post-update guided setup walkthrough for local coding, Voice, and media options, introduced patch-scored local coding trials, added machine-local GPU quiet hours for media renders, and added isolated PostgreSQL snapshot restore rehearsals.
- **CoS Skills & Operator Ledger**: Teach app-scoped skills from completed Chief of Staff runs and review the operator ledger directly in Action History.

## Added

- Added animated GIF export for PortOS clips with preserved display aspect ratios.
- Added editable music-video cut exports as OpenTimelineIO packages, take auditioning against the same song and cut, and greybox motion guide previews in the shot editor.
- Added music generation via the Gemini app's Create music tool.
- Added an interactive Wiki knowledge workbench, an interactive life timeline, and saved Brain source watches for matching changes.
- Added inline action forms, results, and expanded search with repaired Brain links in the command palette.
- Added source cards to Voice Call answers and upgraded Ask Yourself conversations with shared provider selection and early Stop support.
- Added an initial and post-update setup guide covering local coding, Voice, and media options.
- Added patch-scored local coding trials, machine-local GPU quiet hours for media renders, app-scoped skill teaching from completed CoS runs, isolated PostgreSQL snapshot restore rehearsals, and an operator ledger view in Action History.

## Changed

- Replaced the third-party Vite React plugin with an owned React plugin implementation and updated Antigravity headless FAQ documentation.
- Shared local image-model input rules and capability checks across Mac and peer render nodes.
- Kept the Creative Director music bed and automatic selectors from picking the hosted Gemini music engine without explicit choice.

## Fixed

- Fixed interrupted music-video cover image requests, take audition edit out-points, editable-cut job reconnection across export panels, concurrent photo checks during OTIO preflight, and stale layout previews on motion guides.
- Fixed GPU quiet hours persistence, weekly schedules, load failure announcements, and provider timezone exports.
- Fixed Voice source card alignment, Brain watched-feed redirects and orphaned watch retirement, timeline search refresh after history updates, and Ask Yourself memory routes and Stop reconciliation.
- Fixed background npm probes writing debug log files, test writes against a live environment file, and symlinked data directory anchoring.
- Fixed claim checkout retirement on retries, peer render prerequisite gating, skill history restoration on activation failure, and snapshot restore rehearsal Docker proxy exclusions.

## Full Changelog

**Full Diff**: https://github.com/atomantic/PortOS/compare/v2.134.0...v2.135.0
