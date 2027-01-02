/**
 * Creates the project, board, track or Catalog idea that an idea is developed as, with no model call.
 *
 * An idea is `{ title, text, universeId?, ingredient? }`. A sketch adds what it already has: `prompt`,
 * `image` (a gallery filename), `video` (its Media History entry), `track`, and `boards` (the mood
 * boards it started from). A project that starts from a picture gets the first frame of a clip.
 * Resolves `{ id, label, openPath, truncated?, nextAction?, leftOut? }`; `leftOut` is `'clip'` or `'tune'`
 * when the target does not hold the source's.
 */
import { effectiveRecipe } from '../../lib/storyboard/storyboardRecipe.js';
import { resolveGalleryVideo } from '../../lib/pathSafety.js';
import { BIBLE_LIMITS } from '../../lib/bibleLimits.js';
import { ServerError } from '../../lib/errorHandler.js';
import { CONCEPT_MAX } from '../../lib/trackLimits.js';
import { PLAN_SCENES_ACTION } from '../../lib/brain/developTargets.js';
import { createStoryboard } from '../storyboards/index.js';
import { createWork, saveDraftBody, updateWork } from '../writersRoom/local.js';
import { createProject } from '../musicVideo/projects/projects.js';
import { createStorySession, SEED_MAX, TITLE_MAX } from '../storyBuilder/crud.js';

// Music Video `concept.prompt` limit; a longer seed is cut and the cut is reported to the caller.
const CONCEPT_PROMPT_LIMIT = 8000;
const BOARD_DESCRIPTION_LIMIT = 5000;
const UNTITLED = 'Untitled idea';

export const clip = (text, max) => String(text ?? '').trim().slice(0, max);
// What the target has no room for is reported, never dropped in silence.
const cutNotice = (field, text, limit) => (text.length > limit ? { field, limit, length: text.length } : null);

async function createStory({ title, text, universeId, ingredient }) {
  const session = await createStorySession({
    title: clip(title, TITLE_MAX) || UNTITLED,
    seedIdea: text,
    ...(universeId ? { universeId } : {}),
    ...(ingredient ? { catalogIngredientIds: [ingredient.id] } : {}),
  });
  return {
    id: session.id, label: session.title, openPath: `/story-builder/${encodeURIComponent(session.id)}/idea`,
    truncated: cutNotice('seedIdea', text, SEED_MAX),
  };
}

async function createScreenplay({ title, text, universeId, image, boards = [] }) {
  const work = await createWork({ title: clip(title, 300) || UNTITLED, kind: 'screenplay', ...(universeId ? { universeId } : {}) });
  // The text is an action paragraph; no screenplay element syntax is invented.
  if (text) await saveDraftBody(work.id, text);
  if (image || boards.length) await updateWork(work.id, { ...(image ? { posterFile: image } : {}), ...(boards.length ? { moodBoardId: boards[0].id } : {}) });
  return { id: work.id, label: work.title, openPath: `/film/${encodeURIComponent(work.id)}` };
}

// The panels of a board share one recipe, so its picture is a reference for each of them.
function recipeWithReference(image, label) {
  const recipe = effectiveRecipe();
  recipe.nodes.find((node) => node.type === 'references').images = [{ image, label }];
  return recipe;
}

async function createBoardOfShots({ title, text, universeId, image, boards = [] }) {
  const board = await createStoryboard({
    name: clip(title, 200) || UNTITLED,
    ...(text ? { plot: text } : {}),
    ...(universeId ? { universeId } : {}),
    ...(boards.length ? { moodBoardId: boards[0].id } : {}),
  }, ...(image ? [{ recipe: recipeWithReference(image, clip(title, 120)) }] : []));
  return { id: board.id, label: board.name, openPath: `/storyboards/${encodeURIComponent(board.id)}` };
}

async function createMusicVideo({ title, text, universeId, image, video, track, boards = [] }) {
  const full = text.trim();
  const project = await createProject({
    name: clip(title, 200) || UNTITLED,
    ...(full || universeId ? { concept: { ...(full ? { prompt: clip(full, CONCEPT_PROMPT_LIMIT) } : {}), ...(universeId ? { universeId } : {}) } } : {}),
    ...(track ? { trackId: track.id } : {}),
    ...(image || boards.length ? { visualSpec: {
      ...(image ? { references: [{ imageId: image, role: 'mood', label: clip(title, 120) }] } : {}),
      ...(boards.length ? { moodBoardId: boards[0].id } : {}),
    } } : {}),
  });
  // There is no shot to put the clip on yet, so it waits with the unused footage that each shot can take from.
  if (video) await (await import('../musicVideo/mediaPool.js')).addLibraryMediaToPool(project, [{ kind: 'video', assetId: video.id }]);
  return {
    id: project.id, label: project.name, openPath: `/music-video/${encodeURIComponent(project.id)}/setup`,
    truncated: cutNotice('concept.prompt', full, CONCEPT_PROMPT_LIMIT),
    ...(track ? { nextAction: PLAN_SCENES_ACTION } : {}),
  };
}

const imagePin = (file) => ({ type: 'image', mediaKey: `image:${file}` });

// The sketch's own picture, then the cover of each board it started from.
async function createMoodBoard({ title, text, prompt, image, video, boards = [] }) {
  const [{ createBoard, addBoardItem }, { boardItemLocalImage }] = await Promise.all([import('../moodBoard/index.js'), import('../moodBoard/logic.js')]);
  const from = boards.length ? `Started from ${boards.map(({ name }) => name).join(' and ')}.` : '';
  const room = BOARD_DESCRIPTION_LIMIT - from.length - 2;
  const board = await createBoard({
    name: clip(title, 200) || UNTITLED,
    description: [clip(text, room), from].filter(Boolean).join('\n\n'),
  });
  const covers = boards.map(({ posterImageRef, items }) => posterImageRef
    || items.map(boardItemLocalImage).find((file) => file?.kind === 'image')?.filename).filter(Boolean);
  const pins = [
    ...(image ? [{ ...imagePin(image), prompt }] : []),
    ...(video ? [{ type: 'video', mediaKey: `video:${video.filename}`, ...(video.thumbnail ? { imageUrl: `/data/video-thumbnails/${video.thumbnail}` } : {}), prompt }] : []),
    ...covers.map(imagePin),
  ];
  for (const pin of pins) await addBoardItem(board.id, pin);
  return { id: board.id, label: board.name, openPath: `/mood-boards/${encodeURIComponent(board.id)}`, truncated: cutNotice('description', text.trim(), room) };
}

// A tune already is a track, so that one opens.
async function createOrOpenTrack({ title, text, track }) {
  const { createTrack, TITLE_MAX: TRACK_TITLE_MAX } = await import('../tracks/index.js');
  const { id, title: label } = track ?? await createTrack({ title: clip(title, TRACK_TITLE_MAX) || UNTITLED, concept: clip(text, CONCEPT_MAX) });
  return { id, label, openPath: `/music/tracks/${encodeURIComponent(id)}`, truncated: track ? null : cutNotice('concept', text.trim(), CONCEPT_MAX) };
}

// Keep the result's generated text and render prompt, not sent_prompt: the latter includes
// the owner's private briefing. A tune is in the music library (not /data/audio), so
// preserve the track identity; the linked sketch opens the playable original.
async function saveCommissionIdea({ title, text, prompt, image, video, track, sketch }, { createIngredient, getIngredient }, attachMedia) {
  const { withTransaction } = await import('../../lib/db.js');
  const id = `cat-idea-${sketch.id}`;
  return withTransaction(async client => {
    // Stable identity across retries; the initial record and its media commit together.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`commission-catalog:${id}`]);
    const { rows: [current] } = await client.query('SELECT status FROM creative_sketches WHERE id = $1 AND instance_id = $2 FOR UPDATE', [sketch.id, sketch.instance_id]);
    if (!current || !['ready', 'kept'].includes(current.status)) {
      throw new ServerError('This sketch changed before it could be saved. Reopen it and try again.', { status: 409, code: 'SKETCH_STATE' });
    }
    const existing = await getIngredient(id, { client });
    if (existing) return existing;
    const { rows } = await client.query('SELECT id FROM catalog_ingredients WHERE id = $1', [id]);
    if (rows.length) throw new ServerError('This sketch’s Catalog idea was deleted. The original sketch is still available in commission history.', { status: 409, code: 'SKETCH_CATALOG_DELETED' });
    const source = sketch.source_name || 'Deleted commission';
    const provenance = { sketchId: sketch.id, commissionId: sketch.source_id, commissionName: source, runId: sketch.run_id, kind: sketch.kind, mediaKey: sketch.media_key };
    const notes = [
      `AI-generated sketch from creative commission: ${source}.`,
      prompt && prompt !== text && `Render prompt:\n${prompt}`,
      track && `Original music track: ${track.title} (${track.id}). Open the linked sketch to play it.`,
    ].filter(Boolean).join('\n\n');
    const idea = await createIngredient({
      id, type: 'idea', name: title, payload: { summary: text, notes, commissionSketch: provenance },
      tags: ['ai-generated', 'creative-commission', clip(`commission: ${source}`, BIBLE_LIMITS.TAG_MAX)],
    }, { client });
    if (image) await attachMedia(idea.id, image, 'portrait', { client });
    if (video && resolveGalleryVideo(video.filename)) await attachMedia(idea.id, video.filename, 'video', { client });
    return idea;
  });
}

async function createCatalogIdea({ title, text, image, video, sketch, ...rest }) {
  const [ingredients, { attachMedia }] = await Promise.all([import('../catalogDB/ingredients.js'), import('../catalogDB/media.js')]);
  const commissionCatalog = sketch?.source === 'commission';
  const idea = commissionCatalog
    ? await saveCommissionIdea({ title, text, image, video, sketch, ...rest }, ingredients, attachMedia)
    : await ingredients.createIngredient({ type: 'idea', name: title, payload: { summary: text } });
  if (!commissionCatalog && image) await attachMedia(idea.id, image, 'portrait');
  if (!commissionCatalog && video) await attachMedia(idea.id, video.filename, 'video');
  return { id: idea.id, label: idea.name, openPath: `/catalog/idea/${encodeURIComponent(idea.id)}` };
}

const CREATE = {
  screenplay: createScreenplay,
  'music-video': createMusicVideo,
  storyboard: createBoardOfShots,
  'story-builder': createStory,
  'mood-board': createMoodBoard,
  track: createOrOpenTrack,
  'catalog-idea': createCatalogIdea,
};

const STARTS_FROM_A_PICTURE = ['storyboard', 'screenplay', 'music-video'];

// The first frame of a clip as a gallery image. The project is worth making without it, so a failure is only logged.
async function clipStill({ filename }) {
  try {
    const videoPath = resolveGalleryVideo(filename);
    if (!videoPath) throw new Error('the clip is not in the gallery');
    const [{ extractHandoffFrame }, { writeLocalImageSidecarIfMissing }] = await Promise.all([
      import('../../lib/video/handoffFrame.js'), import('../imageGen/imageRecords.js'),
    ]);
    return await extractHandoffFrame({
      videoPath, clipId: filename.replace(/\.[^.]+$/, ''), atSec: 0, stampSidecar: writeLocalImageSidecarIfMissing,
      source: { handoffFrom: { clip: filename, atSec: 0 } }, describe: 'the first frame of the clip',
    });
  } catch (err) {
    console.log(`⏭️ Developed without a still of ${filename}: ${err.message}`);
    return null;
  }
}

// The media each target holds on to; one that is missing here is reported as left out.
const HOLDS = { 'music-video': ['video', 'track'], 'mood-board': ['video'], track: ['track'], 'catalog-idea': ['video', 'track'] };

export async function createDevelopTarget(target, idea) {
  const still = idea.video && !idea.image && STARTS_FROM_A_PICTURE.includes(target) ? await clipStill(idea.video) : null;
  const created = await CREATE[target](still ? { ...idea, image: still } : idea);
  const holds = HOLDS[target] ?? [];
  const leftOut = (idea.video && !holds.includes('video') && 'clip') || (idea.track && !holds.includes('track') && 'tune');
  return leftOut ? { ...created, leftOut } : created;
}
