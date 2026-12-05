# Music Video services

Service tests live alongside the modules they cover. The top level holds shared
services and workflows that span multiple production stages. Modules imported
directly by `render.js`, `excerptRender.js`, or `blender/` keep their top-level
paths while rendering work in #21784 is in progress.

| Directory | Scope |
| --- | --- |
| `__fixtures__/` | Shared test assets for render and grading fixtures. |
| `__snapshots__/` | Vitest snapshots for scene field behavior. |
| `autonomous/` | Autonomous production runs, stage dispatch, and run state. |
| `blender/` | Blender film sources, board synchronization, and render integration. |
| `cast/` | Cast and set planning, image generation and edits, review, and approval. |
| `documentTemplates/` | Composition templates and their shared rendering and layout code. |
| `lyrics/` | Lyric alignment, verification, transcription, and timed playback and overlays. |
| `production/` | Production dispatch, pilot renders, media pool, and review records. |
| `projects/` | Project storage, record updates, cards, board and film actions, audio and MIDI, and project jobs. |
| `publish/` | Sharing and publishing integrations. |
| `shots/` | Shot plans and sheet proposals, references, clip edits, and cached render segments. |
| `titleCardFonts/` | Fonts bundled for title card rendering. |
