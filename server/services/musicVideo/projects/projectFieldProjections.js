/**
 * Named field projections over live Music Video projects, for summary reads.
 *
 * Each projection has a PG `sql` twin and a file-store `pick` twin returning the
 * same shape (absent fields are JSON `null`), so a summary read never loads whole
 * records, which run to megabytes.
 *
 * The fixed map is deliberate: callers name a projection, never a path, so the
 * SQL stays static. Mutation-time and boot-time `listProjects()` callers (delete
 * guards, cleanup, render recovery) run rarely and need whole records; leave them
 * alone. A new frequent summary read adds a projection here.
 */

import { TAKE_SLOT } from '../../../lib/musicVideo/musicVideoLayers.js';

const jsonArray = (value) => `CASE WHEN jsonb_typeof(${value}) = 'array' THEN ${value} ELSE '[]'::jsonb END`;
const slotCases = Object.entries(TAKE_SLOT).map(([kind, field]) => `WHEN '${kind}' THEN s."${field}"`).join(' ');

// PostgreSQL stores a large record compressed and opens all of it again for each `data->` path, so a
// projection that reads more than one field takes them through one `jsonb_to_record(data)` (alias `p`).
// Columns stay `jsonb` so an absent field and a JSON null both answer JSON null.
export const PROJECTIONS = {
  // What the director marked, picked, noted and heard back about, for the taste evidence list and the take counts behind house rules.
  tasteChoices: {
    sql: `(SELECT jsonb_build_object('id', id, 'name', name, 'status', p.status, 'completion', p.completion,
      'renderHistoryId', p."renderHistoryId", 'concept', jsonb_build_object('prompt', p.concept->'prompt', 'style', p.concept->'style'),
      'assetMarks', p."assetMarks", 'posts', p."publishKit"->'posts', 'takes', COALESCE((
        SELECT jsonb_agg(jsonb_build_object('sceneId', s."sceneId", 'kind', t.kind, 'assetId', t."assetId", 'createdAt', t."createdAt", 'note', t.note,
          'reasons', t.reasons, 'status', t.status, 'selected', COALESCE(t."assetId" = CASE t.kind ${slotCases} END, false)))
        FROM jsonb_to_recordset(${jsonArray('p.scenes')}) AS s("sceneId" text, ${Object.values(TAKE_SLOT).map((field) => `"${field}" text`).join(', ')}, takes jsonb),
             jsonb_to_recordset(${jsonArray('s.takes')}) AS t(kind text, "assetId" text, "createdAt" text, note text, reasons jsonb, status text)
      ), '[]'::jsonb))
      FROM jsonb_to_record(data) AS p(status text, completion jsonb, "renderHistoryId" text, concept jsonb, "assetMarks" jsonb, "publishKit" jsonb, scenes jsonb))`,
    pick: ({ id, name, status, completion, renderHistoryId, concept, assetMarks, publishKit, scenes }) => ({
      id, name: name ?? null, status: status ?? null, completion: completion ?? null, renderHistoryId: renderHistoryId ?? null,
      concept: { prompt: concept?.prompt ?? null, style: concept?.style ?? null },
      assetMarks: assetMarks ?? null, posts: publishKit?.posts ?? null,
      takes: (scenes || []).flatMap((scene) => (scene.takes || []).map(({ kind, assetId, createdAt, note, reasons, status: takeStatus }) => ({
        sceneId: scene.sceneId ?? null, kind, assetId, createdAt: createdAt ?? null, note: note ?? null, reasons: reasons ?? null, status: takeStatus ?? null,
        selected: Boolean(assetId) && scene[TAKE_SLOT[kind]] === assetId,
      }))),
    }),
  },
  // The names and files of each project's audio layers, for the shared music library's names.
  audioLayerNames: {
    sql: `(SELECT jsonb_build_object('id', id, 'layers', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('filename', layer->'filename', 'label', layer->'label', 'durationSec', layer->'durationSec',
        'originalFilename', layer->'originalFilename', 'originalDurationSec', layer->'originalDurationSec') ORDER BY n)
      FROM jsonb_array_elements(${jsonArray('p."audioLayers"')}) WITH ORDINALITY AS l(layer, n)
    ), '[]'::jsonb))
      FROM jsonb_to_record(data) AS p("audioLayers" jsonb))`,
    pick: ({ id, audioLayers }) => ({
      id,
      layers: (Array.isArray(audioLayers) ? audioLayers : []).map(({ filename, label, durationSec, originalFilename, originalDurationSec }) => ({
        filename: filename ?? null, label: label ?? null, durationSec: durationSec ?? null,
        originalFilename: originalFilename ?? null, originalDurationSec: originalDurationSec ?? null,
      })),
    }),
  },
  // Post history per platform: catalog publish history and the Publish stage.
  publishPosts: {
    sql: `jsonb_build_object('id', id, 'name', name, 'publishKit', jsonb_build_object('posts', data#>'{publishKit,posts}'))`,
    pick: ({ id, name, publishKit }) => ({ id, name: name ?? null, publishKit: { posts: publishKit?.posts ?? null } }),
  },
  // The Mood Board a project links to, for the board's "Used by" row.
  moodBoard: {
    sql: `jsonb_build_object('id', id, 'name', name, 'moodBoardId', data#>'{visualSpec,moodBoardId}')`,
    pick: ({ id, name, visualSpec }) => ({ id, name: name ?? null, moodBoardId: visualSpec?.moodBoardId ?? null }),
  },
  // How a project's picture is composed, for the film engine's boot recovery.
  compositionMode: {
    sql: `jsonb_build_object('id', id, 'mode', data#>'{composition,mode}')`,
    pick: ({ id, composition }) => ({ id, mode: composition?.mode ?? null }),
  },
  // What a sketch set needs to know about a video nobody finished: its concept, and whether it is done.
  unfinished: {
    sql: `(SELECT jsonb_build_object('id', id, 'name', name, 'status', status, 'updatedAt', p."updatedAt", 'libraryArchived', p."libraryArchived",
      'completion', p.completion, 'renderHistoryId', p."renderHistoryId",
      'concept', jsonb_build_object('prompt', p.concept->'prompt', 'style', p.concept->'style'))
      FROM jsonb_to_record(data) AS p("updatedAt" jsonb, "libraryArchived" jsonb, completion jsonb, "renderHistoryId" jsonb, concept jsonb))`,
    pick: ({ id, name, status, updatedAt, libraryArchived, completion, renderHistoryId, concept }) => ({
      id, name: name ?? null, status: status ?? null, updatedAt: updatedAt ?? null, libraryArchived: libraryArchived ?? null,
      completion: completion ?? null, renderHistoryId: renderHistoryId ?? null,
      concept: { prompt: concept?.prompt ?? null, style: concept?.style ?? null },
    }),
  },
  // The words a Brain idea can be recognised by (its name, concept, description and lyrics), and how far the video got.
  ideaText: {
    sql: `(SELECT jsonb_build_object('id', id, 'name', name, 'rootProjectId', p."rootProjectId", 'trackId', p."trackId", 'createdAt', p."createdAt",
      'status', p.status, 'completion', p.completion, 'renderHistoryId', p."renderHistoryId",
      'runStatus', p."autonomousRun"->'status', 'prompt', p.concept->'prompt', 'description', p.description,
      'lyrics', COALESCE((SELECT string_agg(cue->>'text', E'\\n') FROM jsonb_array_elements(
        ${jsonArray('p."lyricCues"')}) AS cue WHERE cue->>'text' IS NOT NULL), ''))
      FROM jsonb_to_record(data) AS p("rootProjectId" jsonb, "trackId" jsonb, "createdAt" jsonb, status jsonb, completion jsonb,
        "renderHistoryId" jsonb, "autonomousRun" jsonb, concept jsonb, description jsonb, "lyricCues" jsonb))`,
    pick: ({ id, name, rootProjectId, trackId, createdAt, status, completion, renderHistoryId, autonomousRun, concept, description, lyricCues }) => ({
      id, name: name ?? null, rootProjectId: rootProjectId ?? null, trackId: trackId ?? null, createdAt: createdAt ?? null,
      status: status ?? null, completion: completion ?? null, renderHistoryId: renderHistoryId ?? null,
      runStatus: autonomousRun?.status ?? null, prompt: concept?.prompt ?? null, description: description ?? null,
      lyrics: (Array.isArray(lyricCues) ? lyricCues : []).map((cue) => cue?.text).filter((text) => text != null).join('\n'),
    }),
  },
  // What the catalog cast importer reads: subjects, the Cast & Sets image keys
  // and status, the universe pointer and the pulled look references.
  castCandidates: {
    sql: `(SELECT jsonb_build_object('id', id, 'name', name,
      'concept', jsonb_build_object('universeId', p.concept->'universeId', 'subjects', p.concept->'subjects'),
      'castAndSets', jsonb_build_object('status', p."castAndSets"->'status', 'images', p."castAndSets"->'images',
        'direction', jsonb_build_object('cast', p."castAndSets"#>'{direction,cast}', 'sets', p."castAndSets"#>'{direction,sets}')),
      'visualSpec', jsonb_build_object('references', p."visualSpec"->'references'))
      FROM jsonb_to_record(data) AS p(concept jsonb, "castAndSets" jsonb, "visualSpec" jsonb))`,
    pick: ({ id, name, concept, castAndSets, visualSpec }) => ({
      id, name: name ?? null,
      concept: { universeId: concept?.universeId ?? null, subjects: concept?.subjects ?? null },
      castAndSets: { status: castAndSets?.status ?? null, images: castAndSets?.images ?? null, direction: { cast: castAndSets?.direction?.cast ?? null, sets: castAndSets?.direction?.sets ?? null } },
      visualSpec: { references: visualSpec?.references ?? null },
    }),
  },
};

export function projectionFor(name) {
  const projection = Object.hasOwn(PROJECTIONS, name) ? PROJECTIONS[name] : null;
  if (!projection) throw new Error(`Unknown Music Video project projection: ${name}`);
  return projection;
}
