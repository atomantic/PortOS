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

async function appendToAestheticsFile(sectionId, config, questionText, answer) {
  const targetPath = join(DIGITAL_TWIN_DIR, AESTHETICS_DOC);
  const current = (await readAestheticsBytes(targetPath))?.toString('utf-8') ?? `${TITLE}\n\n`;
  const content = insertAnswer(current, config.label, questionText, answer);
  if (content === current) return false;
  await atomicWrite(targetPath, content, { mode: 0o600, dirMode: 0o700 });
  return true;
}

/** Index of `heading` standing as a whole line, or -1. */
const headingIndex = (text, heading) => text.search(new RegExp(`^${escapeRegExp(heading)}[ \t\r]*$`, 'm'));

/** `document` with the block of one answer under its section heading. */
function insertAnswer(document, label, questionText, answer) {
  const sectionHeader = `## ${label}`;
  const entryHeading = `### ${questionText}\n\n`;
  const entry = `${entryHeading}${answer}\n\n`;

  // A last line the user left open would otherwise run into the next heading.
  let content = document.endsWith('\n') ? document : `${document}\n\n`;

  // Add section header if not present
  if (headingIndex(content, sectionHeader) < 0) {
    content += `\n${sectionHeader}\n\n`;
  }

  // Insert after the section header. A retry whose profile row already saved
  // must not copy the same block again when the body still has it.
  const headerIdx = headingIndex(content, sectionHeader);
  const afterHeader = headerIdx + sectionHeader.length;
  const nextSection = content.indexOf('\n## ', afterHeader + 1);
  const sectionEnd = nextSection > -1 ? nextSection : content.length;
  const sectionBody = content.slice(afterHeader, sectionEnd);
  if (sectionBody.includes(entry)) return document;

  // An answer edit replaces the question's existing block instead of stacking
  // a second block for the same question under the section.
  const existingIdx = sectionBody.indexOf(`\n${entryHeading}`);
  if (existingIdx > -1) {
    const blockStart = afterHeader + existingIdx + 1;
    const nextEntry = content.indexOf('\n### ', blockStart + entryHeading.length);
    const blockEnd = nextEntry > -1 && nextEntry < sectionEnd ? nextEntry + 1 : sectionEnd;
    return content.slice(0, blockStart) + entry + content.slice(blockEnd);
  }
  return content.slice(0, sectionEnd) + entry + content.slice(sectionEnd);
}

/**
 * Add the block of each answer whose question heading its section lacks. Other text stays as it is,
 * and a missing document stays missing: the user may have deleted it.
 */
export const addMissingAestheticsAnswers = (completedSections) => publishAestheticsDoc(async () => {
  const targetPath = join(DIGITAL_TWIN_DIR, AESTHETICS_DOC);
  const current = (await readAestheticsBytes(targetPath))?.toString('utf-8') ?? null;
  if (current === null) return UNCHANGED;
  const labels = [...new Set([...Object.keys(TASTE_SECTIONS), ...completedSections.map(([id]) => id)].map(sectionLabel))];
  // A section runs to the next section's heading, because an answer can hold `## ` lines of its own.
  const nextSection = new RegExp(`^(?=## (?:${labels.map(escapeRegExp).join('|')})[ \\t\\r]*$)`, 'm');
  let content = current;
  for (const [sectionId, { responses }] of completedSections) {
    const label = sectionLabel(sectionId);
    for (const response of responses) {
      const question = resolveQuestionText(sectionId, response);
      const present = content.split(nextSection).some((part) =>
        headingIndex(part, `## ${label}`) === 0 && headingIndex(part, `### ${question}`) > 0);
      if (!present) content = insertAnswer(content, label, question, response.answer);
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
  const heading = `### ${question}\n`;
  // Longest first: one answer can be the first lines of another.
  const bodies = [...answers, ...(keep === undefined ? [] : [keep])]
    .sort((a, b) => b.length - a.length).map((answer) => [`\n${answer}`, answer !== keep]);
  let content = document;
  let at = content.indexOf(heading);
  while (at > -1) {
    const start = at + heading.length;
    const match = bodies.find(([text]) => content.startsWith(text, start)
      && [undefined, '\n'].includes(content[start + text.length]));
    let end = null;
    if (match) {
      if (match[1]) end = start + match[0].length;
    } else if (keep === undefined) {
      const next = content.slice(start).search(/^#{1,3} /m);
      end = next < 0 ? content.length : start + next;
    }
    const isHeading = at === 0 || content[at - 1] === '\n';
    const section = content.slice(0, at).match(/^## .*$/gm)?.at(-1)?.slice(3);
    if (isHeading && end !== null && !otherSections.includes(section)) {
      content = content.slice(0, at) + content.slice(end).replace(/^\n+/, '');
    } else at += 1;
    at = content.indexOf(heading, at);
  }
  return content;
}

const TITLE = '# Aesthetic Preferences';
// Only the heading and its list: text the user put below the list stays.
const MEMORY_SECTION = new RegExp(`^(${Object.values(MEMORY_HEADINGS).join('|')})\\n\\n((?:- .*(?:\\n|$))+)\\n*`, 'gm');
// Versions before the aesthetic memory put a generated summary above the answers, between these exact lines.
const RETIRED_SUMMARY = /^## Taste Profile Summary\n[\s\S]*?^---\n\n(?=## Detailed Responses$)/m;

/** `document` without the lines PortOS wrote for `memories`, and the lines the user added to those lists. */
function takeOutMemory(document, memories) {
  const written = renderedLines(memories);
  const own = { like: [], dislike: [] };
  const rest = document.replace(MEMORY_SECTION, (section, heading, list) => {
    const lines = list.split('\n').filter(Boolean);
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
  let rest = document.replace(new RegExp(`^${TITLE}\\n+`), '');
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
