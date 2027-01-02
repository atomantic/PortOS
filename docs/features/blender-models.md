# Blender Models

Open **Create → 3D**, then **New Blender model**. A model is a local Python workspace that Blender builds into a reusable GLB. Builds need the operator-checked Blender in **Trusted local** mode under **Code Animation → Production → Blender setup**. The script runs with host privileges. Use source you trust. PortOS requires operator authority for writes and keeps model records and assets local.

## Prepare a model

1. In **References**, start with a Casting object, gallery images, uploads or mood-board pins. Set the real size and choose the renderer.
2. Render or upload an overall sheet and approve it. Approved sheets enable mechanism close-ups. Replacing the approved sheet marks dependent plates out of date. Review the exact prompt and attached references before rendering.
3. Create the parts brief and use **Copy agent brief** to hand off the approved images and any open differences. For the source workflow, use the [Blender Model authoring skill](../../.agents/skills/portos-blender-model/SKILL.md).

## Build and compare

Use **Files** to edit and save `src/model.py` and supporting text. Put binary assets into the workspace on disk. Start with the provided workspace starter to see the expected `describe(ctx)` and `build(ctx)` functions. Declare size in meters, triangle budget and stable part IDs. Build Z-up, front facing −Y, centered on X/Y and resting at Z = 0. Match object names and parenting to the part declaration.

In **Model**, run a build and check its findings and part list. PortOS exports and re-imports the GLB to verify it. Use **Pose** to try declared controls and **Show pose** to inspect an overlap. In **Compare**, choose a reference, saved camera, textured or clay view and optional second build. Saved cameras frame the declared bounds. Re-render when a comparison is stale. A model with actions also gets `sheet-actions.jpg`, a row of pictures for each action. The World Builder shows it to you and to the AI that checks or writes movement. Record differences and resolve them against a specific build. An accepted departure records the reason.

## Publish and reuse

Only a build without errors can be published. Building, canceling or failing a job leaves the published GLB in place. PortOS retains the published build, a running build and the newest five. **Builds** shows logs and review for kept builds. **Model** offers GLB and Blender downloads and **Open in Blender**.

**Make showcase film** opens an editable Code Animation project from the published build. It copies the GLB and available reference material. Start stills and cuts from the film when ready. See [Blender films](./music-video.md#blender-films) for the film workflow.

The same picker, in films and music videos, lists your Blender models. A published one copies its published GLB into the film; one with no published build says **Publish it first** and links to its page. **Filter by name** narrows the list.

In Film or Code Animation, open **Files → Add 3D model** to copy a Cast or other catalog GLB attachment, or a saved humanoid avatar. Select the specific attachment or saved revision. The film stores its own exact GLB bytes and source identity, including the rig, animation and embedded textures. A missing, invalid, or deleted library source leaves the film copy intact; a changed library source is only adopted using **Update copy**. The picker and the film's model list say why a source cannot be used. GLBs must contain their own mesh data and textures (no external file dependencies) and use dense, uncompressed geometry accessors. For sparse or compressed geometry, export an uncompressed dense GLB before adding it. Adding a model does not automatically edit shots, activate an avatar, or change its voice configuration. Use the generated Blender loading snippet to place and animate the copied model.

To export procedural surface detail, use the starter and authoring skill's bake contract. Bakes feed baked material maps into the GLB. Check the rendered comparison and build report before publishing.

The workspace is under `data/blender-models/<id>/`. Backups include `src/` and `builds/`. Comparison renders are regenerable. Deleting a model keeps its source directory and removes build and render outputs.

## Blender for agents

Blender can work on a computer and still fail inside an agent's sandbox, because its startup opens the GPU device. PortOS keeps the two answers apart. Before it launches an agent for 3D work it starts Blender twice with one fixed script that prints a sentinel: once on the host, and once in the sandbox that agent's launch arguments select. Success needs exit 0 **and** the sentinel.

| Result | Meaning |
|---|---|
| Ready | Blender ran the script where the agent's commands run. |
| Incompatible | It works on the host, but crashed, exited, stalled or skipped the script in the agent's sandbox. A control command did run there. |
| Unavailable | It is not installed, or it fails on the host too. |
| Unknown | PortOS cannot start a command in that agent's own sandbox, or the check was canceled. |

The result is in the agent's prompt, its card, the Chief of Staff log and, for **Create MetaHuman with agent**, the queue form under **Run with**. It never stops a job: the agent is told which checks it cannot run and keeps working on the GLB. An answer is remembered until Blender, the agent command, its sandbox mode, its configuration file or the operating system changes, or until you press **Check Blender again**. Nothing is checked at startup, and no permission or sandbox setting is changed. A task counts as 3D work when it is a Cast MetaHuman build, carries `needsBlender` metadata, or names a Blender model or its skill.

PortOS can repeat the sandbox of Codex only. Claude Code (with its Bash sandbox off), OpenCode and Pi start commands on the host, so the host answer is theirs. Every other agent reads **Unknown**.

### Native checks

`POST /api/blender-checks` measures one staged GLB or binary FBX in Blender on the host and renders it. It needs Blender in Trusted local mode, like a build; without it the request is refused with that reason. The check itself still runs in the contained worker, with no network, no other process and no file outside its own folder, and PortOS refuses it where that sandbox is unavailable.

- **Input**: an upload (`{"kind": "upload", "filename"}`) or a completed model build (`{"kind": "blender-model", "modelId", "buildId"}`), up to 128 MiB. Links are not followed. A GLB that refers to any other file is refused; an FBX texture that is not embedded is reported and not read.
- **Operations**: `views` from `front`, `side`, `back`, `face`; `looks` from `textured` (the default), `clay` and `grazing`, one picture of each view per look from the same camera (clay drops textures and normal maps, and grazing light skims the surface, so dents and pinches show); `expressions` from `jaw-open`, `blink`, `smile`, `pucker`, `tongue-out`; `size` from 128 to 1024 pixels. Nothing else is accepted: no script, path, command or Blender setting.
- **Result** (`GET /api/blender-checks/:id`): dimensions, meshes, skin weights, shape keys, materials, skeletons, findings and previews, with the SHA-256 of the input, the Blender executable and the check's own code, the recipe and the limits. A failed check has `failure.code` (`canceled`, `timed-out`, `crashed`, `memory-limit`, `invalid-output`, …), its stage and a message. Three checks can wait or run at once, and the newest 20 results are kept in `data/blender-checks/`, outside backups.

A Cast modeling agent checks its own candidate or staged base with `POST /api/catalog/ingredients/:id/media/metahuman-build/:runId/check`, bound to its running task and unchanged inputs. It measures the candidate's face surface without Blender: see **Clean face surface** in [Voice Mode](./voice.md#talk-and-listen). A check only measures a file: MetaHuman import and rig validation at delivery are still required.

### Checked on a real machine

An Apple Silicon Mac on macOS 27, Codex CLI 0.180.0, with a generated character (16 skinned meshes, 17 bones, 19 face shapes). No user asset was used.

| Blender | On the host | In Codex's `workspace-write` sandbox | Native check |
|---|---|---|---|
| 5.2.3 | Ready | **Incompatible**: exit 139 (SIGSEGV), no sentinel | Done: 7 pictures, 4.4 s |
| 5.2.5, 5.2.6 | Ready | **Incompatible**: exit 139, no sentinel | Not run |
| 5.3.0 | Ready | Ready | Done: 7 pictures, 3.9 s |

The same character as an FBX that names a picture elsewhere on the disk gave the same measurements; the picture was not read and was reported as `texture-not-embedded`. Canceling during a render and a one-second time limit both ended without pictures and left no worker folder. Not run on a real machine: Linux (bubblewrap), a real MetaHuman file, and a full agent session, which would call a provider.
