# Release v3.2.0 - Waltz in Motion

Released: 2026-12-09

## Highlights

- **Music Designer** adds Walzer for writing adaptive songs, previewing each part, and saving a performance as a take.
- **Code Animation** gets its own home under Create, with a live run list for the 150-second Last Resort story benchmark.
- **Mood Boards** turn selected references into a reusable design kit and an interactive demo you can refine.

## Added

### Music Designer

- Choose Walzer in the Code engine, load the bundled Music box waltz from the editor or command palette, and install the Walzer sounds when prompted.
- Write and revise Walzer songs with the provider selected in Music Designer.
- Play, pause, and seek through a Walzer preview with a live spectrum and one lane per part, then save the performance as an audio take.

### Code Animation and AI

- Set the default provider, model, and effort from the global AI model control, or use Auto to follow each action's assignment and active provider.
- Open Code Animation's Run, Gallery, and Production pages directly under Create, with existing bookmarks redirected to Run.
- Run The Last Resort from its fixed brief or seeded variations, choose the music approach, and follow benchmark progress live.

### Mood Boards and supervision

- Extract a reusable design reference kit and a working HTML demo from a mood board, and pass the kit into creative runs.
- Refine a saved demo with a selected provider, board pins, an optional reference image, and an exact prompt preview.
- See pin analysis coverage and design reference status on mood board cards.
- Reclaim the unbound original owner of an imported Eidoverse world from the ownership notice.
- Set how long stalled agent sessions wait before receiving a nudge.

## Changed

- Code Animation uses the global default model for briefs, generation, and benchmarks and shows the selection on the Run page.
- HTML Pages offers all enabled providers and runtimes and lets each run choose restricted or full tool access, preserving that choice when resumed.
- HTML Pages replaces the selectable Relay Nine story benchmark with The Last Resort and keeps the original labels on saved runs.

## Fixed

- Restore browser voice replies on iPhone and iPad, including recovery after microphone interruptions.
- Play rendered music and video tracks inline in Safari on iPad.
- Explain why a Walzer edit cannot be saved when it fails to compile.
- Show lengthy mood board taste extraction in Live Activity and let it finish without the former total runtime and output caps.
- Prefer the default local vision model for mood board image analysis and include eligible Antigravity providers.
- Detect which Splash runtimes can analyze images, guide users through enabling vision, and report stalled runtime downloads.
- Keep long HTML Pages agent runs working and save only valid HTML documents.
- Read Grok quota from its usage command and fall back to the terminal view when needed.
- Keep shell update prompts from interrupting agent startup and let local review resume with its saved progress.

## Full Changelog

[Full diff from v3.1.0 to v3.2.0](https://github.com/atomantic/PortOS/compare/v3.1.0...v3.2.0)
