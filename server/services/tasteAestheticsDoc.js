/**
 * AESTHETICS.md rendering and publication for the taste questionnaire.
 */

import { readFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWrite, PATHS } from '../lib/fileUtils.js';
import { escapeRegExp } from '../lib/textUtils.js';
import { MEMORY_HEADINGS, renderedLines, renderTasteMemory } from '../lib/digitalTwin/tasteMemory.js';
import { TASTE_SECTIONS, resolveQuestionText } from '../lib/digitalTwin/tasteSections.js';
import { loadMeta, saveMeta, withMetaLock } from './digitalTwin/digital-twin-meta.js';
import { ensureDocumentInMeta } from './digitalTwin/digital-twin-helpers.js';

const DIGITAL_TWIN_DIR = PATHS.digitalTwin;
const AESTHETICS_DOC = 'AESTHETICS.md';

// Peer sync replaces a document body whose peer stamp is strictly newer, so every
// AESTHETICS.md write must stamp its meta entry in the same meta-locked section.
// Callers hold the backup lease outside the taste queue
// (lock order: backup lease → taste queue → meta lock; sync takes the taste
// queue outside the meta lock).
//
// The taste-profile write already committed before this helper runs. Publication
// stamps a private meta clone and, if that save fails, puts the previous
// markdown bytes back (or removes a file this attempt created). The hot cache
// stays on the persisted record because loadMeta returns that object and
// saveMeta replaces it only after the write lands. A retry then appends the
// already-saved answer once onto the restored document.
// A write that returns UNCHANGED leaves the stamp alone, so two machines that hold the same text stop there.
const UNCHANGED = Symbol('unchanged');
const publishAestheticsDoc = (write) => withMetaLock(async () => {
  const targetPath = join(DIGITAL_TWIN_DIR, AESTHETICS_DOC);
  const previousContent = await readAestheticsBytes(targetPath);
  const wrote = await write();
  if (wrote === UNCHANGED) return;
  try {
    const meta = structuredClone(await loadMeta());
    ensureDocumentInMeta(meta, AESTHETICS_DOC, 'Aesthetic Preferences', 'creative');
    await saveMeta(meta);
  } catch (err) {
    if (wrote) await restoreAestheticsBytes(targetPath, previousContent);
    throw err;
  }
});

async function readAestheticsBytes(targetPath) {
  try {
    return await readFile(targetPath);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function restoreAestheticsBytes(targetPath, previousContent) {
  try {
    if (previousContent === null) await unlink(targetPath);
    else await atomicWrite(targetPath, previousContent, { mode: 0o600, dirMode: 0o700 });
  } catch (restoreErr) {
    console.error(`❌ Taste aesthetics restore failed: ${restoreErr.message}`);
  }
}

export const appendToAestheticsDoc = (...args) => publishAestheticsDoc(() => appendToAestheticsFile(...args));

async function appendToAestheticsFile(config, questionText, answer, blocks) {
  const targetPath = join(DIGITAL_TWIN_DIR, AESTHETICS_DOC);
  const current = (await readAestheticsBytes(targetPath))?.toString('utf-8') ?? `${TITLE}\n\n`;
  const content = insertAnswer(current, config.label, questionText, answer, blocks);
  if (content === current) return false;
  await atomicWrite(targetPath, content, { mode: 0o600, dirMode: 0o700 });
  return true;
}

/** Index of `heading` standing as a whole line, or -1. */
const headingIndex = (text, heading) => text.search(new RegExp(`^${escapeRegExp(heading)}[ \t\r]*$`, 'm'));

/** The `{ question, answer }` of each stored answer in the given `sections` maps. */
export const answerBlocks = (...sectionMaps) => sectionMaps.flatMap((sections) => Object.entries(sections ?? {}))
  .flatMap(([sectionId, section]) => (Array.isArray(section?.responses) ? section.responses : [])
    .filter((response) => typeof response?.answer === 'string' && response.answer)
    .map((response) => ({ question: resolveQuestionText(sectionId, response), answer: response.answer })));

/** Pattern source for the lines of `text` with either line end. */
const linesPattern = (text) => text.split(/\r?\n/).map(escapeRegExp).join('\\r?\\n');

/**
 * `text` with each answer of `blocks` under its question heading blanked at the same length, so the
 * `## ` and `### ` lines of an answer are not read as headings. Indexes hold for `text` too.
 */
function maskAnswers(text, blocks) {
  // Longest first: one answer can be the first lines of another.
  return [...blocks].sort((a, b) => b.answer.length - a.answer.length).reduce((masked, { question, answer }) => {
    const block = new RegExp(`(^### ${escapeRegExp(question)}\\r?\\n\\r?\\n)(${linesPattern(answer)})(?=\\r?$)`, 'gm');
    return masked.replace(block, (_, heading, found) => heading + '_'.repeat(found.length));
  }, text);
}

/** `document` with the block of one answer under its section heading. `blocks` are the stored answers. */
function insertAnswer(document, label, questionText, answer, blocks) {
  const sectionHeader = `## ${label}`;
  const entry = `### ${questionText}\n\n${answer}\n\n`;

  // A last line the user left open would otherwise run into the next heading.
  let content = document.endsWith('\n') ? document : `${document}\n\n`;

  // Headings are looked for in the masked text; the edits are made to `content`.
  let masked = maskAnswers(content, blocks);

  // Add section header if not present
  if (headingIndex(masked, sectionHeader) < 0) {
    const added = `\n${sectionHeader}\n\n`;
    content += added;
    masked += added;
  }

  // Insert after the section header.
  const headerIdx = headingIndex(masked, sectionHeader);
  const afterHeader = headerIdx + sectionHeader.length;
  const nextSection = masked.indexOf('\n## ', afterHeader);
  // The end is after the newline, so a block added here keeps the blank line above it.
  const sectionEnd = nextSection > -1 ? nextSection + 1 : content.length;

  // An answer edit replaces the question's existing block instead of stacking
  // a second block for the same question under the section.
  const existing = masked.slice(afterHeader, sectionEnd).match(new RegExp(`\n### ${escapeRegExp(questionText)}(\r?\n)\\1`));
  if (existing) {
    const [found, eol] = existing;
    const blockStart = afterHeader + existing.index + 1;
    const answerStart = blockStart + found.length - 1;
    // A retry whose profile row already saved leaves the block and what the user wrote below it.
    // A longer stored answer that starts like this one is still masked here, so it is replaced.
    const same = new RegExp(linesPattern(answer), 'y');
    same.lastIndex = answerStart;
    if (same.test(content) && [undefined, '\r', '\n'].includes(masked[same.lastIndex])) return document;
    const nextEntry = masked.indexOf('\n### ', answerStart);
    const blockEnd = nextEntry > -1 && nextEntry < sectionEnd ? nextEntry + 1 : sectionEnd;
    return content.slice(0, blockStart) + entry.replace(/\r?\n/g, eol) + content.slice(blockEnd);
  }
  return content.slice(0, sectionEnd) + entry + content.slice(sectionEnd);
}

/**
 * Add the block of each answer whose question heading its section lacks. Other text stays as it is,
 * and a missing document stays missing: the user may have deleted it.
 */
export const addMissingAestheticsAnswers = (completedSections, blocks) => publishAestheticsDoc(async () => {
  const targetPath = join(DIGITAL_TWIN_DIR, AESTHETICS_DOC);
  const current = (await readAestheticsBytes(targetPath))?.toString('utf-8') ?? null;
  if (current === null) return UNCHANGED;
  const labels = [...new Set([...Object.keys(TASTE_SECTIONS), ...completedSections.map(([id]) => id)].map(sectionLabel))];
  // A section runs to the next section's heading, because an answer can hold `## ` lines of its own.
  const nextSection = new RegExp(`^(?=## (?:${labels.map(escapeRegExp).join('|')})[ \\t\\r]*$)`, 'm');
  const sectionParts = (text) => maskAnswers(text, blocks).split(nextSection);
  let content = current;
  let parts = sectionParts(content);
  for (const [sectionId, { responses }] of completedSections) {
    const label = sectionLabel(sectionId);
    for (const response of responses) {
      const question = resolveQuestionText(sectionId, response);
      const present = parts.some((part) =>
        headingIndex(part, `## ${label}`) === 0 && headingIndex(part, `### ${question}`) > 0);
      if (present) continue;
      content = insertAnswer(content, label, question, response.answer, blocks);
      parts = sectionParts(content);
    }
  }
  if (content === current) return UNCHANGED;
  await atomicWrite(targetPath, content, { mode: 0o600, dirMode: 0o700 });
  return true;
});

/**
 * Take reset answers out of AESTHETICS.md. Each entry is `{ question, otherSections, answers, keep }`:
 * a block that still reads as one of `answers` loses only that, so text the user wrote below it stays.
 * `keep` is the answer the question has now, whose block stays. Without one, a block the user changed
 * goes up to the next heading. Blocks under an `otherSections` heading are not touched.
 */
export const removeAestheticsAnswers = (entries) => publishAestheticsDoc(async () => {
  const targetPath = join(DIGITAL_TWIN_DIR, AESTHETICS_DOC);
  const current = (await readAestheticsBytes(targetPath))?.toString('utf-8') ?? null;
  if (current === null) return UNCHANGED;
  const content = entries.reduce(takeOutAnswer, current);
  if (content === current) return UNCHANGED;
  await atomicWrite(targetPath, content, { mode: 0o600, dirMode: 0o700 });
  return true;
});

function takeOutAnswer(document, { question, otherSections, answers, keep }) {
  const heading = new RegExp(`### ${escapeRegExp(question)}\\r?\\n`, 'g');
  // Longest first: one answer can be the first lines of another.
  const bodies = [...answers, ...(keep === undefined ? [] : [keep])]
    .sort((a, b) => b.length - a.length)
    .map((answer) => [new RegExp(`\\r?\\n${linesPattern(answer)}(?=[\r\n]|$)`, 'y'), answer !== keep]);
  let content = document;
  let found = heading.exec(content);
  while (found) {
    const at = found.index;
    const start = at + found[0].length;
    const match = bodies.find(([body]) => {
      body.lastIndex = start;
      return body.test(content);
    });
    let end = null;
    if (match) {
      if (match[1]) end = match[0].lastIndex;
    } else if (keep === undefined) {
      const next = content.slice(start).search(/^#{1,3} /m);
      end = next < 0 ? content.length : start + next;
    }
    const isHeading = at === 0 || content[at - 1] === '\n';
    const section = content.slice(0, at).match(/^## .*$/gm)?.at(-1)?.slice(3);
    if (isHeading && end !== null && !otherSections.includes(section)) {
      content = content.slice(0, at) + content.slice(end).replace(/^(?:\r?\n)+/, '');
      heading.lastIndex = at;
    } else heading.lastIndex = at + 1;
    found = heading.exec(content);
  }
  return content;
}

const TITLE = '# Aesthetic Preferences';
// Only the heading and its list: text the user put below the list stays.
const MEMORY_SECTION = new RegExp(`^(${Object.values(MEMORY_HEADINGS).join('|')})\\r?\\n\\r?\\n((?:- .*(?:\\r?\\n|$))+)(?:\\r?\\n)*`, 'gm');
// Versions before the aesthetic memory put a generated summary above the answers, between these exact lines.
const RETIRED_SUMMARY = /^## Taste Profile Summary\r?\n[\s\S]*?^---\r?\n\r?\n(?=## Detailed Responses$)/m;

/** `document` without the lines PortOS wrote for `memories`, and the lines the user added to those lists. */
function takeOutMemory(document, memories) {
  const written = renderedLines(memories);
  const own = { like: [], dislike: [] };
  const rest = document.replace(MEMORY_SECTION, (section, heading, list) => {
    const lines = list.split(/\r?\n/).filter(Boolean);
    const added = lines.filter((line) => !written.has(line));
    // A list without a line of PortOS is a section of the user that happens to have this heading.
    if (added.length === lines.length) return section;
    own[heading === MEMORY_HEADINGS.like ? 'like' : 'dislike'].push(...added);
    return '';
  });
  return { rest, own };
}

/**
 * Put the memory's likes and dislikes first in AESTHETICS.md. The rest of an existing document stays as it is,
 * because the user can edit it. `earlier` are the memories the present document can have been written from.
 * A missing document is created with `completedSections`, or not at all without them.
 */
export const writeAestheticsMemory = (memory, { earlier = [], completedSections = null } = {}) => publishAestheticsDoc(async () => {
  const targetPath = join(DIGITAL_TWIN_DIR, AESTHETICS_DOC);
  const current = (await readAestheticsBytes(targetPath))?.toString('utf-8') ?? null;
  if (current === null && !completedSections) return UNCHANGED;
  const { rest: document, own } = takeOutMemory(current ?? renderAnswers(completedSections), [memory, ...earlier]);
  const likes = renderTasteMemory(memory, { own });
  let rest = document.replace(new RegExp(`^${TITLE}(?:\\r?\\n)+`), '');
  if (likes) rest = rest.replace(RETIRED_SUMMARY, '');
  const content = `${[TITLE, likes, rest.trim()].filter(Boolean).join('\n\n')}\n\n`;
  if (content === (current ?? `${TITLE}\n\n`)) return UNCHANGED;
  await atomicWrite(targetPath, content, { mode: 0o600, dirMode: 0o700 });
  return true;
});

// A section synced from a newer PortOS version has no local definition.
const sectionLabel = (sectionId) => TASTE_SECTIONS[sectionId]?.label || sectionId;

// The layout `insertAnswer` extends.
const renderAnswers = (completedSections) => completedSections.map(([sectionId, { responses }]) => [
  `## ${sectionLabel(sectionId)}`,
  ...responses.map((response) => `### ${resolveQuestionText(sectionId, response)}\n\n${response.answer}`),
].join('\n\n')).join('\n\n');
