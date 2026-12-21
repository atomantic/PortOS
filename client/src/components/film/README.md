# Film editor components

The [Film page](../../pages/Film.jsx) hosts the script-driven Film suite.

| Modules | Scope |
| --- | --- |
| `FilmLibrary.jsx`, `FilmWorkspace.jsx`, `filmDockLayout.js` | The film list and the editor workspace. |
| `shell/FilmLibraryPage.jsx`, `shell/FilmProjectMenu.jsx`, `shell/FilmBundleMenu.jsx`, `shell/FilmImportNotices.jsx` | New-screenplay and import shell; header Project popover (rename, status, versions, delete once archived), bundle export and import notices. |
| `FilmScriptEditor.jsx`, `FilmChapters.jsx` | Screenplay and chapter editing and cut export. |
| `FilmShotsPanel.jsx`, `FilmShotEditor.jsx`, `FilmShotPrompt.jsx`, `FilmStagePanel.jsx` | Shot list, takes, prompts and stage preview. |
| `FilmStillsBatch.jsx`, `FilmClipsBatch.jsx`, `FilmBatchQueue.jsx`, `FilmStoryboardPicks.jsx` | Batch shot generation and storyboard take selection. |
| `FilmSoundtrackPanel.jsx`, `FilmLookStudioPanel.jsx`, `FilmPrevizPanel.jsx` | Soundtrack, finishing and 3D blocking. |
| `FilmDevelopmentPanel.jsx`, `useFilmDevelopment.js`, `filmDevelopmentAdapter.js` | Development artifact library. |
| `CutEffectOverlay.jsx`, `FilmReleaseLink.jsx`, `FilmSaveError.jsx` | Cut effect preview, release link and save error notice. |
| `FilmTakeShortfall.jsx`, `filmTakes.js`, `useFilmTakeShortfalls.js` | Take counts short of a shot and take list helpers. |
| `FilmPrevizView.jsx`, `useFilmPreviz.js`, `useFilmPrevizCatalog.js` | 3D blocking view and its state and catalog. |
| `useFilmFinishing.js`, `useFilmSoundtrack.js`, `useFilmPromptCast.js` | Finishing, soundtrack and prompt cast state. |
| `useDraftSlotSave.js`, `useFilmWorkSync.js` | Draft slot saves and work change events. |
| `useFilmPlayback.js`, `useFilmShotJobs.js` | Preview clock and render job state. |

Shared screenplay helpers are exposed through [filmScript.js](../../lib/filmScript.js).
Tests live alongside their modules.
