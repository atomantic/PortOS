# Film render engine services

This directory owns the Blender and code-driven film render engine. The
script-driven Film editor uses work and draft services in
[Writers Room](../writersRoom/README.md). The take-filing hook bridges generator
results back to those drafts.

| Modules | Scope |
| --- | --- |
| `film.js`, `workspace.js`, `manifest.js`, `sources.js` | Film workspace and source management. |
| `driver.js`, `codeRender.js`, `codePage.js`, `py/` | Blender and code shot execution. |
| `jobs.js`, `queue.js`, `renderJob.js`, `renderIndex.js` | Render scheduling and results. |
| `pending.js`, `bootResume.js` | Saved preview and final batches, resumed after a restart for every owner. |
| `assemble.js`, `cuts.js`, `encode.js`, `song.js` | Cut assembly and encoding. |
| `bundleWorkspace.js`, `bundleWorkspaceSnapshot.js` | Workspace bundle handling. |
| `filmTakeHook.js` | File Image Gen and Video Gen takes into a Writers Room draft. |

Tests live alongside their modules.
