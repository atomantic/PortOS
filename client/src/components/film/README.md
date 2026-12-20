# Film editor components

The [Film page](../../pages/Film.jsx) hosts the script-driven Film suite.

| Modules | Scope |
| --- | --- |
| `FilmLibrary.jsx`, `FilmBoard.jsx`, `filmDockLayout.js` | Work library and editor workspace. |
| `FilmScriptEditor.jsx`, `FilmChapters.jsx` | Screenplay and chapter editing and cut export. |
| `FilmShotsPanel.jsx`, `FilmShotEditor.jsx`, `FilmShotPrompt.jsx`, `FilmStagePanel.jsx` | Shot list, takes, prompts and stage preview. |
| `FilmStillsBatch.jsx`, `FilmClipsBatch.jsx`, `FilmBatchQueue.jsx`, `FilmStoryboardPicks.jsx` | Batch shot generation and storyboard take selection. |
| `FilmSoundtrackPanel.jsx`, `FilmLookStudioPanel.jsx`, `FilmPrevizPanel.jsx` | Soundtrack, finishing and 3D blocking. |
| `FilmDevelopmentPanel.jsx`, `useFilmDevelopment.js` | Development artifact library. |
| `useDraftSlotSave.js`, `useFilmWorkSync.js` | Draft slot saves and work change events. |
| `useFilmPlayback.js`, `useFilmShotJobs.js` | Preview clock and render job state. |

Shared screenplay helpers are exposed through [filmScript.js](../../lib/filmScript.js).
Tests live alongside their modules.
