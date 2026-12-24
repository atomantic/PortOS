# PortOS Product Surface Map

PortOS manages applications, agent work, creative projects, and personal data
on your private network. Open the **⌘K command palette** in PortOS to find
current pages by name, or use [Voice Mode](./voice.md) to navigate.

## Operating Philosophy & Architecture Principles

PortOS stores records in local PostgreSQL. Agent and model calls follow an
operator action or configured automation. Federation connects your own
machines, and sensitive identity records stay machine-local. See the
[architecture guide](../ARCHITECTURE.md), [storage policy](../STORAGE.md), and
[privacy guide](./privacy-center.md).

## 1. Run and Manage Software (App Management & Dev Tools)

Use **Apps** to manage repositories and processes, inspect logs and worktrees,
and open issues and pull requests. **Dev Tools** groups process control,
operational history, integrations, and scripting. **System Resources** shows
host health, storage, and queues.

- [App setup and scaffolding](./app-wizard.md)
- [Process supervision](../PM2.md) and [Autofixer](./autofixer.md)
- [Browser control](./browser.md) and [Jira sprint management](./jira-sprint-manager.md)
- [HTTP APIs](../API.md) and [agent tool contract](../API_TOOL_CONTRACT.md)

## 2. Delegate Work to Agents (Chief of Staff & AI Delegation)

Use **Chief of Staff** to submit and schedule tasks, watch runs, and inspect
agent memory and outcomes. Review collects work that needs inspection. AI
settings let you configure harnesses, services, and tool permissions.

- [Chief of Staff](./chief-of-staff.md) and [Persistent Mind](./persistent-mind-continuous-play.md)
- [Providers and harnesses](../AI_PROVIDERS.md) and [fleet model hosting](./fleet-llm-host.md)
- [Tool context](./agent-context.md) and [prompt management](./prompt-manager.md)

## 3. Create Stories, Media, Music, and Games (Create Suite)

**Create** covers prose, branching fiction, series continuity, creative
catalogs, and production from storyboards through final renders. Use the
catalog for reusable characters, locations, and objects. Media workspaces
handle generation, editing, and animation. Music supports both generated
tracks and code-based composition. Use **Sprites** to create and export
animation atlases for your apps. Game tools also cover tabletop design.

- [Writers Room](./writers-room.md) and [catalog primitives](./catalog-primitives.md)
- [Video generation](./video-generation.md), [Prompt from Media](./prompt-from-media.md), and [Creative Director compositions](../HTML_COMPOSITIONS.md#creative-director-video-drafts)
- [Code Animation packages and films](./html-pages.md#code-animation-packages-and-films) and [HTML Pages](./html-pages.md)
- [Music Video](./music-video.md), [PortOS Synth](./portos-synth.md), and [music renderer benchmarks](./music-renderer-benchmarks.md)
- [Blender models](./blender-models.md)

**World Builder** opens each world on **Assets**. Name a world, then choose
**Add** under Cast, Objects or Places. Give the item a name and describe it,
drop or paste a picture, or choose a file. Press Enter to save and add the next
item. You can give a real size in meters or search for something you already
have. **Suggest cast, objects and places** proposes items from your description.
Each item and its pictures live in the catalog. Removing it from a world keeps
the original.

Choose **Make the model** to fill in the missing steps. PortOS draws a front
view from the picture or description, matches the side and back to it, then
makes depth and normal maps. The maps stay out of Media History and pickers.
If you gave no size, the reviewing AI estimates one. Blender builds the model
and checks the result. **Make all models** works through eligible items, two at
a time. Leave an item out under **More**. Work continues when you close the
page. After a stop, error or restart, choose **Make the model** again to
continue from the saved steps. **Activity** shows what happened.

Open an item to compare its views and model, replace or redraw a view, correct
the size and read the check's suggestions. To change a finished model, say what
should be different under **What should change?** The modeler edits the model
there is, sees pictures of it before and after, and keeps the rest, movement
included. The model you have stays in use until the changed one is ready. A
model that passed the build can go into a scene even with suggestions. **More**
also lets you make a new model from the pictures, reuse a published one or add
movement with **Make it move**. A person learns to walk, sit, reach and carry.
An animal without hands gets its own way of moving, and any item can have
actions of its own, such as talk. Create › 3D lists the worlds using a model.

**Scene** brings the models together in a Code Animation film. Say where things
should be and choose **Arrange the scene**, then say what should happen and
choose **Animate**. Things can lie, lean or stand upside down, and cast can lie
down and get up. After each step PortOS renders the scene, checks the pictures
and corrects what it can. **Use the suggestions** puts what is left into the
field for the next try. **Change times or remove parts** edits what happens by
hand and at once, to put a movement on a beat of the music. A script does the
same with `PUT /api/world-builder/projects/:id/scene/beats`.

The film follows what happens by itself: it opens wide, stays with whoever does
something and closes in on whoever talks. **Camera and light** lists those shots
to change, takes a description too, and has the light and lamps. A shot of
someone or something finds a side with a clear view, stays on it while they
move, and fills the frame whatever their size. Outdoors, a shot from afar shows
the whole place up to the horizon. **Make a preview** renders the
film and plays it on the Scene page. **Make the final video** renders it in full
size as one video to download. Media History keeps it too, so a shot of a music
video can use it. The film's own page adds sound. Share an asset pack ZIP
(`world-manifest.json` and GLBs), a film bundle or a Music Video.

A scene is a room, or it is **Outdoors**: open sky, and land that carries on the
edge of the place model out to the horizon. The first arrangement decides from
your pictures, and you can switch it. In both, everything stands on the floor
or ground of the place model, however high that is where it stands.

In **Settings**, link a universe or mood board to copy its style and choose how
to make pictures. Local depth still needs an image service for views and
normal maps. **Who does the work** shows the AI assigned to each job.
A world can use your previous choice, the active provider or individual
assignments. If a job has no suitable AI, choose one before starting.

[`scripts/world-builder-room-acceptance.js`](../../scripts/world-builder-room-acceptance.js)
checks the Blender side against a real Blender in Trusted local mode. Pass
`--executable` and `--out` (a new directory). Fixture models stand in for the
agents' work. A reader walks to a bookcase, carries a book to the desk, reads it
and puts it down, and the scene renders as laid out, directed, and outdoors on a
hill. It writes an `evidence.json` verdict that checks the book in the hand
across every cut, in sequence and with the next shot rendered on its own, and
that everyone stands on the ground.

The dashboard's **Continue** card opens on the project you worked on last: a
large picture, its name, and a **Continue** button that returns to the stage,
shot or tab this browser had open. "Last" means the most recently opened project
in the sidebar's Recent list, or the newest update when none is there.

Up to eight more projects follow as tiles, newest first, with pinned Brain
threads leading. One kind takes at most three of them while others have projects
to show; pinned projects are never held back. **Show all** lists everything
without that limit, up to 100 of a kind. The projects come from Music Video, Film, Creative Director, the
Pipeline, Code Animation, Story Builder, Storyboards, Mood Boards and the DAW,
and a change saved anywhere shows up without a reload. A tile shows its thread's
next step when it has one. **Waiting on you** marks a project that needs you (a
run awaiting approval, a paused project, an overdue thread) and does not move
it. If a suite fails to load, the card names it with one **Retry** and still
shows the others.

The card leads the built-in **Everything** and **Studio** layouts, and the layout
editor can add it to any other.

### Procedural Three.js

In **Create → Three.js Models**, choose a primary gallery image and an
image-capable provider. Add up to five reference views, inspect the assembly,
and refine or export the `THREE.Group` factory. Clear the reference list
explicitly to remove it during refinement. Drive the exported animation player
with `update(deltaSeconds)` in the host render loop. For neural meshes, check
platform support in the [3D runtime profiles](../internal/RUNTIME_LOCKS.md#native-3d-profiles).

### Local image model setup

In **Create → Media Gen**, select **Image**, then **Local**, choose the model,
and follow the runtime panel's install or repair actions.

| Model | Setup | Supported inputs |
| --- | --- | --- |
| FLUX.3 Klein | Install or repair its dedicated runtime. Requires Apple Silicon, macOS 14+, `uv`, and 32 GB unified memory. Q4, Q6, and Q8 checkpoints download separately. Review the [weight license](https://huggingface.co/black-forest-labs/flux-3-image-klein/blob/main/LICENSE.md). | Text and up to ten edit references. Federated edits allow up to eight. |
| MOSS Image SFT Preview | Install the Swift runtime, then download or repair the 27.2 GB weights. Requires arm64 macOS 26+, Swift 6.3+, Apple's Metal compiler, and 48 GiB unified memory. Allow 10 GiB of build space in addition to the weights. | Text with optional negative prompts, up to 4,096 prompt tokens including the template. |
| Qwen-Image 2.1 | Install or repair the shared FLUX.2 image runtime. Weights load on demand. Review the [model terms](https://huggingface.co/Qwen/Qwen-Image-2.1). | Text, an optional Init Image, and up to ten image inputs total. Prompt for an alpha channel when you want transparent PNG output. |

For hosted video, see [Runway Creative workspace credits](../RUNWAY_MODELS.md#runway-creative-workspace-credits).

## 4. Personal Knowledge, Life Modeling, Identity, & Health

Use **Brain** to capture, file, and revisit notes and sources. The Activity
Timeline, Tribe, and Calendar organize personal activity and relationships.
Digital Twin models your profile and supports reflection and legacy exports.
Privacy Center tracks sensitive records and exposure. MeatSpace tracks
health and biomarkers and can export a clinician summary.

- [Brain](./brain-system.md), [Digital Twin](./digital-twin.md), and [Privacy Center](./privacy-center.md)
- [Goals](../GOALS_OPERATIONAL.md) and [machine-local privacy records](../decisions/2026-08-08-privacy-records-machine-local.md)

## 5. Brain Training (POST, Power On Self Test)

Open **Brain Training** for daily drills or build a custom plan. The drill library
covers memory, mental math, Morse code, rhetoric, wordplay, and executive
control. Use Progress to review accuracy, speed, and session history.
See the [POST guide](./post.md).

## 6. Communications, Voice, Social, & Spatial UI

Use **Comms** to connect accounts, read synced email and chat, browse iMessage
and Signal, and review drafts before sending. Activity Timeline and Tribe
provide views of imported activity. Calendar supports synced schedules and
views from a day through a lifetime. Voice Mode supports hands-free operation,
and Eidoverse provides a private spatial workspace.

- [Message security](./messages-security.md) and [Google Workspace access](./google-workspace-access.md)
- [Voice Mode](./voice.md) and [Eidoverse](./eidoverse.md)
- [Stacker News](./stacker-news.md)

## 7. System Infrastructure, Local Models, & Federation

Use **Models** to install local runtimes, manage weights and embeddings,
compare performance, and configure decision classifiers. **Instances** and
sharing settings connect peers. **Settings** and **Data** cover credentials,
software, security, backups, and record maintenance.

- [Local runtimes](./local-llm-runtimes.md), [model comparison](../MODEL-COMPARISON.md), and [decision classifier setup](../JEV_SETUP.md)
- [Federated media](../FEDERATED_MEDIA_PROVIDERS.md) and [federated usage metrics](../decisions/2026-09-01-federated-usage-metrics.md)
- [Setup](../SETUP.md), [containment](../CONTAINMENT.md), and [API security](../API.md#security-model)
- [Backup and restore](../BACKUP.md) and [data maintenance](../DATA_MAINTENANCE.md)
