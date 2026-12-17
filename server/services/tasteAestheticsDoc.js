/**
 * AESTHETICS.md rendering and publication for the taste questionnaire.
 */

import { readFile, unlink } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { atomicWrite, PATHS } from '../lib/fileUtils.js';
import { TASTE_SECTIONS, resolveQuestionText } from '../lib/digitalTwin/tasteSections.js';
import { loadMeta, saveMeta, withMetaLock } from './digitalTwin/digital-twin-meta.js';
import { ensureDocumentInMeta } from './digitalTwin/digital-twin-helpers.js';

const DIGITAL_TWIN_DIR = PATHS.digitalTwin;
const AESTHETICS_DOC = 'AESTHETICS.md';

// Peer sync replaces a document body whose peer stamp is strictly newer, so every
// AESTHETICS.md write must stamp its meta entry in the same meta-locked section.
// Callers hold the backup lease outside the taste queue, matching live restore
// (lock order: backup lease → taste queue → meta lock; sync takes the taste
// queue outside the meta lock).
//
// The taste-profile write already committed before this helper runs. Publication
// stamps a private meta clone and, if that save fails, puts the previous
// markdown bytes back (or removes a file this attempt created). The hot cache
// stays on the persisted record because loadMeta returns that object and
// saveMeta replaces it only after the write lands. A retry then appends the
// already-saved answer once onto the restored document.
const publishAestheticsDoc = (write) => withMetaLock(async () => {
  const targetPath = join(DIGITAL_TWIN_DIR, AESTHETICS_DOC);
  const previousContent = await readAestheticsBytes(targetPath);
  const wrote = await write();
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
  let content = '';

  if (existsSync(targetPath)) {
    content = await readFile(targetPath, 'utf-8');
  } else {
    content = '# Aesthetic Preferences\n\n';
  }

  const sectionHeader = `## ${config.label}`;
  const entryHeading = `### ${questionText}\n\n`;
  const entry = `${entryHeading}${answer}\n\n`;

  // Add section header if not present
  if (!content.includes(sectionHeader)) {
    content += `\n${sectionHeader}\n\n`;
  }

  // Insert after the section header. A retry whose profile row already saved
  // must not copy the same block again when the body still has it.
  const headerIdx = content.indexOf(sectionHeader);
  const afterHeader = headerIdx + sectionHeader.length;
  const nextSection = content.indexOf('\n## ', afterHeader + 1);
  const sectionEnd = nextSection > -1 ? nextSection : content.length;
  const sectionBody = content.slice(afterHeader, sectionEnd);
  if (sectionBody.includes(entry)) return false;

  // An answer edit replaces the question's existing block instead of stacking
  // a second block for the same question under the section.
  const existingIdx = sectionBody.indexOf(`\n${entryHeading}`);
  if (existingIdx > -1) {
    const blockStart = afterHeader + existingIdx + 1;
    const nextEntry = content.indexOf('\n### ', blockStart + entryHeading.length);
    const blockEnd = nextEntry > -1 && nextEntry < sectionEnd ? nextEntry + 1 : sectionEnd;
    content = content.slice(0, blockStart) + entry + content.slice(blockEnd);
  } else {
    content = content.slice(0, sectionEnd) + entry + content.slice(sectionEnd);
  }

  await atomicWrite(targetPath, content, { mode: 0o600, dirMode: 0o700 });
  return true;
}

export const writeAestheticsDocument = (...args) => publishAestheticsDoc(() => writeAestheticsFile(...args));

async function writeAestheticsFile(profileSummary, completedSections) {
  const targetPath = join(DIGITAL_TWIN_DIR, AESTHETICS_DOC);

  let content = '# Aesthetic Preferences\n\n';
  content += '## Taste Profile Summary\n\n';
  content += profileSummary + '\n\n';
  content += '---\n\n';
  content += '## Detailed Responses\n\n';

  for (const [sectionId, data] of completedSections) {
    // A section synced from a newer PortOS version has no local definition.
    content += `### ${TASTE_SECTIONS[sectionId]?.label || sectionId}\n\n`;

    for (const r of data.responses) {
      content += `**Q: ${resolveQuestionText(sectionId, r)}**\n\n`;
      content += `${r.answer}\n\n`;
    }
  }

  await atomicWrite(targetPath, content, { mode: 0o600, dirMode: 0o700 });
  return true;
}
