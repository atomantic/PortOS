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

export const PROJECTIONS = {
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
  // What the catalog cast importer reads: subjects, the Cast & Sets image keys
  // and status, the universe pointer and the pulled look references.
  castCandidates: {
    sql: `jsonb_build_object('id', id, 'name', name,
      'concept', jsonb_build_object('universeId', data#>'{concept,universeId}', 'subjects', data#>'{concept,subjects}'),
      'castAndSets', jsonb_build_object('status', data#>'{castAndSets,status}', 'images', data#>'{castAndSets,images}',
        'direction', jsonb_build_object('cast', data#>'{castAndSets,direction,cast}', 'sets', data#>'{castAndSets,direction,sets}')),
      'visualSpec', jsonb_build_object('references', data#>'{visualSpec,references}'))`,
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
