/**
 * Story canon and writing wire versions: universes, pipeline series and issues, authors, the ingredient catalog, Story Builder and Writers Room.
 *
 * One domain slice of `PORTOS_SCHEMA_VERSIONS` (`server/lib/schemaVersions.js` composes every slice in the shipped key order).
 * Bump a value here, never in the composer; a NEW category also needs its composer entry.
 */

export const STORY_CANON_SCHEMA_VERSIONS = Object.freeze({
  // Universe canon layout (characters, places, objects, styles, mood-board link); v23 = CRT presets, tube aperture and scanline pitch in the visual profile.
  universes: 23,
  // Pipeline issues; v7 omits stage run history, which older receivers would erase on overwrite; v8 = voice line `renderedFrom`.
  pipelineIssues: 8,
  // Pipeline series record (arc, styleGuide, characterArcs, exportSettings); v14 = author-owned `arc.seriesDesign`.
  pipelineSeries: 14,
  // Author personas (per-record push).
  authors: 1,
  // Story Builder sessions, synced only when `sync: true`.
  storyBuilder: 1,
  // Writers Room works (manifest, draft-version metadata, bible siblings); draft prose rides its own body manifest; v2 = `posterFile`; v3 = `moodBoardId`/`universeId` links, v4 = voiceover cues; v5 = generated cue picture provenance; v6 = soundtrack takes; v7 = cue picture speed and reverse; v8 = Follow shots and clip sound above 100%; v9 = shot textEffect; v10 = timed and designed titles; v11 = CRT looks and signal effects.
  // v12 = project-wide Film ingredient ratings. v13 = independent source and output frames, shot framing and cropped cue references.
  // v14 = tunable signal effects, including whole-shot treatments. v15 = a shot's kept start still. v16 = a shot's picked references and end frame. v17 = a shot's start frame used for layout only.
  // v18 = hidden shot text and placement of designed titles.
  // v19 = tape damage controls, effect placement and horizontal slit wipes.
  // v20 = zoom of a shot's crop and its move during the shot.
  // v21 = the take number of a Dialogue line that was spoken again.
  writersRoomWorks: 21,
  // Writers Room folders (body-less, tombstoned).
  writersRoomFolders: 1,
  // Writers Room exercises (body-less).
  writersRoomExercises: 1,
  // Creative ingredient catalog (ingredients, scraps, relations, tags, media, user types); live rows need an exact match (`RECORD_SCHEMA_MIN_SENDER_VERSIONS`), tombstones do not; v17 = place/object `size`; v18 = media `library.view` / `library.map` (3D references, #25639); v19 = `library.view.slot` 'sheet' (reference sheet).
  catalog: 19,
});

// Keep this list fixed. Later controls or presets need their own version check.
const SIGNAL_PRESETS = ['crt-daylight', 'crt-midnight', 'crt-tungsten', 'crt-ice', 'crt-cherry'];

/** These looks need Writers Room v11 and universe v23. Older readers strip both sparse controls and rewrite unknown presets as custom. */
export const usesSignalLook = look => look?.tubeAperture != null || look?.scanPitch != null || SIGNAL_PRESETS.includes(look?.preset);
