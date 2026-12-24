/**
 * The rules of the aesthetic memory: what an entry is, how a learning run may change it, and how it reads in AESTHETICS.md.
 *
 * The memory lives in `taste-profile.json` as `{ entries, learnedAt, evidenceThrough }`.
 * An entry with `deletedAt` is kept, so a delete reaches the user's other
 * machines and a learning run never brings back what the user removed.
 */
import { z } from '../schema/index.js';
import { canonicalStringify, isPlainObject } from '../objects.js';
import { compareNewerWins } from '../lwwTimestamp.js';
import { trimTo } from '../textUtils.js';

export const TASTE_MEMORY_DOMAINS = Object.freeze(['any', 'image', 'video', 'music', 'text']);
export const MAX_MEMORY_ENTRIES = 40;
export const MAX_OPEN_QUESTIONS = 3;
const MAX_ENTRY_CHARS = 300;
const MAX_EVIDENCE = 8;
/** What the likes and dislikes may take of AESTHETICS.md, so the user's own answers still fit in a briefing. */
export const MAX_RENDERED_MEMORY_CHARS = 3000;

const DOMAIN_LABELS = { any: 'Everything', image: 'Images', video: 'Video', music: 'Music', text: 'Writing' };

export const memoryTextSchema = z.string().transform((value) => value.replace(/\s+/g, ' ').trim()).pipe(z.string().min(3).max(MAX_ENTRY_CHARS));
const statedKindSchema = z.enum(['like', 'dislike']);
const domainSchema = z.enum(TASTE_MEMORY_DOMAINS);
export const memoryEntryInputSchema = z.object({ kind: statedKindSchema, domain: domainSchema, text: memoryTextSchema }).strict();
export const memoryEntryPatchSchema = memoryEntryInputSchema.partial().extend({ pinned: z.boolean().optional() }).strict()
  .refine((patch) => Object.keys(patch).length > 0, 'Nothing to change');

const confidenceSchema = z.number().int().min(1).max(3);
const citedSchema = z.array(z.string()).min(1);
const operationSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('add'), kind: z.enum(['like', 'dislike', 'question']), domain: domainSchema, text: memoryTextSchema,
    evidence: citedSchema, confidence: confidenceSchema, about: z.string().optional(),
    answers: z.array(z.object({ kind: statedKindSchema, text: memoryTextSchema })).max(3).optional(),
  }),
  z.object({ op: z.literal('update'), id: z.string(), text: memoryTextSchema, evidence: citedSchema, confidence: confidenceSchema }),
  z.object({ op: z.literal('retire'), id: z.string(), evidence: citedSchema }),
]);
/** The reply of a learning run. Each operation is checked on its own, so one bad line does not lose the rest. */
export const memoryReplySchema = z.object({ operations: z.array(z.unknown()).max(100) });

export const emptyTasteMemory = () => ({ entries: [], learnedAt: null, evidenceThrough: null });
// A question of the Persistent Mind that the user left alone goes away on its own, so ignoring one never blocks the next.
const UNANSWERED_MS = 14 * 24 * 60 * 60 * 1000;
const wentUnanswered = ({ kind, askedAt }) => kind === 'question' && Date.parse(askedAt) < Date.now() - UNANSWERED_MS;
export const liveEntries = (memory) => (memory?.entries || []).filter((entry) => !entry.deletedAt && !wentUnanswered(entry));
/** Entries only the user may change. */
export const isKeptByOwner = (entry) => entry.source === 'owner' || entry.pinned === true;
const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
/** `memory` with its entries in one stable order, because the file feeds the sync checksum. */
export const withEntries = (memory, entries) => ({ ...memory, entries: [...entries].sort(byId) });

const sameText = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const saysAlready = (entries, text) => entries.some((entry) => (!entry.deletedAt || entry.source === 'owner') && sameText(entry.text) === sameText(text));
export const openQuestions = (memory) => liveEntries(memory).filter(({ kind }) => kind === 'question');
/** Questions the user sent away or left alone, newest first, so nobody asks them again. */
export const closedQuestions = (memory) => (memory?.entries || [])
  .filter((entry) => entry.kind === 'question' && (entry.deletedAt ? entry.source === 'owner' : wentUnanswered(entry)))
  .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

/**
 * `memory` with one more open question, or null when three are open or the user has seen this one before.
 * `askedAt` stays on the entry after the answer, so it counts what was asked in a day.
 */
export function askQuestion(memory, { id, domain, text, why, at }) {
  if (openQuestions(memory).length >= MAX_OPEN_QUESTIONS || saysAlready(memory.entries, text)) return null;
  return withEntries(memory, [...memory.entries, {
    id, kind: 'question', domain, text, why, evidence: [], confidence: 1, source: 'learned', pinned: false, askedAt: at, updatedAt: at, deletedAt: null,
  }]);
}

// A retired line makes room for a new one in the same reply.
const OPERATION_ORDER = { retire: 0, update: 1, add: 2 };

/**
 * Apply a learning run's operations to `memory`.
 *
 * `evidence` maps the ids used in the prompt to `{ key, link, at, label, strength, domain, from, note }`,
 * `sentEntries` maps the prompt's entry ids to the entries as they were sent.
 * An operation that is not valid, or that cites nothing from `evidence`, is
 * dropped. One that says nothing new, finds no room or is about an entry that
 * changed during the run is skipped. One that would change an entry the user
 * keeps asks a question instead.
 */
export function applyMemoryOperations(memory, operations, { evidence, sentEntries, at, newId }) {
  const entries = new Map((memory.entries || []).map((entry) => [entry.id, entry]));
  const live = (wanted) => liveEntries({ entries: [...entries.values()] }).filter(wanted).length;

  const add = ({ kind, domain, text, confidence, answers }, cited, aboutId) => {
    const room = kind === 'question'
      ? live((entry) => entry.kind === 'question') < MAX_OPEN_QUESTIONS
      : live((entry) => entry.kind !== 'question') < MAX_MEMORY_ENTRIES;
    if (!room || saysAlready([...entries.values()], text)) return 'skipped';
    const id = newId();
    entries.set(id, {
      id, kind, domain: supportedDomain(domain, cited), text, evidence: asEvidence(cited), confidence: Math.min(confidence, support(cited)),
      source: 'learned', pinned: false, updatedAt: at, deletedAt: null,
      ...(kind === 'question' && aboutId ? { about: aboutId } : {}),
      ...(kind === 'question' && answers?.length ? { answers } : {}),
    });
    return kind === 'question' ? 'asked' : 'added';
  };

  const perform = (operation, cited) => {
    if (operation.op === 'add') return add(operation, cited, sentEntries.get(operation.about)?.id);
    const sent = sentEntries.get(operation.id);
    const entry = entries.get(sent?.id);
    if (!entry) return 'dropped';
    // The user changed or removed it while the model worked, so the operation is about old words.
    if (entry.deletedAt || entry.updatedAt !== sent.updatedAt) return 'skipped';
    if (isKeptByOwner(entry)) {
      return add({
        kind: 'question', domain: entry.domain, confidence: 1,
        text: `Your recent choices may not fit "${trimTo(entry.text, 200)}" Is it still true?`,
        answers: operation.op === 'update' ? [{ kind: entry.kind, text: operation.text }] : [],
      }, cited, entry.id);
    }
    if (operation.op === 'retire') {
      entries.set(entry.id, { ...entry, updatedAt: at, deletedAt: at });
      return 'retired';
    }
    // Its offered answers belong to its words, so a question is only retired or asked anew.
    if (entry.kind === 'question') return 'dropped';
    entries.set(entry.id, {
      ...entry, text: operation.text, confidence: Math.min(operation.confidence, Math.max(entry.confidence, support(cited))),
      evidence: asEvidence([...cited, ...entry.evidence]), updatedAt: at,
    });
    return 'updated';
  };

  const counts = { added: 0, updated: 0, retired: 0, asked: 0, skipped: 0, dropped: 0 };
  const valid = [];
  for (const raw of operations) {
    const { success, data } = operationSchema.safeParse(raw);
    const cited = success ? [...new Set(data.evidence)].map((id) => evidence.get(id)).filter(Boolean) : [];
    if (cited.length) valid.push({ operation: data, cited });
    else counts.dropped += 1;
  }
  valid.sort((a, b) => OPERATION_ORDER[a.operation.op] - OPERATION_ORDER[b.operation.op]);
  for (const { operation, cited } of valid) counts[perform(operation, cited)] += 1;
  return { memory: withEntries(memory, entries.values()), counts };
}

/**
 * How sure the cited items let a line be, whatever the model says. 3: the user rated two items and said why
 * at least once. 2: a note of the user, or items from two places. 1: a guess, so one star, one pick or one whole board.
 */
function support(cited) {
  const said = cited.filter(({ strength }) => strength === 3);
  const noted = said.some(({ note }) => note);
  if (noted && said.length > 1) return 3;
  return noted || new Set(cited.filter(({ strength }) => strength > 1).map(({ from }) => from)).size > 1 ? 2 : 1;
}

/** A line for everything needs evidence from more than one domain; otherwise it is about the one it came from. */
function supportedDomain(domain, cited) {
  const seen = new Set(cited.map((item) => item.domain).filter(Boolean));
  return domain === 'any' && seen.size === 1 ? [...seen][0] : domain;
}

function asEvidence(cited) {
  const byKey = new Map();
  for (const { key, link, at, label } of cited) if (!byKey.has(key)) byKey.set(key, { key, link, at, label });
  return [...byKey.values()].slice(0, MAX_EVIDENCE);
}

const strongestFirst = (a, b) => Number(b.pinned) - Number(a.pinned)
  || Number(b.source === 'owner') - Number(a.source === 'owner')
  || b.confidence - a.confidence
  || String(b.updatedAt).localeCompare(String(a.updatedAt));

const GUESS = ' (a guess so far)';
const entryLine = ({ domain, text }) => `- ${DOMAIN_LABELS[domain] || DOMAIN_LABELS.any}: ${text}`;

/** Every line `renderTasteMemory` can have written for these memories, so the rest of a list is the user's own. */
export const renderedLines = (memories) => new Set(memories.flatMap((memory) => memory?.entries || [])
  .flatMap((entry) => [entryLine(entry), entryLine(entry) + GUESS]));

export const MEMORY_HEADINGS = { like: '## What I like', dislike: '## What I avoid' };

/** The lines of the likes and dislikes that fit in `maxChars`, strongest first, each with its entry's `id`. */
function fittingLines(memory, maxChars, headings) {
  let left = maxChars - Object.values(headings).reduce((sum, heading) => sum + heading.length + 4, 0);
  return liveEntries(memory).filter(({ kind }) => kind in MEMORY_HEADINGS).sort(strongestFirst).flatMap((entry) => {
    const line = entryLine(entry) + (entry.confidence === 1 && !isKeptByOwner(entry) ? GUESS : '');
    if (line.length + 1 > left) return [];
    left -= line.length + 1;
    return [{ id: entry.id, kind: entry.kind, line, domain: TASTE_MEMORY_DOMAINS.indexOf(entry.domain) }];
  });
}

/** The ids of the entries that `renderTasteMemory` writes into the user's Aesthetic Preferences. */
export const usedTasteEntryIds = (memory) =>
  new Set(fittingLines(memory, MAX_RENDERED_MEMORY_CHARS, MEMORY_HEADINGS).map(({ id }) => id));

/**
 * The likes and dislikes as Markdown, strongest first within `maxChars`; '' when there are none.
 * `own` holds lines the user wrote into either list by hand; they stay below the learned ones.
 * `headings` names the user from outside, for a reader who also says "I".
 */
export function renderTasteMemory(memory, { maxChars = MAX_RENDERED_MEMORY_CHARS, own = {}, headings = MEMORY_HEADINGS } = {}) {
  const fitting = fittingLines(memory, maxChars, headings);
  return Object.keys(MEMORY_HEADINGS).map((kind) => {
    const lines = fitting.filter((line) => line.kind === kind);
    const all = [...lines.sort((a, b) => a.domain - b.domain).map(({ line }) => line), ...(own[kind] || [])];
    return all.length ? `${headings[kind]}\n\n${all.join('\n')}` : '';
  }).filter(Boolean).join('\n\n');
}

/**
 * Join two machines' memories entry by entry.
 *
 * The user's newest change (`ownerAt`: an edit, a pin, an unpin, a delete) wins,
 * also over a later learning run that had not seen it. Otherwise the newest wins.
 */
export function mergeTasteMemory(local, remote) {
  if (!Array.isArray(remote?.entries)) return { merged: local, changed: false };
  const mine = Array.isArray(local?.entries) ? local : emptyTasteMemory();
  const entries = new Map(mine.entries.map((entry) => [entry.id, entry]));
  let changed = false;
  for (const theirs of remote.entries) {
    if (!isPlainObject(theirs) || typeof theirs.id !== 'string' || typeof theirs.text !== 'string') continue;
    const ours = entries.get(theirs.id);
    if (ours && !supersedes(theirs, ours)) continue;
    entries.set(theirs.id, theirs);
    changed = true;
  }
  const newest = (field) => (compareNewerWins(remote[field], mine[field]) ? remote[field] : mine[field] ?? null);
  const learnedAt = newest('learnedAt');
  const evidenceThrough = newest('evidenceThrough');
  changed ||= learnedAt !== (mine.learnedAt ?? null) || evidenceThrough !== (mine.evidenceThrough ?? null);
  return changed ? { merged: withEntries({ ...mine, learnedAt, evidenceThrough }, entries.values()), changed } : { merged: local, changed };
}

function supersedes(theirs, ours) {
  for (const field of ['ownerAt', 'updatedAt']) {
    if (compareNewerWins(theirs[field], ours[field])) return true;
    if (compareNewerWins(ours[field], theirs[field])) return false;
  }
  return canonicalStringify(theirs) > canonicalStringify(ours);
}
