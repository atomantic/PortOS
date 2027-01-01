/**
 * The record of each Enrich answer in a twin document, and the merge that keeps answers two machines added between syncs.
 *
 * `enrichment.answerBlocks[filename][hash] = { addedAt, length }`. A block is the appended text with LF line ends
 * and without the white space around it, because a model can rewrite the answer and the question need not be in it.
 * `hash` is the SHA-256 of the block, and `length` lets it be found again without a copy of the answer here.
 * A recorded block that is not in the document was edited or deleted by the user.
 */
import { createHash } from 'node:crypto';
import { answerBlockSchema, documentFilenameSchema } from '../digitalTwinSchemas.js';
import { compareNewerWins, parseTsMs } from '../lwwTimestamp.js';
import { isPlainObject } from '../objects.js';

const hashOf = (block) => createHash('sha256').update(block).digest('hex');
const withLf = (text) => text.replace(/\r\n/g, '\n');

/** Record that `text` was appended to `filename`. */
export function recordAnswerBlock(enrichment, filename, text, addedAt) {
  const block = withLf(text).trim();
  enrichment.answerBlocks = {
    ...enrichment.answerBlocks,
    [filename]: { ...enrichment.answerBlocks?.[filename], [hashOf(block)]: { addedAt, length: block.length } },
  };
}

/** Both sides' records, each block with its latest time. Entries of a peer that are not valid are left out. */
export function mergeAnswerBlocks(local, remote) {
  const merged = {};
  for (const side of [local, remote].filter(isPlainObject)) {
    for (const [filename, blocks] of Object.entries(side)) {
      if (!documentFilenameSchema.safeParse(filename).success || !isPlainObject(blocks)) continue;
      for (const [hash, value] of Object.entries(blocks)) {
        const { data: block } = answerBlockSchema.safeParse(value);
        if (!block || !/^[a-f0-9]{64}$/.test(hash)) continue;
        merged[filename] ??= {};
        if (compareNewerWins(block.addedAt, merged[filename][hash]?.addedAt)) merged[filename][hash] = block;
      }
    }
  }
  return merged;
}

/** The blocks of `wanted` (`[hash, { length }]` entries) that stand on whole lines of `text`, by hash. */
function findBlocks(text, wanted) {
  const hashes = new Set(wanted.map(([hash]) => hash));
  const lengths = new Set(wanted.map(([, { length }]) => length));
  const found = new Map();
  const content = withLf(text);
  for (let start = 0; start < content.length;) {
    for (const length of lengths) {
      const end = start + length;
      if (end > content.length || (end < content.length && content[end] !== '\n')) continue;
      const block = content.slice(start, end);
      const hash = hashOf(block);
      if (hashes.has(hash)) found.set(hash, block);
    }
    const lineEnd = content.indexOf('\n', start);
    start = lineEnd < 0 ? content.length : lineEnd + 1;
  }
  return found;
}

/** The blocks in the text of `from` that `to` has never had, the oldest first. */
function unseenBlocks(from, to) {
  // An answer given again after `to` last had it is a new one.
  const unseen = Object.entries(from.blocks).filter(([hash, { addedAt }]) => compareNewerWins(addedAt, to.blocks[hash]?.addedAt));
  if (!unseen.length) return [];
  const found = findBlocks(from.text, unseen);
  const present = findBlocks(to.text, unseen);
  return unseen
    .filter(([hash]) => found.has(hash) && !present.has(hash))
    .sort(([a, { addedAt: aAt }], [b, { addedAt: bAt }]) => parseTsMs(aAt) - parseTsMs(bAt) || (a < b ? -1 : 1))
    .map(([hash]) => found.get(hash));
}

const appendBlock = (text, block) => `${text}${text.endsWith('\n') ? '' : '\n'}\n${block}\n\n`;

/**
 * Merge two copies of a document, each `{ text, stamp, blocks }` with the time of its text and its own record. The
 * newer text wins, with the other side's unseen answers at its end. Both machines get the same result, so it does not
 * depend on which one is `local`. `stamp` is null unless answers were added: then it is one step after the newer text,
 * so a third machine, or one on a version without this record, takes the joined text over the text it was made from.
 */
export function mergeAnswerDocuments(local, remote) {
  const remoteNewer = compareNewerWins(remote.stamp, local.stamp);
  const localNewer = compareNewerWins(local.stamp, remote.stamp);
  const toRemote = localNewer ? [] : unseenBlocks(local, remote);
  const toLocal = remoteNewer ? [] : unseenBlocks(remote, local);
  // Two texts of the same time stay as they are, unless there are answers to join: then both machines start from one.
  const joins = toRemote.length + toLocal.length > 0;
  const fromPeer = remoteNewer || (!localNewer && joins && remote.text > local.text);
  const [base, added] = fromPeer ? [remote, toRemote] : [local, toLocal];
  return {
    text: added.reduce(appendBlock, base.text),
    stamp: added.length ? new Date((parseTsMs(base.stamp) ?? 0) + 1).toISOString() : null,
    fromPeer,
  };
}
