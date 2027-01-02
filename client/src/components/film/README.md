# Film editor components

The [Film page](../../pages/Film.jsx) hosts the script-driven Film suite.

| Modules | Scope |
| --- | --- |
| `FilmLibrary.jsx`, `FilmWorkspace.jsx`, `FilmShotInspector.jsx`, `filmDockLayout.js` | The film list, the editor workspace and the unified Shot Inspector panel. |
| `shell/FilmLibraryPage.jsx`, `shell/FilmImportNotices.jsx` | New-screenplay and import shell; import notices. |
| `shell/FilmDraftActions.jsx`, `shell/FilmProjectMenu.jsx` | Header (Save while unsaved, script/rehearse, Project, layout menu); the Project popover (rename, status, links; Version, Share with bundle export, and Open; delete once archived). |
| `shell/useFilmWorkSettings.js`, `undo/useFilmBodyEdits.js` | Poster and picture-style saves; script edits, which save the script with what was typed before them, and the page's one undo list for them, shot settings and 3D blocking. |
| `edits/useFilmTakeActions.js`, `edits/useFilmShotEdits.js`, `edits/useFilmRecovery.js` | The workspace's script edits: takes and notes of the open shot; split, merge, move, add, remove and coverage of shots; and the error toast that names a shot or opens it in Script. Add a new take or shot edit there, not in `FilmWorkspace.jsx`. |
| `undo/settingChanges.js`, `undo/blockingSplits.js` | The setting fields an edit changed, which its undo entry puts back; the 3D blocking of a moved cut, a new length, a split or a merge, made or taken back. |
| `undo/blockingChanges.js` | The shots and cast that a change of 3D blocking by hand changed, put back by its Undo. |
| `undo/cutChanges.js` | The same for an edit that moved a cut: a caption or glitch that changed since gets its times back, or keeps its film time. |
| `undo/settingLabels.js`, `undo/FilmUndoButtons.jsx` | What a settings change is called on Undo; the Undo and Redo buttons of the shot editor, the Film look panel, the Timeline toolbar and the tabs of one column. |
| `undo/useUnsavedSettings.js` | Settings of script edits that are not saved yet: taken back with a discarded script, moved to the new version by Keep both, and blocking held until the script is saved. |
| `FilmScriptEditor.jsx`, `FilmChapters.jsx` | Screenplay and chapter editing and cut export. |
| `FilmShotsPanel.jsx`, `FilmShotEditor.jsx`, `FilmShotPrompt.jsx`, `FilmStagePanel.jsx` | Shot list, takes, prompts and stage preview. |
| `apply/FilmApplySettings.jsx`, `apply/shotSettingGroups.js`, `FilmShotFilter.jsx`, `shotSettingLines.js` | Copy one shot's settings to others, and the list of fields that can be copied: a new finishing field goes there. The shot filter it shares with the Shots panel, and shot settings in words, shared with director reviews. |
| `apply/FilmCopyBlocking.jsx`, `apply/FilmShotChecklist.jsx` | Copy one shot's 3D blocking to others (the copy rules are `copyFilmPrevizShot` in `server/lib/film/filmPreviz.js`), and the list of shots with check boxes that both copy panels use. |
| `versions/FilmVersionList.jsx`, `versions/FilmVersionChanges.jsx`, `versions/filmVersionText.js` | The version list, the Project menu's changes since the parent version, and the stretches Play changes runs. |
| `compare/FilmCompareTransport.jsx` | Shared Film Compare clock, playback controls and timed clip panes. |
| `refine/FilmClipRefinement.jsx`, `refine/FilmReferenceTake.jsx`, `refine/FilmReferenceFrames.jsx` | Edit clip: edit one take, or borrow its motion through Runway Creative and compare the result across the cut. |
| `FilmStillRefine.jsx` | Change one still in words and preview the exact request. The form is `shotStudio/RefineForm.jsx`, shared with Music Video. |
| `FilmStillCheck.jsx` | Check one still against its prompt and references with the reviewer the director picks (`shotStudio/ReviewerPicker.jsx`). |
| `render/FilmShotInlineRender.jsx`, `render/FilmStillForm.jsx`, `render/FilmClipForm.jsx`, `render/filmReferences.js`, `render/useFilmShotJoins.js`, `render/FilmFrameLoop.jsx`, `render/useSavedText.js` | Render one still, end frame or clip from the shot with its own references, join it to the next shot by its frames, or loop its stills into a silent clip. The still and clip forms map the shot to `shotStudio/ShotFrameForm.jsx` and `shotStudio/ShotClipForm.jsx`, which Music Video renders too: add a new input there, not in one suite. |
| `FilmTakeExtend.jsx` | Extend a saved clip take from the shot editor, on a model that can; the form is Music Video's, from `shotStudio/`. |
| `FilmStartCheck.jsx` | On-demand comparison of each clip's first picture with its start still. |
| `FilmStillsBatch.jsx`, `FilmClipsBatch.jsx`, `FilmBatchQueue.jsx`, `FilmStoryboardPicks.jsx` | Batch shot generation and storyboard take selection. |
| `FilmSoundtrackPanel.jsx`, `FilmLookStudioPanel.jsx`, `FilmPrevizPanel.jsx` | Soundtrack, finishing and 3D blocking. |
| `soundtrack/FilmAudioSources.jsx`, `soundtrack/filmAudioSources.js`, `soundtrack/FilmTakes.jsx` | Source chooser for a cue, its role filter, and the takes a track keeps. |
| `soundtrack/FilmFollowShots.jsx`, `soundtrack/useFollowShots.js` | The Follow shots switch, its shots without sound, and the built file rehearsal plays. |
| `soundtrack/FilmVoiceRead.jsx`, `soundtrack/FilmCodeSource.jsx`, `soundtrack/FilmAudioCueGeneration.jsx` | Local voice reads, the code studio drawer and Runway Creative audio. |
| `soundtrack/VoiceLineList.jsx` | The script's spoken lines under Voice lines: when each starts, and Speak again. |
| `soundtrack/FilmElevenLabsRead.jsx`, `soundtrack/SpokenLine.jsx`, `soundtrack/FilmMusicModel.jsx`, `soundtrack/FilmSunoSource.jsx` | Other hosted and local sources: ElevenLabs reads, the shared line editor, music models and Suno. |
| `study/FilmSceneStudy.jsx`, `study/StudyFrames.jsx`, `study/studyFrames.js` | Scene Study from Shots or Development. Preview a single Grok or Runway render, inspect a gallery clip, and keep timecoded references without replacing takes. |
| `FilmDevelopmentPanel.jsx`, `development/FilmArtifactBrowser.jsx`, `useFilmDevelopment.js`, `filmDevelopmentAdapter.js` | Search and manage Film artifacts, removed entries and version history. |
| `CutEffectOverlay.jsx`, `filmEffectOptions.js`, `FilmReleaseLink.jsx`, `FilmSaveError.jsx` | Cut effect preview, Film's options for the shared effect controls, release link and save error notice. |
| `shotStudio/`, `musicVideo/shot/ShotTimeline*.jsx`, `videoEditor/` | Shared with Music Video: shot timing and preview, effect controls and the Timeline. See [shot and cut effects](../../../../docs/internal/film-implementation.md#shot-and-cut-effects) for where each effect is saved, previewed and rendered. |
| `FilmTakeShortfall.jsx`, `filmTakes.js`, `useFilmTakeShortfalls.js` | Take counts short of a shot and take list helpers. |
| `links/FilmShotSource.jsx` | The Code Animation shot a take was saved from, and its newer render. |
| `FilmPrevizView.jsx`, `useFilmPreviz.js`, `useFilmPrevizCatalog.js` | 3D blocking view and its state and catalog. |
| `FilmBlockingSave.jsx` | Saves the open shot's 3D blocking as a layout still or a rehearsal clip, with the next step for each. The server draws it (`server/services/writersRoom/film/blockingRender.js`). |
| `stage/useStageBlocking.js`, `stage/stageBlocking.js`, `stage/FilmOrbitBar.jsx` | Directing in the orbit view: what a drag of a person and **Use this view as the camera** save, why not now, and the bar under the view. The drag itself is `musicVideo/PrevizActorHandle.jsx`. |
| `useFilmFinishing.js`, `useFilmSoundtrack.js`, `useFilmPromptCast.js` | Finishing, soundtrack and prompt cast state. |
| `useDraftSlotSave.js`, `draftSlotMerge.js`, `useFilmWorkSync.js` | Draft slot saves, an unsaved edit on top of what another page saved, and work change events. |
| `useFilmShotLength.js` | The open shot's length edit: change the film's length, or let the next shot make up the difference. |
| `useFilmPlayback.js`, `useFilmShotJobs.js` | Preview clock and render job state. |

Shared screenplay helpers are exposed through [filmScript.js](../../lib/filmScript.js).
Tests live alongside their modules.
