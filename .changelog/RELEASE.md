# Release v13.3.0 - Speaking Likeness

Released: 2027-01-01

## Highlights

- **Turn a cast member into a MetaHuman.** An agent builds a 3D model from the character's reference pictures, measures how closely it matches, and keeps refining toward the likeness goal you set.
- **Direct how a line is spoken.** Voice Studio and Film take separate voice, acting and script directions, and the optional Zonos 3 models run on Apple Silicon.
- **Send a message later.** Approve a draft and choose when it goes out.
- **Answer an agent's permission request.** See the exact operation a Claude Code terminal agent is asking for, then allow it once or deny it.
- **Sync without losing entries.** Goals, health answers, Digital Twin answers and your character's name now combine changes from your machines instead of keeping only one copy.

## Added

### Cast and 3D

- Saved MetaHuman models can be refined again with feedback. Each result is a separate model, so earlier models and your Voice Call choice stay as they are.
- Cast 3D pictures can be edited in place, and the original stays until you accept the edit.
- Surface maps are checked for alignment with their source picture, and outline masks and depth-based normals can be made on your machine.
- PortOS checks whether Blender works inside the agent's sandbox before 3D work starts.
- Cast models and saved avatars can be added to a film from Add 3D model.

### Film and video

- Film renders the current edit in one click, with progress, cancel and playback on the same page.
- Shot text can be hidden, moved by exact pixels and resized without generating the title again.
- Shot previews in Full source mode have frame-step, clip start and timecode controls.
- Collections can show only images or only videos.

### Messages, music and commissions

- New PortOS Synth songs start from guidance that develops one recognizable musical idea.
- Daily writing sketches can be prose, poetry or writing starters in the tense you choose.
- Commission sketches can be saved to the Creative Catalog with their source, and rated or deleted from the feed.

### Apps and Chief of Staff

- An app's Overview can set up how PortOS starts it and, if you opt in, open it privately over Tailscale.
- Each app row can reconcile its idle branches and worktrees directly.
- Contributions to an upstream project claim an issue with a comment and check that nobody else is already working on it.
- Ajax 9B is available as an optional local model on oMLX. It is off until you enable it and is marked as having reduced safeguards.

### POST

- Speed Run asks you to type each line and counts toward mastery and review schedules.
- Any drill can be started as untimed training from the Practice Library or the launcher.
- Recommendations link to a benchmark when one is due and say how many timed answers a level still needs.

## Changed

- **Files attached to Chief of Staff tasks are deleted after 30 days unless an unfinished task still uses them.** The first cleanup after you update also removes older attachments, so save any you want to keep first.
- Photos attached to tasks have their camera and location data removed.
- After a successful Film render, older exports that nothing uses move to the media Trash. Exports you chose to keep, and files used by a release, a review or another project, stay.
- Commission sketches no longer have Keep and Park buttons. Sketches you already parked are still listed.
- Usage counts every day in your configured timezone and prices current Codex, Gemini and Antigravity models at their published rates, so past totals can change.
- Local FLUX.2 and Qwen image setup needs fewer Python packages. Images from the FLUX.2 4B int8 model and Qwen edits can differ slightly for the same seed, and DoRA files in PEFT format are skipped.
- Health data, films and commissions no longer sync from an updated machine to one on an older release, so update your PortOS machines together.
- App automation options show their full names, and controls on app pages are easier to tap on a phone.
- POST Powers drills spend most questions on your current level, and new Learn cards are shared across decks.
- PortOS Metrics describes results in plain language.
- Universe Builder asks before removing locked or rendered entries.
- Models, GitHub and Review Hub name their controls clearly for screen readers and announce finished actions.

## Fixed

### Backups, updates and startup

- A failed backup shows its reason in Settings and stays visible in Actions after you mark it done.
- Restore rehearsals download the PostgreSQL image they need.
- PortOS waits for a slow database at startup, so Chief of Staff no longer stays off after a reboot.
- A healthy app update is no longer reported as failed when the final status check is slow.
- The database outage message clears on every device and points to the repair button in Settings.

### Syncing

- Goals, milestones and check-ins deleted in the MortalLoom app are removed from your other machines, and goal changes made elsewhere reach the app.
- Setting up a new machine no longer resets your health profile or clears your character's name and title.

### Actions and drawers

- Unsaved text in the Actions, deck card and source watch drawers is kept or confirmed before it is dropped.
- Editing a commitment or todo keeps its due time, and saving a commitment confirms that it was saved.
- Review Hub history lists the newest items first.

### Film and studio

- Film previews keep picture and sound together while media loads.
- Shots with a film look start on the correct first frame.
- Titles keep their shape when you switch versions.
- Studio lighting works on avatars whose model and skeleton use different scales.

### Apps and agents

- The Git tab keeps its place while it refreshes, and failed reads offer a retry.
- An app's Tasks tab updates when its agents start or finish, and links to queued work open the task.
- A task waiting for your terminal session no longer uses an agent slot.
- An agent that is refused permission can continue with work that does not need it.
- Command-line agents are told where added screenshots are.
- Pull requests are not merged while GitHub is holding one of their workflow runs for approval.
- New AI providers need a command or endpoint, and a paused provider or missing voice gives a clear message.

### POST

- Applied numeracy accepts commas and decimals that start with a point.
- Practice minutes agree between the daily and 30-day totals.

## Full Changelog

**Full Diff**: https://github.com/atomantic/PortOS/compare/v13.2.0...v13.3.0
