# Release v11.1.0 - Studio Takeover

Released: 2026-12-26

## Highlights

- Build, import, and pose rigged humanoid avatars. Use them as cast in film previsualization or set up a 3D avatar for a voice call.
- Edit time ranges, audition loops, automate the mix, and route effects through stereo returns in the Music DAW.
- Keep the code behind Music Video shots in the project, fork it into versions, and render a take locally in Trusted local mode.

## Added

### Avatars and 3D

- Create rigged GLB avatars in Humanoid Avatars with a procedural editor, a realistic Meta Momentum Human Rig option, or the optional Blender MakeHuman backend.
- Import your exported MetaHuman GLB or FBX, pose humanoid rigs in the GLB viewer, and animate cast avatars in film previsualization.
- Follow guided 3D avatar setup in Voice Calls and use the assistant's audio to drive mouth movement.
- Try lighting setups in the GLB viewer with a docked Studio lighting inspector.

### Music, video, and film

- Select and edit time ranges, loop an audition from the ruler, and navigate the Music DAW timeline directly.
- Draw automation for tracks, buses, and the master, then mix with post-fader sends and stereo return buses.
- Slice samples interactively and play chops chromatically in Synth Sampler.
- Store shot source files and shared assets in a Music Video project, request an agent review of the source, and keep alternate versions for local rendering.
- Import animated GIFs as clip takes with their original frame timing and set separate horizontal and vertical margins for Music Video titles.
- Apply VHS color loss, tracking tears, and focus smears at cuts or on the timeline, or rewind the footage and catch up within a timed VHS effect.
- Ask an agent to design a Film Studio shot title from the shot's Text panel and preview the result on the shot.
- Try the beat-aware Music Video benchmark in Code Animation and HTML Pages.

### Media and local models

- Import a macOS Photos album into Media Collections with both photos and videos.
- Analyze missing prompts for a collection using a selected vision provider and model, with progress and a stop-after-current-item control.
- Expand the stored positive, negative, and segment prompts from render queue rows when those prompts are present.
- Configure additional local Splash instances with independent context and memory settings, select the models they actually serve, and reuse compatible Ollama GGUF files already on disk.
- Use a first-frame image with Sulphur Q4 and select native LTX 2.3 or 2.5 text encoders where supported.

## Changed

- The Music DAW header puts project and timeline controls in context, and open arrangements synchronize edits across views.
- Film Studio groups takes, camera, blocking, effects, text, look, and coverage into the Shot Inspector.
- World Builder keeps the film preview in place while you switch between scene and direction controls.
- Image Gen explains providers and links to setup, and Video Gen groups model, encoder, resolution, and timing with the core render settings.
- Media prompt analysis and refinement require an API or a supported restricted headless provider. World Builder asset pack export requires host-control access.
- Local model recommendations favor balanced quantizations that fit the available memory.
- Setup guidance uses the same readiness status across the dashboard and other first-run views, and tab strips keep their labels on narrow screens.
- Optional POST practice keeps return destinations and Learn handoffs, resumes interrupted runs within 24 hours, and saves partial progress during the first drill.
- POST makes untimed Training and Learn Cards easier to find, visualizes music theory cards, and groups drill settings into searchable tabs.
- Voice Studio lets you rename voices and saved output clips inline and offers expanded modulation controls.
- GitHub account settings accept human and bot logins under Trusted authors and treat those authors as trusted when triaging pull request and issue notifications.

## Fixed

- Keep the next Video Gen draft editable while an earlier job runs.
- Music Video shots set to generate from the start frame alone now omit automatic reference sheets on supported Gemini, Grok, fal, and Runway models.
- In Gemini media generation, distinguish newly generated video players from earlier players on sends and retries.
- Avoid extra held frames in Music Video reviews, preserve uploaded clip titles, and show the probed clip duration in history.
- Keep Music Video's review panel above other panels after reload and preserve unseen shot code when replacing or removing versions.
- Bound DAW bounce tails to audible routed audio, honor Stop during delay calibration, and keep the arrangement playhead out of the sticky track headers.
- Recover 3D views after WebGL context loss and show a capability message when WebGL is unavailable.
- Clarify Apps status and retry controls, reset DevTools filters, and make API Explorer tools searchable.
- Avoid showing an empty embeddings-model warning while models load, and report available macOS storage in line with Finder.
- Clear GitHub alerts for merged pull requests and closed issues or pull requests.

## Full Changelog

[Compare v11.0.0 to v11.1.0](https://github.com/atomantic/PortOS/compare/v11.0.0...v11.1.0)
