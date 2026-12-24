/**
 * One memory per imported ChatGPT conversation: its id, and one record from two copies of it.
 *
 * The id follows from the archive name (`sourceRef`), so two machines that import the same export write the same
 * record. Copies with random ids, from before that, are folded into it. The result depends only on the records, never
 * on a machine's archives or their order, so both machines store the same record.
 *
 * A merged record says which versions it holds, as a Daily Log day does (dailyLogVersions.js):
 *
 *   conversationMerge.seen  per creation (machine and time), the newest `updatedAt` that the record includes
 *   conversationMerge.ids   the ids it replaced, so that each machine can move its own references to them
 *   conversationMerge.at    the `updatedAt` that `seen` describes; a later edit, also by an older PortOS, adds itself
 *
 * A copy still as its import created it holds no text of the user's, so a same or newer revision replaces it. Any
 * other difference is kept: both versions of a changed line stay.
 */
import { createHash } from 'node:crypto';
import { CHATGPT_CONTENT_HEADER, CHATGPT_CUT_NOTE, CHATGPT_SOURCE } from '../chatgptText.js';
import { safeDate } from '../fileCore.js';
import { compareNewerWins, parseTsMs } from '../lwwTimestamp.js';
import { uniteText } from './uniteText.js';

/** The record id of a conversation, UUID-shaped, from the archive name of its import. */
export function chatgptMemoryId(sourceRef) {
  const digest = createHash('sha256').update(`portos:chatgpt-conversation:${sourceRef}`).digest().subarray(0, 16);
  digest[6] = (digest[6] & 0x0f) | 0x50;
  digest[8] = (digest[8] & 0x3f) | 0x80;
  const hex = digest.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** The conversation a stored memory holds, or null. An export row without an id was archived by time: it names none. */
export const conversationKey = (record) => (record && !record._deleted && record.source === CHATGPT_SOURCE
  && record.sourceRef && !/^conv-\d+\.json$/.test(record.sourceRef) ? record.sourceRef : null);

/** The revision a memory was imported from. Imports before `sourceUpdatedAt` existed name it only in their text. */
export const importedRevision = (memory) => safeDate(memory.sourceUpdatedAt
  ?? memory.content?.match(/^Updated: (\d{4}-\d\d-\d\dT[\d:.]+Z)$/m)?.[1]);

const byText = (a, b) => (a < b ? -1 : Number(a > b));
const isPristine = (record) => !record.conversationMerge && record.updatedAt === record.createdAt;

function seenBy(record) {
  const merge = record.conversationMerge;
  if (!merge) return { [`${record.originInstanceId} ${record.createdAt}`]: record.updatedAt };
  return merge.at === record.updatedAt ? merge.seen : { ...merge.seen, [`edit ${merge.at}`]: record.updatedAt };
}

const includes = (seen, other) => Object.entries(other)
  .every(([key, at]) => parseTsMs(at) <= (parseTsMs(seen[key]) ?? -Infinity));

function splitContent(content) {
  const text = String(content ?? '').replace(/\r\n?/g, '\n');
  const header = text.match(CHATGPT_CONTENT_HEADER)?.[0] ?? '';
  const rest = text.slice(header.length);
  const cut = rest.endsWith(CHATGPT_CUT_NOTE);
  return { text, header, cut, body: (cut ? rest.slice(0, -CHATGPT_CUT_NOTE.length) : rest).trimEnd() };
}

// Whether `outer` holds everything `inner` says: a cut preview or an earlier revision of it, or its lines in order.
function holds(outer, inner) {
  if (outer.body.startsWith(inner.body) && (inner.cut || [undefined, '\n'].includes(outer.body[inner.body.length]))) return true;
  const lines = outer.body.split('\n');
  let at = 0;
  return inner.body.split('\n').filter((line) => line.trim()).every((line) => {
    at = lines.indexOf(line, at) + 1;
    return at > 0;
  });
}

// `newer` has the newer revision, or wins the tie.
function mergeContent(newer, older) {
  const a = splitContent(newer.content);
  const b = splitContent(older.content);
  if (a.text === b.text) return newer.content;
  const sameRevision = importedRevision(newer) === importedRevision(older);
  if (isPristine(older) && !(sameRevision && isPristine(newer))) return newer.content;
  if (isPristine(newer) && sameRevision) return older.content;
  // Two imports of one revision: the longer one links the files that the other only names.
  if (isPristine(newer) && isPristine(older)) return b.text.length > a.text.length ? older.content : newer.content;
  if (holds(a, b)) return newer.content;
  if (holds(b, a) && sameRevision) return older.content;
  return `${a.header || b.header}${uniteText(a.body, b.body)}${a.cut || b.cut ? `\n\n${CHATGPT_CUT_NOTE}` : ''}`;
}

const titleNote = ({ title }) => title && `Other title: ${title}`;
const moodNote = ({ mood }) => mood && `Other mood: ${mood}`;
const hasNote = (content, note) => String(content ?? '').split(/\r?\n/).includes(note);
const hasReplaced = (record, other) => [titleNote(other), moodNote(other)].some((note) => note && hasNote(record.content, note));

/** One record that holds both copies, whatever their ids. `updatedAt` is later than both. */
export function uniteConversationCopies(x, y) {
  const order = (r) => `${r.createdAt} ${r.originInstanceId} ${r.updatedAt} ${r.title}\n${r.content}`;
  const [a, b] = byText(order(x), order(y)) <= 0 ? [x, y] : [y, x];
  const seen = {};
  for (const [key, at] of [...Object.entries(seenBy(a)), ...Object.entries(seenBy(b))]) {
    if (!seen[key] || compareNewerWins(at, seen[key])) seen[key] = at;
  }
  const updatedAt = new Date(Math.max(parseTsMs(a.updatedAt) ?? 0, parseTsMs(b.updatedAt) ?? 0) + 1).toISOString();
  const ids = [...new Set([...(a.conversationMerge?.ids ?? []), ...(b.conversationMerge?.ids ?? [])])].sort();
  const conversationMerge = { at: updatedAt, seen, ids };
  // A merged record that already holds the other copy stays as it is, also where the user deleted text since.
  const holder = [a, b].find((r) => r.conversationMerge && includes(seenBy(r), seen));
  if (holder) return { ...holder, updatedAt, conversationMerge };

  const [newer, older] = [a, b].sort((l, r) => importedRevision(r) - importedRevision(l)
    || (parseTsMs(r.updatedAt) ?? 0) - (parseTsMs(l.updatedAt) ?? 0));
  // A title or mood the user set is in the edited copy, so that copy names the record.
  const picked = !isPristine(older) && isPristine(newer) ? [older, newer] : [newer, older];
  // A record that notes the title or mood of the other copy has replaced it: a later edit of that copy does not undo it.
  const [main, other] = !hasReplaced(...picked) && hasReplaced(picked[1], picked[0]) ? picked.reverse() : picked;
  let content = mergeContent(newer, older);
  if (!isPristine(other)) {
    const notes = [
      other.title !== main.title && titleNote(other),
      main.mood && other.mood !== main.mood && moodNote(other),
    ].filter((note) => note && !hasNote(content, note));
    if (notes.length) content = [content, ...notes].join('\n\n');
  }

  const revisions = [newer.sourceUpdatedAt, older.sourceUpdatedAt].filter(Boolean).sort();
  return {
    ...older,
    ...newer,
    title: main.title,
    content,
    ...((main.mood || other.mood) && { mood: main.mood || other.mood }),
    ...((a.archived !== undefined || b.archived !== undefined) && { archived: !!(a.archived && b.archived) }),
    tags: [...new Set([...(main.tags || []), ...(other.tags || [])])],
    ...(revisions.length && { sourceUpdatedAt: revisions.at(-1) }),
    createdAt: a.createdAt,
    originInstanceId: a.originInstanceId,
    updatedAt,
    conversationMerge,
  };
}

/**
 * For a version of a record that meets the stored one: the record to store, or null when the later `updatedAt` can
 * simply win because one version includes the other and is strictly later, or both are the same.
 */
export function mergeConversationVersions(a, b) {
  const key = conversationKey(a);
  if (!key || conversationKey(b) !== key) return null;
  const left = seenBy(a);
  const right = seenBy(b);
  const aHasAll = includes(left, right);
  const bHasAll = includes(right, left);
  if ((aHasAll && compareNewerWins(a.updatedAt, b.updatedAt))
    || (bHasAll && compareNewerWins(b.updatedAt, a.updatedAt))) return null;
  if (!aHasAll || !bHasAll) return uniteConversationCopies(a, b);
  // Two machines folded the same versions in another order, into records of one time: neither would take the other's.
  const tied = !compareNewerWins(a.updatedAt, b.updatedAt) && !compareNewerWins(b.updatedAt, a.updatedAt);
  const text = (r) => `${r.title}\n${r.content}`;
  if (!tied || !a.conversationMerge || !b.conversationMerge || text(a) === text(b)) return null;
  const [picked] = [a, b].sort((x, y) => byText(text(x), text(y)));
  const updatedAt = new Date(parseTsMs(a.updatedAt) + 1).toISOString();
  return { ...picked, updatedAt, conversationMerge: { ...picked.conversationMerge, at: updatedAt } };
}

/**
 * For the raw `{ id: record }` map of all memories: `{ id, record, losers }` for each conversation that has more than
 * one live memory. Store `record` under `id` first, then delete the losers. A loser's delete is only just later than
 * the version that was merged, so an edit that this machine has not seen still wins and is merged in afterwards.
 */
export function planConversationMerges(records) {
  const groups = Map.groupBy(Object.entries(records).filter(([, record]) => conversationKey(record)).sort(),
    ([, record]) => record.sourceRef);
  return [...groups].filter(([, copies]) => copies.length > 1).map(([sourceRef, copies]) => {
    const id = chatgptMemoryId(sourceRef);
    const merged = copies.map(([, record]) => record).reduce(uniteConversationCopies);
    // The survivor can have been deleted before the copies arrived: it has to outrank that tombstone.
    const tombstoneMs = records[id]?._deleted ? (parseTsMs(records[id].updatedAt) ?? 0) + 1 : 0;
    const updatedAt = new Date(Math.max(parseTsMs(merged.updatedAt), tombstoneMs)).toISOString();
    const losers = copies.filter(([copyId]) => copyId !== id);
    const ids = [...new Set([...merged.conversationMerge.ids, ...losers.map(([copyId]) => copyId)])]
      .filter((copyId) => copyId !== id).sort();
    return {
      id,
      record: { ...merged, updatedAt, conversationMerge: { ...merged.conversationMerge, at: updatedAt, ids } },
      losers: losers.map(([loserId, record]) => ({
        id: loserId,
        tombstone: {
          updatedAt: new Date((parseTsMs(record.updatedAt) ?? 0) + 1).toISOString(),
          originInstanceId: record.originInstanceId,
        },
      })),
    };
  });
}
