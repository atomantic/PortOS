# Release v11.0.0 - Lights, Camera, World

Released: 2026-12-25

## ⚠️ Before you update

- **Chief of Staff Weekly Digest is retired.** The Weekly Digest moved to its own tab in v10.0.0. This release removes the tab and its API. Saved digests stay on disk and can be deleted from **Data Manager → Retired feature data**.
- **FableLoom removes Hold rotation.** Hold loops always play in order. The saved setting remains in story records, sync and exports for older installs and players.
- **Music video commissions remove Image backend and Local image model.** Existing commissions still open and run. Saving one in v11 drops both settings. When creating a music video commission through the API, omit `generation.imageMode` and `generation.imageModelId` to avoid an HTTP 400 response.
- **The `PORTOS_TORCH_CUDA_INDEX` setting is retired.** The CUDA installer ignores it and uses the cu126 index. Existing installs need no action.
- **Some API reads now require operator access.** DAW reads, outbound model and LoRA searches, model variant lookups, FaceTime software status and provider credential-pool details return HTTP 403 to callers without host control. Use an authorized operator session for these operations.
- To keep using the Weekly Digest or retain the old settings, stay on v10.0.0. If you use **Update from Fork As-Is**, keep the fork's update branch at v10.0.0.

## Highlights

- **World Builder makes films from your scenes.** Arrange the cast, block action, set cameras and lights, then render a preview or download the finished video from the Scene page.
- **Voice Studio brings design, editing and casting into one dockable workspace.** Edit recorded or generated samples and recall saved direction while switching between your voices.
- **Timeline and Media History make it easier to find and work with footage.** Audition clips in the library, drag overlays and audio tracks in the Timeline, and select ranges to organize or share media together.
- **Digital Twin makes its assessments easier to inspect.** Open past test runs to read each verdict and its reason, ask a model to score Twin Confidence, and inspect or download Time Capsule contents.

## Added

- World Builder can create cast, objects and places from one page, revise a finished model from written direction, and adjust action timing by hand.
- Scene films can cut to the action automatically and use wide and cast-following shots.
- Film Editor supports editable credits, animated shot text and shot-length changes in the shot editor.
- Apple Silicon users can opt into Sulphur 2 Distilled Q4 for local text-to-video generation.
- Media History shows when items were created and lets you jump to a date. Timeline adds a time ruler and can filter its library by collection.
- Goals lets you edit to-dos, abandon a goal, and set activity frequency and time-block placement.
- POST adds math milestones, optional benchmark scheduling and a way to resume drills from the launcher.

## Changed

- **Start a Story** is easier to find in the Create navigation, and Digital Twin groups its tabs and moves longevity settings into Goals.
- First-run Dashboard missions follow the active layout and its widgets.
- Feature agents can pull the latest changes before a run and can run continuously with a delay between runs.
- Music Video shows a price before starting paid frame batches or retrying failed renders.
- You can turn off single-character shortcuts. Dock, timeline and graph controls have additional keyboard support, and shared video players support captions when available.

## Fixed

- Retrying hosted renders in the supported Film, Music Video, FableLoom and Creative Commission workflows recovers a previously submitted clip when the provider still has it.
- A waiting PortOS automatic update names the work holding it up.
- FableLoom refreshes structure and readiness checks after story edits, explains when a live scene takes no answer, and accepts typed answers in older stories.
- Media History and Timeline preserve more of your scroll position, selection and keyboard focus while moving between lists, collections, viewers and editors.
- Hiding media offers Undo, and failed image notes and edited prompts can be recovered from the viewer.
- Digital Twin and Goals protect unsaved edits and keep newer material when synced records change.
- Re-rendering a music video replaces superseded final videos and composites. The cleanup list reflects when you star or reject media.

## Removed

- The Chief of Staff Weekly Digest tab and API. Saved digests remain available for cleanup in Data Manager.
- FableLoom's Hold rotation setting. Hold loops play in order.
- The Image backend and Local image model options from music video commissions, including from API requests that create one.
- The `PORTOS_TORCH_CUDA_INDEX` override. The installer uses cu126.

## Full Changelog

[Compare v10.0.0 and v11.0.0](https://github.com/atomantic/PortOS/compare/v10.0.0...v11.0.0)
