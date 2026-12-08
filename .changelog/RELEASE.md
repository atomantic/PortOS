# Release v3.1.0 - Pocket Orchestra

Released: 2026-12-08

## Highlights

- **Music Designer** adds local drum and pluck sounds, layer volume controls for simple Strudel songs, and adaptive chiptunes that bring in instruments as intensity rises.
- **Music Videos** can swap in a different library track at the autonomous song checkpoint and resume a canceled run from any stage.

## Added

### Music Designer

- Use a built-in palette of local drum and pluck sounds in the Strudel player.
- Adjust individual layer volumes in simple Strudel songs with sliders.
- Preview chiptunes with an Intensity slider that fades channels in and out, and publish separate channel stems alongside the full mix for adaptive soundtracks.

### Music Videos and local models

- Choose a different library track at the autonomous Music Video song checkpoint.
- Find Qwen4 35B-A3B, Flint 1.1, and Molmo 3 in the local model catalog.

## Fixed

### Music Designer and Music Videos

- Keep the last playable Strudel arrangement running when an edit introduces an error.
- Stop and retry stalled Gemini music renders, show the current phase and retry wait in job progress, and report the browser tab state when a render or download fails.
- Verify Gemini's Create music tool and requested options before submitting a render.
- Resume autonomous Music Video runs canceled at any stage.
- Treat reused Suno tracks with only section markers as instrumental while preserving vocal lyrics that follow an opening `[Instrumental]` marker.
- Use Cast & Sets templates suited to non-human protagonists and automatically include the protagonist's reference sheet only in shots that feature them.

### Eidoverse and PortOS

- Preserve the ability to recover an imported world's original owner when the account has yet to sign in, and explain what blocked the owner grant.
- Keep the notification badge and navigation controls within the available space.
- Select an eligible tool-free reviewer when the active provider uses a terminal interface.
- Verify released claim branches before marking stand-down work complete.

## Full Changelog

**Full Diff**: https://github.com/atomantic/PortOS/compare/v3.0.0...v3.1.0
