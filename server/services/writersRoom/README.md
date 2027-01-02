# Writers Room services

Writers Room owns works and draft versions, including the screenplay, shot
takes and per-draft slots of the script-driven Film suite. The separate
[Film render engine](../film/README.md) owns Blender and code-driven rendering.

| Modules | Scope |
| --- | --- |
| `local.js`, `store.js` | Work and draft storage, writes and versioning. |
| `sync.js`, `syncLogic.js`, `syncedReview.js` | Work synchronization and review. |
| `workCast.js`, `places.js`, `objects.js` | Work-linked characters, locations and objects. |
| `draftIngredients.js` | Which linked Catalog ingredients a draft's text names. |
| `filmDevelopment.js`, `filmDevelopmentStore.js` | Film development artifact library. |
| `filmStills.js`, `filmClips.js`, `filmShotJobs.js` | Shot render batches and job controls. |
| `filmVoiceLines.js` | Dialogue stem rendering. |
| `film/takeHook.js` | File Image Gen and Video Gen takes into a draft. |
| `film/shotEdits.js` | Make a list of cut edits in the active version, in one save. |
| `filmTitle/` | Agent-designed shot titles: the request, the check in an isolated browser, and runs. |
| `filmChapterCut.js`, `filmOtioExport.js` | Editable timeline handoff and export. |
| `filmBundle*.js`, `filmTakeUsage.js` | Film bundle portability and take references. |
| `sceneImageUsage.js` | Storyboard scene pictures held in analysis files. |
| `filmSceneStudyUsage.js` | Scene Study clips and frames named in Development libraries. |

Tests live alongside their modules. See the [Film implementation map](../../../docs/internal/film-implementation.md)
for the draft and rendering contracts.
