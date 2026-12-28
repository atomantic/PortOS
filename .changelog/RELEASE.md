# Release v12.0.0 - Final Cut, Live Take

Released: 2026-12-28

## ⚠️ Before you update

- **Nodecode leaves Add Service.** The update removes the three original Nodecode presets only if the whole group is untouched, disabled, keyless and unreferenced. Existing configured connections and service records are preserved. To add a new connection after updating, use the generic OpenAI-compatible service.
- **Feeds and Rapid Reader require operator access.** Saved subscriptions, articles and texts stay in place. Open them locally or from a device with operator access.
- To keep the previous behavior, fork PortOS, stay on v11.1.0 and use **Update from Fork As-Is**.

## Highlights

- **Finish and share a cut.** Film and Video Timeline can render and download MP4s, prepare files for the share sheet in supported browsers, and build release assets in Publish.
- **Play and keep a live take.** Music Designer can generate live accompaniment with a local MRT3 runtime and lets you review the captured take before keeping it.

## Added

- Film can keep versioned production ZIPs in Development and paint titles for Film and Video Timeline release thumbnails.
- Film and Music Video offer analog CRT looks and timed tape effects. Film can also edit entry, timed and exit effects directly on a shot.
- Music Video Shot Code adds line numbers, a go-to-line control, starter scripts and a Save and render action. Review findings can jump to the cited file and line.
- Voice Call can rehearse and animate editable 3D humanoids. Supported Chromium clients can opt into experimental Callable Tiny lip sync, with the existing audio-driven motion as a fallback.
- Creative Catalog includes Alba as an editable cast member with a body sheet and linked depth and normal maps.
- System Resources offers Free up space actions for reclaimable storage. The all-apps Issues page can choose the provider, model and effort for a claim.
- POST offers short practice during eligible waits, untimed practice for weak drills, and early save in supported drills.

## Changed

- Splash lists models by runtime instance, supports provider presets tied to a selected instance, and updates linked presets when the instance changes ports.
- Generic OpenAI-compatible connections let you explicitly trust an HTTPS origin for a dedicated key and pin a model for a Free-plan experiment. Confirm pricing with the provider before running it.
- Voice Call brings avatar appearance and lip-sync setup into shared controls and improves the framing of imported MetaHuman portraits.
- POST daily recommendations combine progression and benchmark results, and due Learn Cards can launch directly.

## Fixed

- Publish refreshes its preview when the kit, soundtrack or cut changes and can build a 9:16 version for square or portrait publishing kits.
- Video Timeline accepts one-frame trims, keeps shot effects aligned when splitting clips and preserves access to saved releases after their timeline is deleted.
- Media cleanup preserves saved Film Scene Study clips and frames, Film credit-card images and video thumbnails used as cover art or posters. Time Machine backups include those thumbnails.
- Accepted fal.ai upscales and object removals can resume after a restart without paying to submit them again.
- Voice Call keeps rigged replies aligned with scheduled speech and reports failures when voice scope settings cannot be saved.
- Deleting goals or supported private records clears related copies from saved AI runs and other affected views.

## Removed

- The named Nodecode option in Add Service and the untouched, disabled, keyless and unreferenced stock preset group. Existing configured Nodecode connections and service records are preserved.
- Non-operator access to Feeds and Rapid Reader. Saved subscriptions, articles and texts are preserved.

## Full Changelog

**Full Diff**: https://github.com/atomantic/PortOS/compare/v11.1.0...v12.0.0
