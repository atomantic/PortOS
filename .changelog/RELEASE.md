# Release v8.0.0 - Stage and Spotlight

Released: 2026-12-19

## ⚠️ Before you update

- **Node.js 22 support is retired.** PortOS requires Node.js 24.15.0 or later in the 24.x line (24.22.1 or later for the security baseline), or Node.js 26.0.0 or later. Node 26 is preferred. Upgrade Node before updating PortOS. This change leaves your projects and stored data intact.
- To keep running on Node 22, stay on v7.1.0, fork PortOS, and use **Update from Fork As-Is**. Automatic updates stop at this major release.

## Highlights

- Block Film shots on a 3D Stage with cast positions, head turns, eyelines, saved cameras, and shot-linked playback. Organize longer productions into chapters and keep development materials close to the screenplay.
- Grade the live frame at the playhead in Film and Music Video, including a full Film Look studio in the Music Video editor.
- Create Runway Creative stills, videos, and audio with request previews, model-specific settings, gallery references, and credit estimates where available. Return to unsaved generation results in a persistent task list.
- Find creative projects and saved records from the command palette, keep named records in Recent, and attach them to conversations with fewer steps.
- Load pages faster through parallel navigation preloads, smaller image thumbnails, deferred panels, and leaner startup work.

## Added

- Build and repair Film 3D blocking across shots, arrange repeated cast instances with individual scale and color, set shot cameras and points of view, and loop a shot while staging it.
- Use the Film Development panel to keep version-linked maps, plans, diagrams, comparison clips, references, and offline interactive viewers for review on the local machine.
- Organize Film drafts into chapters and prepare scoped cuts.
- See live Film Look previews and effects on the current frame in Film and Music Video, and open the complete grading controls directly in the Music Video editor.
- Choose advertised aspect ratios and ordered gallery image references for Runway Creative stills, and use gallery start and end frames and shot durations for video generation.
- Preview exact Runway Creative image, video, and audio requests before generation, including model defaults and available credit estimates.
- Attach, preview, and edit images and videos in X drafts.
- Search and filter Saved X posts with the view preserved in the URL, record notes when processing posts, save repositories to Brain, and continue inspecting baseline saved posts when check budget remains.
- Log body weight and workouts inline in MeatSpace.
- Search creative libraries from the command palette, open matching apps and records directly or by voice, and see named record pages in Recent, Pinned, and browser tab titles.
- Add records to a conversation from their own pages, make a goal from a project, and search five more lists with a shared search field.
- Resend denied Persistent Mind messages and see failed wake attempts.
- See completed and in-progress Music Video projects at a glance in the sidebar.
- Compare Gemini Helium and Hydrogen in the model comparison evidence, including Helium pricing.

## Changed

- Install Telegram, WhatsApp, Signal snapshot, and Remote Desktop feature-only dependencies when needed. Signal can run its bridge in a private Docker sidecar without host Java.
- Show optional runtime installation progress and failure causes, prune obsolete runtime copies, and keep local AI lifecycle controls together on Runtimes.
- Start loading route and tab code in parallel, preload links on hover or focus, mount hidden panels when first shown, and serve smaller images in gallery and card layouts.
- Reduce startup socket refetches, repeated host-access lookups, and synchronous archive work.
- Move secondary media card actions into overflow menus and use more consistent button styling.
- Improve API Explorer navigation and paginate its Events tab, and avoid mounting reference repositories until needed.
- Improve CoS audit recommendations, recover stale agent markers, surface disabled maintenance jobs, and distinguish recovered work time from downtime.
- Refresh bundled Vite, Biome, Babel parser, and WhatsApp bridge dependencies. Add controlled dependency-update admission and release cooldowns.
- Improve developer diagnostics for module moves, library exports, documentation paths, feature ownership, and CI shard timing.

## Fixed

- Save the active screenplay on Done editing, retain failed soundtrack, finishing, and blocking edits for retry, and preserve Film blocking across shot changes using stable shot identities.
- Clear obsolete character POV and camera aiming when a person leaves a Film shot.
- Keep animated Music Video approval evidence tied to current clip timing, and render footage against a cumulative frame grid.
- Preserve unsaved Runway Creative results while navigating away from the page and make the displayed request defaults match the selected model.
- Validate video reference images before submission, and identify restricted Grok video outputs on affected macOS versions before repeating failed saves.
- Verify the selected Suno model and Max Mode controls before creating music.
- Recover public X post media and saved-post enrichment when the X syndication endpoint denies access, and label clipped saved-post text.
- Keep Saved X post operations scoped to individual posts and update their state when posts change.
- Keep Persistent Mind editor drafts intact across context switches, warn about unsaved edits, and keep the provider selection synchronized with the draft.
- Refresh Digital Twin tabs when records change, protect unsaved drafts and completed results, and explain when action inputs need to be shortened.
- Update the Quota Burn log and completion state live, and stop host camera and microphone capture when no viewer remains.
- Reduce repeated base Python and optional runtime probes during status reads.

## Removed

- Node.js 22 support. Upgrade to the supported Node.js 24 or 26 release line before installing this version.

## Full Changelog

**Full Diff**: https://github.com/atomantic/PortOS/compare/v7.1.0...v8.0.0
