/**
 * What a rated creative output (music, an HTML page, an animation, a production, a sprite,
 * a story or a draft) is, so a rating or note on it reads as taste evidence beside rated media.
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
  [K.track]: 'music', [K.dawProject]: 'music',
  [K.htmlPage]: 'image', [K.codeAnimation]: 'video', [K.production]: 'video',
  [K.sprite]: 'image', [K.storySession]: 'text', [K.writersRoomDraft]: 'text',
});

// How much of a draft's own text a row carries, so the words themselves can be learned from.
const DRAFT_EXCERPT_MAX = 400;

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
  if (/(^|_)NOT_FOUND$/.test(err?.code ?? '') || err?.status === 404) return null;
  throw err;
};

const trackLink = (trackId) => `/music/tracks/${encodeURIComponent(trackId)}`;

async function trackSubjects(ids) {
  const { getTrack } = await import('./tracks/index.js');
  return Promise.all(ids.map(async (id) => {
    const track = await getTrack(id).catch(missingAsNull);
    if (!track) return [id, null];
    return [id, {
      subject: joined([track.title, track.prompt, track.engine && `Engine: ${track.engine}`]),
      link: trackLink(id),
    }];
  }));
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

async function productionSubjects(refs) {
  const { getProjectRecord } = await import('./codeAnimation/projectStore.js');
  return Promise.all(refs.map(async (id) => {
    const project = await getProjectRecord(id).catch(missingAsNull);
    if (!project) return [id, null];
    const film = project.kind === 'film';
    return [id, {
      subject: joined([project.title, project.manifest?.title !== project.title && project.manifest?.title, film ? 'Film' : 'Source package']),
      link: film ? `/code-animation/production/films/${encodeURIComponent(id)}/shots` : `/code-animation/production/${encodeURIComponent(id)}`,
    }];
  }));
}

async function spriteSubjects(refs) {
  const { getRecord } = await import('./sprites/records.js');
  return Promise.all(refs.map(async (id) => {
    const record = await getRecord(id).catch(missingAsNull);
    if (!record) return [id, null];
    const spec = record.spec && typeof record.spec === 'object'
      ? Object.values(record.spec).filter((value) => typeof value === 'string').slice(0, 6) : [];
    return [id, { subject: joined([record.name, record.kind, ...spec]), link: `/sprites/${encodeURIComponent(id)}` }];
  }));
}

async function storySubjects(refs) {
  const { getStorySession } = await import('./storyBuilder/crud.js');
  return Promise.all(refs.map(async (id) => {
    const session = await getStorySession(id).catch(missingAsNull);
    if (!session) return [id, null];
    return [id, {
      subject: joined([session.title, session.seedIdea]),
      link: `/story-builder/${encodeURIComponent(id)}/${encodeURIComponent(session.currentStep || 'idea')}`,
    }];
  }));
}

// A peer sync installs the manifest before the draft body, so a body that does not
// match its row's hash has not arrived yet: it is pending, not the rated text.
async function draftSubjects(refs) {
  const [{ getWork, readDraftFile }, { contentHash }] = await Promise.all([
    import('./writersRoom/workManifest.js'), import('./writersRoom/textIndex.js'),
  ]);
  const ids = [...new Set(refs.map((ref) => splitRef(ref)[0]))];
  const works = new Map(await Promise.all(ids.map(async (id) => [id, await getWork(id).catch(missingAsNull)])));
  return Promise.all(refs.map(async (ref) => {
    const [workId, draftId] = splitRef(ref);
    const work = works.get(workId);
    const draft = work?.drafts?.find((d) => d.id === draftId);
    if (!draft) return [ref, null];
    const body = await readDraftFile(workId, draftId);
    if (draft.contentHash && contentHash(body) !== draft.contentHash) return [ref, { pending: true }];
    return [ref, {
      subject: joined([work.title, draft.label, trimTo(body, DRAFT_EXCERPT_MAX)]),
      link: `/writers-room/works/${encodeURIComponent(workId)}`,
    }];
  }));
}

const READERS = {
  [K.track]: trackSubjects,
  [K.dawProject]: dawSubjects,
  [K.htmlPage]: htmlPageSubjects,
  [K.codeAnimation]: codeAnimationSubjects,
  [K.production]: productionSubjects,
  [K.sprite]: spriteSubjects,
  [K.storySession]: storySubjects,
  [K.writersRoomDraft]: draftSubjects,
};

/**
 * `Map<key, { domain, subject, link, unread? }>` for the creative keys given. A key whose
 * item is gone or whose store failed keeps its domain with no subject or link;
 * `unread` marks one that may still be described later (failed store, pending content).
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
        // The store failed or the item's content has not arrived, not the record:
        // the item may still say what it is later.
        ...((unread || item?.pending) && { unread: true }),
      });
    }
  }));
  return out;
}
