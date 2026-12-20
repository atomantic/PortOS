# Music Video services

Service tests live alongside the modules they cover. The top level holds shared
services and workflows that span multiple production stages.

| Directory | Scope |
| --- | --- |
| `__fixtures__/` | Shared test assets for render and grading fixtures. |
| `__snapshots__/` | Vitest snapshots for scene field behavior. |
| `audioLayerEdits/` | Timeline audio layer split, duplicate, voice isolation and stored-file release. |
| `autonomous/` | Autonomous production runs, stage dispatch, and run state. |
| `blender/` | Blender film sources, board synchronization, and render integration. |
| `bundles/` | Project bundle export and import. |
| `cast/` | Cast and set planning, image generation and edits, review, and approval. |
| `composition/` | Composition documents, code-rendered frames, document render, preview playback and generated canvas and three.js playback. |
| `documentTemplates/` | Composition templates and their shared rendering and layout code. |
| `lyrics/` | Lyric alignment, verification, transcription, and timed playback and overlays. |
| `production/` | Production dispatch, pilot renders, media pool, review records, and automatic and orchestrator review. |
| `projects/` | Project storage, record updates, cards, board and film actions, audio and MIDI, and the project job runner. |
| `publish/` | Sharing and publishing integrations. |
| `render/` | Film, excerpt and final renders, shot segment and film-look caches, render pool and spend. |
| `shots/` | Shot plans and sheet proposals, references, clip edits, and cached render segments. |
| `titleCardFonts/` | Fonts bundled for title card rendering. |

The OpenTimelineIO builder (`buildOtioTimeline`) lives in `server/lib/video/otioExport.js` and is shared with the Film editable-timeline export. `otioPackage.js` supplies the Music Video name and song-master audio track.
