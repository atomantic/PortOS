/**
 * What a rated creative output (a track, a take, a DAW project, an HTML page or a
 * Code Animation generation) is, so a rating or note on it can be read as taste
 * evidence beside the rated images and videos.
 *
 * Reads each owning store once per kind and makes no model call. A kind whose
 * store cannot be read logs and gives no subjects, so the user's own words on
 * those items still count and the rest of the evidence is unaffected. An item
 * its store no longer holds gives no subject.
 */
import { ANNOTATION_REF_SEPARATOR as SEP, CREATIVE_ANNOTATION_KINDS as K, htmlPageAnnotationRef } from '../lib/mediaItemKey.js';
import { trimTo } from '../lib/textUtils.js';

const SUBJECT_MAX = 600;
const text = (value) => (typeof value === 'string' ? value.trim() : '');
const joined = (parts) => parts.map(text).filter(Boolean).join('. ');

export const CREATIVE_KIND_DOMAIN = Object.freeze({
  [K.track]: 'music', [K.trackTake]: 'music', [K.dawProject]: 'music',
  [K.htmlPage]: 'image', [K.codeAnimation]: 'video',
});

const isCreativeKind = (kind) => Object.hasOwn(CREATIVE_KIND_DOMAIN, kind);

/** `{ kind, ref }` of a creative annotation key, or null for media and invalid keys. */
export function parseCreativeKey(key) {
  const idx = typeof key === 'string' ? key.indexOf(':') : -1;
  if (idx <= 0) return null;
  const kind = key.slice(0, idx);
  return isCreativeKind(kind) ? { kind, ref: key.slice(idx + 1) } : null;
}

const splitRef = (ref) => {
  const at = ref.indexOf(SEP);
  return at > 0 ? [ref.slice(0, at), ref.slice(at + 1)] : [ref, ''];
};

// Only a missing record reads as gone; any other failure fails the whole kind.
const missingAsNull = (err) => {
  if (err?.code === 'NOT_FOUND' || err?.status === 404) return null;
  throw err;
};

const trackLink = (trackId) => `/music/tracks/${encodeURIComponent(trackId)}`;

async function trackSubjects(refs, kind) {
  const { getTrack } = await import('./tracks/index.js');
  const ids = [...new Set(refs.map((ref) => splitRef(ref)[0]))];
  const tracks = new Map(await Promise.all(ids.map(async (id) => [id, await getTrack(id).catch(missingAsNull)])));
  return refs.map((ref) => {
    const [trackId, renderId] = splitRef(ref);
    const track = tracks.get(trackId);
    if (!track) return [ref, null];
    const take = kind === K.trackTake ? (track.renders || []).find((r) => r.id === renderId) : null;
    if (kind === K.trackTake && !take) return [ref, null];
    const engine = take ? (take.codeProvenance?.language || take.engine || take.source) : track.engine;
    return [ref, {
      subject: joined([track.title, take?.prompt || track.prompt, engine && `Engine: ${engine}`]),
      link: trackLink(trackId),
    }];
  });
}

async function dawSubjects(refs) {
  const { getDawSession } = await import('./dawSessions/index.js');
  return Promise.all(refs.map(async (id) => {
    const session = await getDawSession(id).catch(missingAsNull);
    if (!session) return [id, null];
    const lanes = (session.lanes || []).map((lane) => lane?.name).filter(Boolean).slice(0, 12);
    return [id, {
      subject: joined([session.title, lanes.length && `Lanes: ${lanes.join(', ')}`]),
      link: `/music/daw/${encodeURIComponent(id)}`,
    }];
  }));
}

// A ref names one generation of a page slot (htmlPageAnnotationRef). When a
// retry has since replaced it, the rating stays evidence about that run's theme
// and model, but it gets no link: the page there now is a different output.
async function htmlPageSubjects(refs) {
  const { getRun } = await import('./htmlPages/db.js');
  const ids = [...new Set(refs.map((ref) => splitRef(ref)[0]))];
  const runs = new Map(await Promise.all(ids.map(async (id) => [id, await getRun(id).catch(missingAsNull)])));
  return refs.map((ref) => {
    const [runId, rest] = splitRef(ref);
    const index = Number(splitRef(rest)[0]);
    const run = runs.get(runId);
    const page = Number.isInteger(index) ? run?.pages?.[index] : null;
    if (!page) return [ref, null];
    const current = htmlPageAnnotationRef(runId, index, page) === ref;
    const theme = run.themes?.[index] ?? run.storyTask?.label ?? run.storyChallenge?.title;
    return [ref, {
      subject: joined([typeof theme === 'string' ? theme : '', `Model: ${run.modelId}`, current ? '' : 'An earlier attempt, since regenerated']),
      link: current ? `/html-pages/gallery/${encodeURIComponent(runId)}/${index + 1}` : null,
    }];
  });
}

async function codeAnimationSubjects(refs) {
  const { getCodeAnimationJobRecord } = await import('./codeAnimation/jobStore.js');
  return Promise.all(refs.map(async (id) => {
    const job = await getCodeAnimationJobRecord(id).catch(missingAsNull);
    if (!job) return [id, null];
    return [id, {
      subject: joined([job.title, job.input?.concept, job.input?.styleNotes]),
      link: `/code-animation/${encodeURIComponent(id)}`,
    }];
  }));
}

const READERS = {
  [K.track]: (refs) => trackSubjects(refs, K.track),
  [K.trackTake]: (refs) => trackSubjects(refs, K.trackTake),
  [K.dawProject]: dawSubjects,
  [K.htmlPage]: htmlPageSubjects,
  [K.codeAnimation]: codeAnimationSubjects,
};

/**
 * `Map<key, { domain, subject, link }>` for the creative keys given. A key whose
 * item is gone or whose store failed keeps its domain with no subject or link.
 */
export async function describeCreativeKeys(keys) {
  const byKind = new Map();
  for (const key of keys) {
    const parsed = parseCreativeKey(key);
    if (!parsed) continue;
    if (!byKind.has(parsed.kind)) byKind.set(parsed.kind, []);
    byKind.get(parsed.kind).push(parsed.ref);
  }
  const out = new Map();
  await Promise.all([...byKind].map(async ([kind, refs]) => {
    let unread = false;
    const found = await READERS[kind](refs).catch((err) => {
      console.log(`🎨 Taste evidence: ${kind} items could not be read: ${err.message}`);
      unread = true;
      return [];
    });
    const described = new Map(found);
    for (const ref of refs) {
      const item = described.get(ref);
      out.set(`${kind}:${ref}`, {
        domain: CREATIVE_KIND_DOMAIN[kind],
        subject: trimTo(item?.subject || '', SUBJECT_MAX),
        link: item?.link ?? null,
        // The store failed, not the record: the item may still say what it is later.
        ...(unread && { unread: true }),
      });
    }
  }));
  return out;
}
