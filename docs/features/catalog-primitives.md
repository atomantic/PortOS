# Catalog creative primitives

Characters, places (Environments), objects, ideas, scenes, concepts and your custom creative types share one identity in the Catalog. Universes, stories and voice tools can use the same record. Catalog import is covered in [catalog ingest](./catalog-ingest.md). Two records that describe the same thing can be joined with [local consolidation](#consolidate-two-local-ingredients) or a [shared identity agreement](#shared-catalog-identity).

## Alba, the sample cast member

Open **Catalog → Casting → Alba** and look for the **PortOS sample** tag. The sample uses the same portrait as [Voice Call](./voice.md). It works offline and needs no image generation setup.

- **References** holds the original portrait as the likeness guide.
- **Sheets** shows her full outfit from the front, three-quarter, side and back views.
- **3D** pairs the portrait with a 16-bit depth map and a normal map. Lighter pixels are nearer in the depth map. The normals use positive Y up. Both maps describe the portrait crop. Use the sheet as a separate reference for full-body modeling.

You can edit or remove the sample. Restarting PortOS preserves your changes. A cast member you already named Alba stays separate. Editing the catalog entry leaves the default call portrait and your channel assignments alone.

## 3D reference maps

A surface map belongs to one exact source view. Make or attach additional candidates without replacing the original. Generated maps request the full source frame and Codex surface-map jobs retain the provider's uncut output, even when its canvas ratio is wrong.

**Format OK** checks the type of pixels, dimensions/ratio and encoding; it is not proof of geometric registration. **Outline aligned** means measurable foreground outlines agree in the original image coordinate frame, not that interior shape, relative depth, camera calibration or a UV normal texture is verified. **Alignment mismatch** means the measured outline or aspect is inconsistent with the source; default modeling excludes it. **Alignment uncertain** means the comparison cannot substantiate alignment, for example a textured background, ambiguous normal colors, foreground matching a uniform backdrop, or opaque depth without a silhouette. An inferred source outline needs two-sided displacement evidence before a mismatch is declared. Older maps start unchecked. Expand **Compare with source (overlay)** to see both full frames, or **Recheck alignment** to assess existing candidates without generating anything. A new map is a separate candidate; no registration check deletes originals or promotes a human-rejected candidate. When both outlines could be measured, the overlay also draws and lists where each one sits in its own frame.

Three maps can be made on this machine, free and without sending the image anywhere:

- **Local** under Depth map estimates relative depth with Depth Anything V2 Small. Nearer and farther are ordered, not measured.
- **From outline** under Cutout mask keeps only what the alignment check itself trusts: a transparent background, or a plain one with the whole subject clear of the edges. Any other source is refused with the reason. The mask aligns with its source by construction, which says nothing about whether the outline is complete: on a plain background, parts of the subject that match its color can be missing. Soft edges count as background.
- **From depth** under Normal map derives normals from the slope of a usable depth map of the same view. They are advisory and screen-space: depth is relative, so the strength of the relief is a visual scale, hidden surfaces are unknown, and the result is not measured geometry or a tangent-space UV texture. Errors in the depth map carry over. The candidate records which depth map it came from and that map's alignment verdict at the time. A depth map that failed its check, is rated bad or is mismatched is never used unless you chose it for modeling.

Sources above 4 megapixels are sampled down in the same frame for the last two.

**Use for modeling anyway** (or **Prefer for modeling** on an uncertain map) is your decision to model from a map in spite of its verdict. The verdict stays on display, and the modeling agent is told both the verdict and that you chose the map. Your choice comes first among the usable candidates of its type. It is recorded with the verdict, the source image and the time, and lapses when a recheck gives another verdict or the source changes. It never applies by itself and never brings back a map that failed its format check or is rated bad.

## Sort and tag

The Catalog, Casting, Environments and Objects pages have a **Sort** menu (newest, last changed or name) and a **Tag** filter. Both stay in the page address (`?sort=`, `?tag=`). A text search keeps its own ranking. To tag several records at once, select them on the Catalog page and use **Add tag** or **Remove tag** (`POST /api/catalog/ingredients/tags`). Each changed record gets its own revision. Read-only shared records are skipped, as are records that already hold the maximum number of tags, and the message says how many.

## Ownership, locks and forks

- **Owning universe.** A primitive has one owning universe, separate from the places that use it. A record with no clear owner stays unresolved until you set one, and an established owner cannot be moved. Inferred prose mentions are labeled as such.
- **Lock.** Locking a character, place or object protects it from AI and render workflows. You can still edit it by hand.
- **Fork.** To use a primitive in another universe, fork it. The fork gets its own identity and history and records where it came from. Images are not reused unless you pick them, and voice, approvals, export consent, production uses and links between characters are never copied.
- **Casting design.** On an unlocked character you can write new face ideas from a short brief, then render rounds that refine a face, vary one feature, blend in reference faces or change age. A take only counts toward likeness once you make it an anchor.
- **Removal.** Removing a primitive from a universe keeps the record, its history and files. PortOS refuses to delete a primitive that containers still link to, or that a storyboard panel, a Creative Commission or a World Builder world still holds, and names up to three of them with links. It also refuses to remove universe canon that FableLoom or a local voice profile still uses, so reassign those first.
- **Delete and restore.** Deleting keeps the record with its text, tags, pictures, history and links. Click **Undo** on the delete message, or open **Catalog → Recently deleted** and click **Restore** (`POST /api/catalog/ingredients/:id/restore`). The restore also reaches your other machines. PortOS never purges deleted records on its own.

Request and response details are in the [catalog primitives contract](../internal/CATALOG_PRIMITIVES_CONTRACT.md) and the [API Explorer](../API.md).

## Consolidate two local ingredients

Open the detail page of the ingredient you want to keep. Under **Local
consolidation**, select the second ingredient. Both records must be unlocked,
of the same type, and owned by this install. Review the proposed result and
choose which value to keep for each conflicting field, then confirm that preview.

The survivor keeps both names discoverable and preserves attachments and
history. Local searches show one result, and peers keep their original source
record. See the [local consolidation contract](../internal/CATALOG_LOCAL_MERGE.md)
for preview and apply semantics.

## Shared catalog identity

A shared identity agreement consolidates same-type ingredients on two
paired, compatible owners with catalog sharing enabled. The survivor
keeps its ID and owner. The source ID, original records, histories,
attachments, references and provenance remain available. Use
[local consolidation](#consolidate-two-local-ingredients) for two records on one owner.

1. Unlock both records. On the survivor owner, preview the pair and
   resolve differing populated fields before creating the operation.
2. Import on the source owner. An authorized operator on each side accepts
   the same plan. Acceptance reserves both records and associations.
3. Advance on the survivor owner to verify source preparation and commit,
   then advance on the source to adopt the result. Check each phase
   separately. On timeout, inspect or retry the same operation.

The coordinator can abort before commitment. A prepared source needs the
coordinator's durable decision before releasing its reservation. An offline
owner can leave records reserved through restart and delay catalog sync.
Do not bypass that reservation in the database. After commitment, use the
survivor ID and owner for edits and advance the same agreement to refresh a
stale source projection. Embedded project snapshots retain their context.

To recover, start on the coordinator, prepare on the source and advance on
both. Recovery refuses if applied records or attachments have since changed.

## Environment greyboxes

Open an Environment's **Greybox** tab and choose a starter or attach a
self-contained binary glTF (`.glb`) export from Blender or Three.js. PortOS
keeps the export's scale and origin; the scene should use metres and sit on
its floor at zero. Include cameras in the export if you want to start from
an authored camera. For a Three.js scene, use a binary GLTFExporter export
rather than uploading JavaScript. For Blender lighting, compositing, or
procedural materials that don't export, render the plate in Blender instead.

1. Choose an imported perspective camera as a starting point, or turn on
   **Scout camera** to move around the set. Drag to look; use the movement
   buttons or W/A/S/D and Q/E. Set the lens and frame aspect separately.
2. Turn on **Scene materials** to use the export's colors and textures.
   Turn off **Show stand-ins** for an empty plate. The crosshair and
   editor guides are not rendered into the file.
3. Name and **Save view**, then **Capture reference image**. The environment
   retains the camera position, direction, lens and aspect along with its
   captured PNG. Under a Music Video shot's **Greybox layout reference**,
   pick that environment and camera. This does not replace a selected take.

You can still use the Photoreal tab to render primitive layouts through
Blender or use the [offline sequence command](../SCRIPTS.md#offline-greybox-sequences).
