/**
 * The taste evidence PortOS already holds, read together from the stores that own it (#25738).
 *
 * `readTasteReactions` makes no model call and stores nothing. Each source is
 * read on its own and reports `unavailable` when it fails, so a broken store
 * never looks like "no taste". One media item gives one row, the strongest.
 *
 * Strength says how much a row proves:
 *   3  an explicit like or dislike (on media, a track or take, a DAW project, an HTML page
 *      or a code animation), a written note, how a release was received
 *   2  a star, a composed board, a pin of the user's own render, an `ingredient` mark, a kept sketch,
 *      a take rejected for its era or look
 *   1  a take chosen over others in a finished video, a `bad` mark, a note on a take, a pinned import
 * A `bad` mark is weak because it often means a broken render, and agents set
 * marks too. A take note is weak for the same reason: most of them record which
 * draft replaced the take. The only take of a shot is no choice at all: PortOS
 * puts the first one in the shot by itself. A take rejected only for faults of the
 * render (extra people, a talking mouth) says nothing about taste and gives no row.
 */
import { musicVideoCompletionOverride } from '../../lib/musicVideo/musicVideoCompletion.js';
import { takeReason } from '../../lib/productionRules/takeReasons.js';
import { trimTo } from '../../lib/textUtils.js';

const SUBJECT_MAX = 600;
const NOTE_MAX = 600;
/** Rows one project or board may add, so one large video cannot fill the list. */
export const MAX_ROWS_PER_GROUP = 20;

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const joined = (parts, separator = '. ') => parts.map(text).filter(Boolean).join(separator);
const previewLink = (key) => `/media/history?preview=${encodeURIComponent(key)}`;
const mediaDomain = (key) => (key.startsWith('video:') ? 'video' : 'image');

/** A row about one generated image or video; its prompt is looked up when `subject` is empty. */
const mediaRow = (key, row) => ({
  key, mediaKey: key, domain: mediaDomain(key),
  link: key.startsWith('image-ref:') ? null : previewLink(key), ...row,
});

const COMMISSION_DOMAIN = { image: 'image', music: 'music', video: 'video', 'music-video': 'video' };

async function commissionRows() {
  const [{ listCommissions }, { isSketchReaction }] = await Promise.all([
    import('../creativeCommissions/store.js'), import('../creativeCommissions/feedbackLogic.js'),
  ]);
  // The sketch source reads the reaction to a sketch, with what the sketch was.
  return (await listCommissions({ strict: true })).flatMap((commission) => commission.feedback.filter((entry) => !isSketchReaction(entry)).map((entry) => {
    const liked = entry.rating === 'up' || entry.rating > 0;
    return {
      key: `commission:${entry.runId || entry.id}`,
      verdict: liked ? 'like' : 'dislike', strength: 3,
      domain: COMMISSION_DOMAIN[commission.targetAbility] || 'text',
      at: entry.at, context: commission.name,
      subject: joined([commission.brief?.intent, commission.brief?.genre, commission.brief?.styleSpec]),
      note: joined([entry.note, entry.tags?.length ? `Asked for: ${entry.tags.join(', ')}` : '']),
      link: `/creative-commission/${encodeURIComponent(commission.id)}${entry.runId ? `?run=${encodeURIComponent(entry.runId)}` : ''}`,
    };
  }));
}

async function annotationRows() {
  const [{ listAnnotations }, { describeCreativeKeys }] = await Promise.all([
    import('../mediaAnnotations.js'), import('../creativeAnnotationSubjects.js'),
  ]);
  const annotations = Object.entries(await listAnnotations());
  // Tracks, takes, DAW projects, HTML pages and animations say what they are from their own stores.
  const creative = await describeCreativeKeys(annotations.map(([key]) => key));
  // Another author is another machine of the same user.
  return annotations.map(([key, { own, others }]) => {
    const { starred, rating, note, updatedAt } = own || others[0];
    const reaction = {
      verdict: rating === 'bad' ? 'dislike' : rating === 'good' || starred ? 'like' : 'picked',
      strength: rating || note ? 3 : 2, at: updatedAt, note,
    };
    const item = creative.get(key);
    return item ? { key, ...item, ...reaction } : mediaRow(key, reaction);
  });
}

const TAKE_VERDICT = { up: 'like', down: 'dislike' };

/** The owner's thumb or note on one music take, judged on the track it belongs to. */
async function takeRows() {
  const { listTracks } = await import('../tracks/index.js');
  return (await listTracks()).flatMap((track) => (track.renders || [])
    .filter((take) => TAKE_VERDICT[take.rating] || text(take.note))
    .map((take) => ({
      key: `take:${track.id}:${take.id}`, group: `track:${track.id}`, context: track.title || null, domain: 'music',
      verdict: TAKE_VERDICT[take.rating] || 'picked', strength: 3, at: take.ratedAt || take.createdAt, note: take.note,
      subject: joined([track.title, take.authoredPrompt || take.prompt, (take.codeProvenance?.language || take.engine || take.source) && `Engine: ${take.codeProvenance?.language || take.engine || take.source}`]),
      link: `/music/tracks/${encodeURIComponent(track.id)}`,
    })));
}

async function boardRows() {
  const { listBoards } = await import('../moodBoard/index.js');
  return (await listBoards()).flatMap((board) => {
    const shared = { group: `board:${board.id}`, context: board.name, domain: 'image', verdict: 'like', link: `/mood-boards/${encodeURIComponent(board.id)}` };
    const { style, taste } = board;
    const pins = (board.items || []).filter((item) => item?.mediaKey || item?.imageUrl).map((item) => {
      // Not the caption: an imported pin's caption is mostly a file or frame name.
      const pin = { ...shared, at: item.createdAt, subject: item.analysis?.prompt || item.prompt };
      // Boards key a clip by its file; every other store keys it by its id.
      return item.mediaKey
        ? mediaRow(item.mediaKey.replace(/^(video:.*)\.[a-z0-9]+$/i, '$1'), { ...pin, domain: mediaDomain(item.mediaKey), strength: 2 })
        : { ...pin, key: `${shared.group}:${item.id}`, strength: 1 };
    });
    return [
      style?.prompt && { ...shared, whole: true, key: shared.group, strength: 2, at: style.composedAt, subject: style.prompt },
      taste && {
        ...shared, whole: true, key: `${shared.group}:kit`, strength: 2, at: taste.extractedAt,
        subject: joined([taste.feels, ...(taste.rules || [])]),
        // What would break THIS look, so it stays a note on the like.
        note: taste.avoid?.length ? `Avoids: ${taste.avoid.join('; ')}` : '',
      },
      ...pins,
    ].filter(Boolean);
  });
}

const takeKey = ({ kind, assetId }) => `${kind === 'video' ? 'video' : 'image'}:${assetId}`;
const projectGroup = (project) => ({ group: `project:${project.id}`, context: project.name });

/** One row for each take rejected for a reason that is about taste, such as a wrong era. */
const reasonRows = (takes, shared) => takes.flatMap((take) => {
  const about = (take.reasons || []).map(takeReason).filter((reason) => reason?.taste);
  return about.length ? [mediaRow(takeKey(take), {
    ...shared, at: take.createdAt, verdict: 'dislike', strength: 2,
    note: joined([`Rejected for: ${about.map(({ label }) => label.toLowerCase()).join(', ')}`, take.note]),
  })] : [];
});

function markRows(projects) {
  return projects.flatMap((project) => {
    const shared = projectGroup(project);
    const judged = project.takes.filter((take) => take.status === 'rejected' || project.assetMarks?.[takeKey(take)] === 'bad');
    const faulty = new Set(judged.filter(({ reasons }) => reasons?.length && !reasons.some((id) => takeReason(id)?.taste)).map(takeKey));
    // A mark has no date of its own; the take it judges does.
    const madeAt = new Map(project.takes.map((take) => [takeKey(take), take.createdAt]));
    return [
      ...reasonRows(judged, shared),
      ...Object.entries(project.assetMarks || {}).filter(([key, mark]) => mark !== 'bad' || !faulty.has(key)).map(([key, mark]) => mediaRow(key, {
        ...shared, at: madeAt.get(key),
        ...(mark === 'bad' ? { verdict: 'dislike', strength: 1 } : { verdict: 'like', strength: 2 }),
      })),
      ...project.takes.filter((take) => text(take.note) && !(take.status === 'rejected' && faulty.has(takeKey(take)))).map((take) => mediaRow(takeKey(take), {
        ...shared, at: take.createdAt, note: take.note, strength: 1,
        verdict: take.status === 'rejected' ? 'dislike' : 'picked',
      })),
    ];
  });
}

async function filmRows() {
  const { listFilmTakeOutcomes } = await import('../writersRoom/filmTakeUsage.js');
  return (await listFilmTakeOutcomes()).flatMap(({ id, name, takes }) => reasonRows(
    takes.filter(({ status }) => status === 'rejected'), { group: `film:${id}`, context: name },
  ));
}

/** The takes that were picked where the shot had another one of that kind. */
function chosenTakes({ takes }) {
  const slotOf = ({ sceneId, kind }) => `${sceneId}/${kind}`;
  const taken = new Map();
  for (const take of takes) taken.set(slotOf(take), (taken.get(slotOf(take)) || 0) + 1);
  return takes.filter((take) => take.selected && taken.get(slotOf(take)) > 1);
}

function pickRows(projects) {
  return projects
    .filter((project) => musicVideoCompletionOverride(project) ?? project.status === 'complete')
    .flatMap((project) => chosenTakes(project).map((take) => mediaRow(takeKey(take), {
      ...projectGroup(project), verdict: 'picked', strength: 1,
      // A take counts as picked once the video is finished, which can be weeks after it was made.
      at: musicVideoCompletionOverride(project) ? project.completion.markedAt : null,
      datedBy: `video:${project.renderHistoryId}`, madeAt: take.createdAt,
    })));
}

const RECEPTION = { good: 'like', mixed: 'picked', poor: 'dislike' };

function releaseRows(projects) {
  return projects.flatMap((project) => Object.entries(project.posts || {})
    .filter(([, post]) => post?.reception || text(post?.notes))
    .map(([platform, post]) => ({
      ...projectGroup(project), key: `release:${project.id}:${platform}`, domain: 'video',
      verdict: RECEPTION[post.reception] || 'picked', strength: 3, at: post.ratedAt || post.postedAt,
      subject: joined([post.reception && `Received as ${post.reception} on ${platform}`, project.name, project.concept.style, project.concept.prompt]),
      note: post.notes,
      link: `/music-video/${encodeURIComponent(project.id)}/publish`,
    })));
}

const SKETCH_DOMAIN = { image: 'image', visual: 'image', clip: 'video', synth: 'music' };

/** One sketch as taste evidence, or null while the user has not judged it. */
export function sketchReaction(sketch) {
  const note = text(sketch.note);
  if (!sketch.rating && !note && !['kept', 'parked'].includes(sketch.status)) return null;
  const isMedia = /^(image|video):/.test(sketch.media_key || '');
  return {
    key: isMedia ? sketch.media_key : `sketch:${sketch.id}`,
    ...(isMedia ? { mediaKey: sketch.media_key } : {}),
    domain: SKETCH_DOMAIN[sketch.kind] || 'text',
    verdict: sketch.rating === 'bad' || (!sketch.rating && sketch.status === 'parked') ? 'dislike'
      : sketch.rating === 'good' || sketch.status === 'kept' ? 'like' : 'picked',
    // Parking says "not now" more than "never".
    strength: sketch.rating || note ? 3 : sketch.status === 'kept' ? 2 : 1,
    at: sketch.rated_at || sketch.updated_at, note,
    subject: joined([sketch.title, sketch.premise || sketch.excerpt]),
    link: sketch.status === 'deleted'
      ? (sketch.source_id ? `/creative-commission/${encodeURIComponent(sketch.source_id)}${sketch.run_id ? `?run=${encodeURIComponent(sketch.run_id)}` : ''}` : '/creative-commission')
      : `/creative-commission?sketch=${encodeURIComponent(sketch.id)}`,
  };
}

async function sketchRows() {
  const { listSketchTasteEvidence } = await import('../creativeSketches/store.js');
  return (await listSketchTasteEvidence()).map(sketchReaction).filter(Boolean);
}

// What a whole board looks like says more than its newest pin.
const stronger = (a, b) => b.strength - a.strength || Boolean(b.whole) - Boolean(a.whole) || String(b.at || '').localeCompare(String(a.at || ''));

/**
 * Keep the strongest row of each media item. An equally strong one can lend it a note.
 * A weaker one cannot: a bookkeeping note on a take must not read as the user's words about a rated clip.
 */
function joinDuplicates(rows) {
  const byKey = new Map();
  for (const row of [...rows].sort(stronger)) {
    const kept = byKey.get(row.key);
    if (!kept) byKey.set(row.key, { ...row });
    else if (row.strength === kept.strength) kept.note ||= row.note;
  }
  return [...byKey.values()];
}

function capGroups(rows) {
  const seen = new Map();
  return rows.filter(({ group }) => {
    if (!group) return true;
    seen.set(group, (seen.get(group) || 0) + 1);
    return seen.get(group) <= MAX_ROWS_PER_GROUP;
  });
}

/** An ISO time from whatever a store kept (text or a Date), or null. */
function isoTime(value) {
  const at = value ? new Date(value) : null;
  return at && !Number.isNaN(at.getTime()) ? at.toISOString() : null;
}

/**
 * Taste evidence, newest first.
 *
 * `since` keeps only what is newer. `count` on a source is every item it holds
 * in that window, including the ones the caps and the missing-text rule leave out.
 */
export async function readTasteReactions({ since = null, limit = 60 } = {}) {
  const projects = import('../musicVideo/projects/projects.js').then((store) => store.listProjectFields('tasteChoices'));
  const readers = {
    commission: commissionRows(),
    annotation: annotationRows(),
    take: takeRows(),
    board: boardRows(),
    mark: projects.then(markRows),
    film: filmRows(),
    pick: projects.then(pickRows),
    release: projects.then(releaseRows),
    sketch: sketchRows(),
  };
  const read = await Promise.all(Object.entries(readers).map(async ([source, rows]) => {
    try {
      return { source, rows: await rows };
    } catch (err) {
      console.log(`🎨 Taste evidence: ${source} could not be read: ${err.message}`);
      return { source, rows: null };
    }
  }));

  const after = isoTime(since);
  const inWindow = (row) => !after || (row.at ? row.at > after : false);
  const timed = read.map(({ source, rows }) => ({
    source, rows: rows && rows.map((row) => ({ ...row, source, at: isoTime(row.at) })),
  }));
  // A row without a date of its own gets one from the media index, so it waits for the lookup.
  const wanted = timed.flatMap(({ rows }) => rows || []).filter((row) => row.mediaKey && (!row.at || inWindow(row)))
    .flatMap((row) => [!text(row.subject) && row.mediaKey, !row.at && (row.datedBy || row.mediaKey)]).filter(Boolean);
  const assets = await lookUpAssets([...new Set(wanted)]);

  const sources = [];
  const found = [];
  for (const { source, rows } of timed) {
    if (!rows || (!assets && rows.some((row) => row.mediaKey && !text(row.subject)))) {
      sources.push({ source, state: 'unavailable', count: null });
      continue;
    }
    const dated = rows.map((row) => {
      const asset = assets?.get(row.mediaKey);
      const date = row.at || assets?.get(row.datedBy || row.mediaKey)?.createdAt || row.madeAt;
      return { ...row, at: isoTime(date), subject: text(row.subject) || text(asset?.prompt), note: text(row.note) };
    }).filter(inWindow);
    // A row whose own store failed is shown as far as it goes, but the source is not whole.
    sources.push({ source, state: 'ready', count: dated.length, ...(rows.some((row) => row.unread) && { incomplete: true }) });
    // Without the text of the thing, only the user's own words still say something.
    found.push(...dated.filter((row) => row.subject || (row.strength === 3 && row.note)));
  }

  const reactions = capGroups(joinDuplicates(found))
    .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))
    .slice(0, limit)
    .map(({ key, verdict, strength, domain, source, at, subject, note, link, context, whole }) => ({
      key, verdict, strength, domain, source, at,
      subject: trimTo(subject, SUBJECT_MAX), note: trimTo(note, NOTE_MAX), link, context: context || null, ...(whole && { whole }),
    }));
  return { reactions, sources };
}

/** Prompt and date by media key, or null when the index cannot be read. */
async function lookUpAssets(mediaKeys) {
  if (!mediaKeys.length) return new Map();
  try {
    const { listAssetPrompts } = await import('../mediaAssetIndex/db.js');
    return await listAssetPrompts(mediaKeys, SUBJECT_MAX);
  } catch (err) {
    console.log(`🎨 Taste evidence: media prompts could not be read: ${err.message}`);
    return null;
  }
}
