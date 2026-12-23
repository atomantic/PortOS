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
    evidence: citedSchema, confidence: confidenceSchema,
    answers: z.array(z.object({ kind: statedKindSchema, text: memoryTextSchema })).max(3).optional(),
  }),
  z.object({ op: z.literal('update'), id: z.string(), text: memoryTextSchema, evidence: citedSchema, confidence: confidenceSchema }),
  z.object({ op: z.literal('retire'), id: z.string(), evidence: citedSchema }),
]);
/** The reply of a learning run. Each operation is checked on its own, so one bad line does not lose the rest. */
export const memoryReplySchema = z.object({ operations: z.array(z.unknown()).max(100) });

export const emptyTasteMemory = () => ({ entries: [], learnedAt: null, evidenceThrough: null });
export const liveEntries = (memory) => (memory?.entries || []).filter((entry) => !entry.deletedAt);
/** Entries only the user may change. */
export const isKeptByOwner = (entry) => entry.source === 'owner' || entry.pinned === true;
const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
/** `memory` with its entries in one stable order, because the file feeds the sync checksum. */
export const withEntries = (memory, entries) => ({ ...memory, entries: [...entries].sort(byId) });

const sameText = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/**
 * Apply a learning run's operations to `memory`.
 *
 * `evidence` maps the ids used in the prompt to `{ key, link, at, label, strength }`,
 * `entryIds` maps the prompt's entry ids to real ones. An operation that is not
 * valid, or that cites nothing from `evidence`, is dropped. One that would change
 * an entry the user keeps asks a question instead.
 */
export function applyMemoryOperations(memory, operations, { evidence, entryIds, at, newId }) {
  const entries = new Map((memory.entries || []).map((entry) => [entry.id, entry]));
  const live = (wanted) => [...entries.values()].filter((entry) => !entry.deletedAt && wanted(entry)).length;
  const isKnown = (text) => [...entries.values()].some((entry) => (!entry.deletedAt || entry.source === 'owner') && sameText(entry.text) === sameText(text));

  const add = ({ kind, domain, text, confidence, answers }, cited) => {
    const room = kind === 'question'
      ? live((entry) => entry.kind === 'question') < MAX_OPEN_QUESTIONS
      : live((entry) => entry.kind !== 'question') < MAX_MEMORY_ENTRIES;
    if (!room || isKnown(text)) return null;
    const id = newId();
    entries.set(id, {
      id, kind, domain, text, evidence: asEvidence(cited), confidence: boundedConfidence(confidence, cited),
      source: 'learned', pinned: false, updatedAt: at, deletedAt: null,
      ...(kind === 'question' && answers?.length ? { answers } : {}),
    });
    return kind === 'question' ? 'asked' : 'added';
  };

  const perform = (operation, cited) => {
    if (operation.op === 'add') return add(operation, cited);
    const entry = entries.get(entryIds.get(operation.id));
    if (!entry || entry.deletedAt) return null;
    if (isKeptByOwner(entry)) {
      return add({
        kind: 'question', domain: entry.domain, confidence: 1,
        text: `Your recent choices disagree with "${trimTo(entry.text, 200)}" Is it still true?`,
      }, cited);
    }
    if (operation.op === 'retire') {
      entries.set(entry.id, { ...entry, updatedAt: at, deletedAt: at });
      return 'retired';
    }
    // Its offered answers belong to its words, so a question is only retired or asked anew.
    if (entry.kind === 'question') return null;
    entries.set(entry.id, {
      ...entry, text: operation.text, confidence: boundedConfidence(operation.confidence, cited),
      evidence: asEvidence([...cited, ...entry.evidence]), updatedAt: at,
    });
    return 'updated';
  };

  const counts = { added: 0, updated: 0, retired: 0, asked: 0, dropped: 0 };
  for (const raw of operations) {
    const { success, data } = operationSchema.safeParse(raw);
    const cited = success ? data.evidence.map((id) => evidence.get(id)).filter(Boolean) : [];
    counts[(cited.length && perform(data, cited)) || 'dropped'] += 1;
  }
  return { memory: withEntries(memory, entries.values()), counts };
}

/** A line cannot be surer than its strongest evidence: weak signals alone stay a guess. */
const boundedConfidence = (confidence, cited) => Math.min(confidence, Math.max(...cited.map(({ strength }) => strength)));

function asEvidence(cited) {
  const byKey = new Map();
  for (const { key, link, at, label } of cited) if (!byKey.has(key)) byKey.set(key, { key, link, at, label });
  return [...byKey.values()].slice(0, MAX_EVIDENCE);
}

const strongestFirst = (a, b) => Number(b.pinned) - Number(a.pinned)
  || Number(b.source === 'owner') - Number(a.source === 'owner')
  || b.confidence - a.confidence
  || String(b.updatedAt).localeCompare(String(a.updatedAt));

/** The likes and dislikes as Markdown, strongest first within `maxChars`; '' when there are none. */
export function renderTasteMemory(memory, maxChars = MAX_RENDERED_MEMORY_CHARS) {
  const sections = { like: { heading: '## What I like', lines: [] }, dislike: { heading: '## What I avoid', lines: [] } };
  let left = maxChars - Object.values(sections).reduce((sum, { heading }) => sum + heading.length + 4, 0);
  for (const entry of liveEntries(memory).filter(({ kind }) => sections[kind]).sort(strongestFirst)) {
    const guess = entry.confidence === 1 && !isKeptByOwner(entry) ? ' (a guess so far)' : '';
    const line = `- ${DOMAIN_LABELS[entry.domain] || DOMAIN_LABELS.any}: ${entry.text}${guess}`;
    if (line.length + 1 > left) continue;
    left -= line.length + 1;
    sections[entry.kind].lines.push({ line, domain: TASTE_MEMORY_DOMAINS.indexOf(entry.domain) });
  }
  return Object.values(sections).filter(({ lines }) => lines.length)
    .map(({ heading, lines }) => `${heading}\n\n${lines.sort((a, b) => a.domain - b.domain).map(({ line }) => line).join('\n')}`)
    .join('\n\n');
}

/**
 * Join two machines' memories entry by entry.
 *
 * What the user wrote or removed beats what a run learned, because a learned
 * entry can become the user's but never the reverse. Otherwise the newest wins.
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
  if ((theirs.source === 'owner') !== (ours.source === 'owner')) return theirs.source === 'owner';
  if (compareNewerWins(theirs.updatedAt, ours.updatedAt)) return true;
  if (compareNewerWins(ours.updatedAt, theirs.updatedAt)) return false;
  return canonicalStringify(theirs) > canonicalStringify(ours);
}
