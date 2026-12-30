# Music Video components

| Directory | Contents |
| --- | --- |
| [autonomousRun/](autonomousRun/) | Autonomous production run status and controls |
| [blender/](blender/) | Blender film workspace and model tools |
| [bundle/](bundle/) | Imported-source trust display for project bundles |
| [cast/](cast/) | Cast and set guides, reference editing and catalog links |
| [document/](document/) | Document composition, generation, revisions and template rendering |
| [hooks/](hooks/) | Shared Music Video workspace, review and job hooks |
| [makingOf/](makingOf/) | Making-of capture, export and posting |
| [publish/](publish/) | Release assets, promotion plans, platform posting and YouTube thumbnails |
| [reference/](reference/) | Reference picking, review and catalog lookups |
| [scene/](scene/) | Scene cards, rendering and take selection. `SceneFrames.jsx` and `SceneClipForm.jsx` map a shot to `shotStudio/ShotFrameForm.jsx` and `shotStudio/ShotClipForm.jsx`, which Film renders too: add a new input there, not in one suite. |
| [shot/](shot/) | Shot inspection, timing, effects, sheets and timeline editing |
| [stages/](stages/) | Stage panels and their workspace wiring |

Workspace entry points and components shared across domains live at the root.
Tests live alongside the modules they exercise.
