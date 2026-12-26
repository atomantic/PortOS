# HTML Pages and Code Animation benchmarks

Generate standalone web pages from the same briefs across models in HTML Pages and
compare the rendered previews. Use Code Animation to start a shared story benchmark
without retyping its brief.

## HTML Pages challenges

In **HTML Pages → Create → Challenge**, **The Last Resort: fixed benchmark** sends the
same locked *The Last Resort* prompt to each selected model, with no planning request.
**The Last Resort: variations** asks each model to write a production brief from the
same editable Last Resort seed, then sends that brief in a fresh request to the same
model. **Animated story: model directs** does the same from a free-form seed.
**Beat-aware music video (45–90 s)** gives each model the same locked assignment
to compose an original score and animate it entirely in code. Choose a whole
number of seconds in **Music video length** to preview the exact prompt.

A failed Director request is recorded without substituting a render. Open
**Prompt and plan** on a result to inspect or copy the exact messages. Runs saved under the previous
fixed benchmark, *Last Light at Relay Nine*, still show that challenge’s label.

## Code Animation packages and films

Open a finished animation and choose **Download package** to keep its saved
HTML, brief and frame settings together. Review the source and brief before
sharing. An external audio selection is described in the package and its audio
file stays on the install. Use **Download HTML** when you only need the HTML.

Choose **Production → New film** for a multi-shot Blender timeline.
Start silent or attach a song from the Music library or an upload. Sync shots,
check stills and previews, then render current shots across the timeline before
choosing **Assemble final cut**. **Send to Music Video** copies the editable
project for song analysis, a fresh sync and Music Video finishing.

**Delete production**, in a film's actions menu or on a package's page, moves
its source and renders to the system Trash. Finished videos in Media History,
its soundtrack, Catalog items and Music Video copies stay. A production with a
job running cannot be deleted.

See the [package and film contracts](../internal/CODE_ANIMATION_PACKAGES.md) for
interoperability and authoring details.

## Code Animation benchmark task

**Code Animation → Benchmark task** starts a built-in or saved task without
retyping the brief. Each model in a comparison receives the same assignment.

`GET /api/code-animation/tasks` lists the choices. `POST /api/code-animation/tasks`
with `taskId`, optional `durationSec`, and one or more targets in `models` or
`routes` queues the HTML Pages run. Agents call `code_animation_list_tasks` and
`code_animation_start_task`.

| Task | `taskId` | Length in seconds | Seed | Creative tools |
| --- | --- | --- | --- | --- |
| Beat-aware music video | `story-beat-video-v2` | 45–90, whole seconds (default 75) | None | None |
| The Last Resort, fixed | `story-baseline-v5` | 30 (default), 60, 90, 150 | None | Music |
| The Last Resort, variations | `story-last-resort-variations-v4` | 30 (default), 60, 90, 150 | Optional | Music |

The schedule card **Code Animation benchmark** (`code-animation-benchmark`) queues the
brief and film length chosen on that card for its provider and model. Schedules saved
with the 150-second ids (`story-baseline-v3`, `story-last-resort-variations-v2`) run the
150-second cut of the current story, and schedules saved with the v4 ids (`story-baseline-v4`, `story-last-resort-variations-v3`)
run the current story at their saved length.

### Beat-aware music video

Choose any whole second from 45 through 90 in **Length**. Each comparison
locks every model to the same duration. For example, choosing 63 seconds
queues `story-beat-video-v2-63s` with 1,890 frames at 30 fps and 3,024,000
stereo sample frames at 48 kHz. Saved `story-beat-video-v1` runs keep their
original 150-second briefs and timing. Schedules using that old task move
to the 75-second default.

The model chooses the subject, look, musical style and tempo. The `pure-code`
brief requires an original Web Audio score and procedural visuals in one
offline HTML document. A common event timeline drives synthesis and animation.
Check the source for the six named cues, `window.__MUSIC_CHOICE__ = ['web-audio']`
and the absence of imported or embedded media. The player uses the 48 kHz
stereo WAV from `renderAudio()` as the clock for `renderAt(t)`.

Compare performances at matched listening levels. The automated HTML checks
cover structure. Use these passes to judge the work itself.

| Pass | What to look for |
| --- | --- |
| First watch | A thumbnail that reads at phone size, a sound and gesture you remember within two seconds, and a specific moment you want to replay. |
| Listen alone | A hook that develops, distinct instrumental voices, a change of intensity, clean attacks and a satisfying resolution. |
| Watch muted | A pulse you can tap, legible motion and a clear change of pace. The return of the opening gesture should reveal something new. |
| Check sync | Compare six cues across the beginning, middle and end. Seek in a different order and check intended contacts within one frame at 30 fps. Look for an offbeat hit, a missing beat and a phrase passing between voices. |
| Replay together | Trace at least three voices to different visible actions. Ask which cuts or gestures would stop making sense with a different track at the same tempo. |

### The Last Resort

The model chooses the music (`web-audio`, `supercollider`, or `portos-music`) and
declares it in `window.__MUSIC_CHOICE__`. Older documents that declare Walzer show it
as unavailable. The picture stays procedural code. Music tools follow the provider
policy. Catalog, image, and video tools are refused. The document embeds the full
stereo WAV returned by `renderAudio()` so the sandboxed preview plays offline.

The fixed cut (`story-baseline-v7-<n>s`) echoes the shelter of a ruined arch in a blue
bowl held over two children. The final fifth follows one flower from release to catch to
gift. Variations (`story-last-resort-variations-v6-<n>s`) invent their own protective
gesture and show how it changes. Previous cuts remain readable in history. No person
appears before the village. The whole film keeps one look. The drone looks straight
down in the same drawing style and grade, with no filter, miniature effect, lock
boxes, labels or confidence numbers.

Stored v4 runs (`story-baseline-v4-<n>s`, `story-last-resort-variations-v3-<n>s`), whose
drone view was a separate tilt-shift miniature, keep their brief and are labeled v4.
Stored `story-baseline-v3` and `story-last-resort-variations-v2` runs stay the
150-second cuts, and `story-baseline-v2` and `story-last-resort-variations` runs stay
the 50-second cuts; each is labeled that way. Relay Nine (`story-baseline-v1`) stays 50
seconds too.

## Creative mode

**Creative mode** is Generate animation and any agent call to `code_animation_use_tool`
with asset mode `creative`. It may use the music studio (`music_create`,
`music_analyze`, `music_import_suno`), Cast & Sets catalog items (`catalog_search`,
`catalog_create`, `catalog_load`, `catalog_sheet`), and image or video generation. Those
calls go through the existing music, catalog, and media-queue services. The Last Resort
benchmark uses asset mode `music`. That mode permits the same music tools and returns
`ASSET_MODE_FORBIDDEN` for catalog, image, and video tools. A pure-code run refuses every
creative tool. `GET /api/code-animation/tasks` lists the tools beside the tasks. The
results list on HTML Pages shows the music choice parsed from the document.

## Creative provider policy

**Creative provider policy** defaults to **local and free**. That covers Codex, local
LTX video, Grok Build and Grok Imagine, Gemini on the signed-in account, local models,
and local music engines. Suno, fal, Higgsfield, Runway, the xAI API, and other metered APIs are
paid. Classification lives in `server/lib/codeAnimation/providerPolicy.js`. The install
setting is `settings.creativeProviders.policy` (`local-free` or `allow-paid`). A run may
override it with `providerPolicy` on the benchmark, Generate, the soundtrack, a
production stage run, or a creative tool. Code Animation authoring and any media job
that carries the policy are refused on the server when a paid provider is not allowed.

## Task library

The Last Resort fixed benchmark and its variations ask for a 30, 60, 90 or 150-second
film. The **Task library** on HTML Pages and on Code Animation's benchmark panel shows
every built-in brief and lets you save your own tasks. Give a task a title, a length
from 5 to 300 seconds, and either a locked brief every model gets as written or a
seed each model directs from. Your tasks are kept in `data/html-story-tasks.json`, and a run keeps a
copy of the task it ran. The model chooses the music and the picture stays procedural.
Animated story: model directs, and stored 50-second Last Resort and Relay Nine runs,
stay at 50 seconds; stored 150-second Last Resort runs keep their length.

Open the preview full size and press **Play** on the cassette. The player plays the
film's own soundtrack, draws its frames, and hides any controls an older film drew for
itself. Judge story clarity, visual quality, the music choice, and whether the sound
and picture land together. The HTML checks cover mechanics. These runs produce
HTML, with no MP4 capture or export.

## OpenCode MTPLX

HTML Pages offers OpenCode MTPLX when the configured binary advertises the restricted
`run --pure` recipe. OpenCode 2.4.2 requires choosing MTPLX from **Installed on this
machine** or using another compatible provider. Saved runs using an incompatible CLI
show the compatibility error when resumed.
