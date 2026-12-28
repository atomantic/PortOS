/**
 * Taste Questionnaire Service
 *
 * Manages a conversational questionnaire for building an aesthetic taste profile.
 * Covers movies, music, visual art, architecture, and food preferences
 * with branching follow-up questions based on responses.
 */

import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { v4 as uuidv4 } from '../lib/uuid.js';
import { atomicWrite, ensureDir, readJSONFile, safeJSONParse, unreadableStoreError, PATHS } from '../lib/fileUtils.js';
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';
import { trimContextWithUsage } from '../lib/contextBudget.js';
import { MAX_TWIN_CONTENT_CHARS } from '../lib/digitalTwin/inputLimits.js';
import { isPlainObject } from '../lib/objects.js';
import { compareNewerWins, parseTsMs } from '../lib/lwwTimestamp.js';
// `resolveTextProvider`, not `resolveAPIProvider`: every provider resolved here
// goes straight to `callProviderAISimple`, which is the one path that can run a
// ChatGPT-subscription record as a bounded text call. Callers that hand their
// provider to the prompt runner must keep using the API-only resolver (#5590).
import { resolveTextProvider, callProviderAISimple } from './aiProvider.js';
import { ServerError } from '../lib/errorHandler.js';
import { withBackupAssetPublication } from '../lib/backupSnapshotBoundary.js';
import {
  TASTE_SECTIONS, findQuestionDef, resolveQuestionText, sectionQuestionTexts, answeredAfter, answerStamp,
} from '../lib/digitalTwin/tasteSections.js';
import { emptyTasteMemory, liveEntries } from '../lib/digitalTwin/tasteMemory.js';
import { loadMeta, withMetaLock } from './digitalTwin/digital-twin-meta.js';
import {
  addMissingAestheticsAnswers, answerBlocks, appendToAestheticsDoc, removeAestheticsAnswers, writeAestheticsMemory,
} from './tasteAestheticsDoc.js';
import { PROVIDERS_PAGE_BREADCRUMB } from '../lib/navManifest.js';
import { purgeRunsAfterDelete } from './privacy/runPurge.js';

// Existing importers read the section catalog from this module.
export { TASTE_SECTIONS };

const DIGITAL_TWIN_DIR = PATHS.digitalTwin;
const TASTE_PROFILE_FILE = join(DIGITAL_TWIN_DIR, 'taste-profile.json');
const NO_API_PROVIDER_HINT = `No API-based AI provider is configured. Open ${PROVIDERS_PAGE_BREADCRUMB} (e.g. LM Studio, OpenAI, Anthropic) and add one — CLI providers like Claude Code can't run this analysis.`;

function now() {
  return new Date().toISOString();
}

/** Now, or just past the latest of `stamps` when one is ahead of this machine's clock. */
function stampAfter(stamps) {
  const floor = Math.max(0, ...stamps.map((stamp) => parseTsMs(stamp) ?? 0));
  return new Date(Math.max(Date.now(), floor + 1)).toISOString();
}

// =============================================================================
// DATA ACCESS
// =============================================================================

// taste-profile.json has exactly one write owner: this module. Every
// read-modify-write cycle — local answers, section resets, summary writes, and
// federation merges from digital-twin-sync.js — runs inside this single
// file-wide queue, re-reads the durable file there, and publishes the cache only
// after its write lands. An LLM call never runs inside the queue: summaries
// capture their transcript, release it for the provider call, and re-enter to
// verify the inputs are unchanged before saving (#9785).
const queueProfileWrite = createFileWriteQueue();

// The cache is only ever assigned inside the queue (cold load or post-write
// publish), so a reader's stale disk read can never overwrite a newer write.
let profileCache = null;

export function invalidateCache() {
  profileCache = null;
}

function createDefaultProfile() {
  const profile = {
    version: '1.0.0',
    createdAt: null,
    updatedAt: null,
    sections: {},
    profileSummary: null,
    lastSessionAt: null
  };
  for (const sectionId of Object.keys(TASTE_SECTIONS)) {
    profile.sections[sectionId] = { status: 'pending', responses: [], summary: null };
  }
  return profile;
}

async function loadTasteProfile() {
  if (profileCache) return profileCache;
  return queueProfileWrite(async () => {
    if (profileCache) return profileCache;
    profileCache = existsSync(TASTE_PROFILE_FILE)
      ? safeJSONParse(await readFile(TASTE_PROFILE_FILE, 'utf-8'), createDefaultProfile())
      : createDefaultProfile();
    return profileCache;
  });
}

// Read the durable profile for a mutation. Unlike the tolerant display read, a
// present-but-corrupt file throws: rewriting defaults over it would erase every
// stored answer. Call only from inside `queueProfileWrite`.
async function readProfileForMutation() {
  const raw = await readJSONFile(TASTE_PROFILE_FILE, null, { strict: true });
  if (raw === null) return createDefaultProfile();
  if (!isPlainObject(raw)) throw unreadableStoreError(TASTE_PROFILE_FILE);
  if (!isPlainObject(raw.sections)) raw.sections = {};
  return raw;
}

// Persist and publish. `touch: false` keeps a merged record's own `updatedAt`,
// which the federation merge uses as its LWW clock. Call only from inside the queue.
async function writeTasteProfile(profile, { touch = true } = {}) {
  if (!existsSync(DIGITAL_TWIN_DIR)) {
    await ensureDir(DIGITAL_TWIN_DIR, { mode: 0o700 });
  }
  if (touch) profile.updatedAt = now();
  await atomicWrite(TASTE_PROFILE_FILE, profile, { mode: 0o600, dirMode: 0o700 });
  profileCache = profile;
}

// Answers an edit replaced whose document write has not succeeded. AESTHETICS.md can still hold
// them, and the profile no longer does.
const unpublishedAnswers = new Map();

/** Every answer AESTHETICS.md can hold: the stored ones of `sectionMaps` and the unpublished ones. */
const knownAnswerBlocks = (...sectionMaps) => [...answerBlocks(...sectionMaps), ...[...unpublishedAnswers.values()].flat()];

function mutateTasteProfile(fn) {
  return queueProfileWrite(async () => fn(await readProfileForMutation()));
}

/**
 * Apply a federation merge to the current profile under the file-wide mutation
 * boundary. `merge(local)` receives the durable record (null when absent) and
 * returns `{ merged, changed }` — digital-twin-sync passes its `mergeTaste`, so
 * the wire semantics stay owned there. Returns whether anything was written.
 */
export function applyTasteProfileMerge(merge) {
  return queueProfileWrite(async () => {
    const local = await readJSONFile(TASTE_PROFILE_FILE, null, { strict: true });
    const { merged, changed } = merge(local);
    if (!changed) return false;
    await writeTasteProfile(merged, { touch: false });
    return true;
  });
}

/** The aesthetic memory, with the entries that are kept as deleted. */
export async function readTasteMemory() {
  return (await loadTasteProfile()).memory || emptyTasteMemory();
}

/**
 * Change the aesthetic memory and the likes and dislikes in AESTHETICS.md with it.
 * `change(memory)` gets the durable memory and returns the next one; when it throws, nothing is written.
 * The backup lease is taken outside the taste queue, as in every other taste write.
 */
export function changeTasteMemory(change) {
  return withBackupAssetPublication(() => mutateTasteProfile(async (profile) => {
    const before = profile.memory || emptyTasteMemory();
    profile.memory = change(before);
    await writeTasteProfile(profile);
    await writeAestheticsMemory(profile.memory, { earlier: [before], completedSections: sectionsWithResponses(profile) });
  }));
}

/** The questionnaire sections as they are now, to compare with after a sync. */
export async function readTasteSections() {
  return (await loadTasteProfile()).sections;
}

/**
 * What AESTHETICS.md must lose for a reset section. `sides` are copies of the section
 * from before the reset reached them; `section` is the current one. `asked` names
 * questions whose blocks go even when no side holds an answer to them.
 */
function resetAnswerEntries(sectionId, section, sides, asked = []) {
  const current = new Map((section.responses || []).map((r) => [resolveQuestionText(sectionId, r), r.answer]));
  const stale = sides.flatMap((side) => side?.responses || []).filter((r) => !answeredAfter(r, section.resetAt));
  const questions = new Set([...asked, ...stale.map((r) => resolveQuestionText(sectionId, r))]);
  // Two sections can ask the same personalized question, so a block under another section's heading stays.
  const otherSections = Object.entries(TASTE_SECTIONS).filter(([id]) => id !== sectionId).map(([, { label }]) => label);
  return [...questions].map((question) => ({
    question,
    otherSections,
    answers: stale.filter((r) => resolveQuestionText(sectionId, r) === question).map((r) => r.answer),
    keep: current.get(question),
  }));
}

/**
 * Bring AESTHETICS.md in line after a sync: the document that won may be the peer's, written from the peer's memory,
 * or one that never saw a section reset or an answer. `memories` and `sections` are this machine's before the sync and
 * the peer's; `documentReceived` says the sync wrote the peer's AESTHETICS.md here.
 */
export function publishMergedTasteDocument({ memories, sections, documentReceived }) {
  return withBackupAssetPublication(() => mutateTasteProfile(async (profile) => {
    const reset = Object.entries(profile.sections).filter(([, section]) => section?.resetAt);
    await removeAestheticsAnswers(reset.flatMap(([id, section]) =>
      resetAnswerEntries(id, section, sections.map((side) => side?.[id]))));
    // A heading the user removed by hand stays out unless the sync brought a document or changed answers.
    const answersChanged = Object.entries(profile.sections).some(([id, section]) =>
      responsesFingerprint(section?.responses) !== responsesFingerprint(sections[0]?.[id]?.responses));
    if (documentReceived || answersChanged) {
      // The document can hold an answer from before the sync, from either machine.
      await addMissingAestheticsAnswers(sectionsWithResponses(profile), knownAnswerBlocks(profile.sections, ...sections));
    }
    if (profile.memory) await writeAestheticsMemory(profile.memory, { earlier: memories });
  }));
}

// Order-insensitive identity of a transcript's inputs: the federation merge
// re-sorts responses by questionId, which must not read as an answer change.
function responsesFingerprint(responses) {
  return JSON.stringify((Array.isArray(responses) ? responses : [])
    .map(r => [r?.questionId ?? null, r?.answer ?? null])
    .sort(([a], [b]) => String(a).localeCompare(String(b))));
}

function sectionsWithResponses(profile) {
  return Object.entries(profile.sections).filter(([, data]) => data?.responses?.length > 0);
}

function staleSummaryError(scopeLabel) {
  console.warn(`⚠️ Taste summary discarded: ${scopeLabel} answers changed during generation`);
  return new ServerError(
    `${scopeLabel} taste answers changed while the summary was generating. Generate the summary again to include the latest answers.`,
    { status: 409, code: 'TASTE_SUMMARY_STALE' }
  );
}

function buildTranscript(sectionId, responses) {
  return responses.map(r => {
    return `Q: ${resolveQuestionText(sectionId, r)}\nA: ${r.answer}`;
  }).join('\n\n');
}

// =============================================================================
// PUBLIC API
// =============================================================================

/**
 * Get the full taste profile status — sections, progress, summary
 */
export async function getTasteProfile() {
  const profile = await loadTasteProfile();
  const sections = Object.entries(TASTE_SECTIONS).map(([id, config]) => {
    const sectionData = profile.sections[id] || { status: 'pending', responses: [], summary: null };
    const totalCoreQuestions = config.questions.length;
    const answeredCore = sectionData.responses.filter(r => r.questionId.includes('-core-')).length;
    const answeredFollowUps = sectionData.responses.filter(r => r.questionId.includes('-fu-')).length;

    return {
      id,
      label: config.label,
      description: config.description,
      icon: config.icon,
      color: config.color,
      status: sectionData.status,
      progress: {
        coreAnswered: answeredCore,
        coreTotal: totalCoreQuestions,
        followUpsAnswered: answeredFollowUps,
        percentage: totalCoreQuestions > 0 ? Math.round((answeredCore / totalCoreQuestions) * 100) : 0
      },
      summary: sectionData.summary,
      summaryOutdated: Boolean(sectionData.summary && sectionData.summaryAt)
        && sectionData.responses.some((r) => compareNewerWins(answerStamp(r), sectionData.summaryAt))
    };
  });

  const completedCount = sections.filter(s => s.status === 'completed').length;

  return {
    sections,
    completedCount,
    totalSections: sections.length,
    overallPercentage: Math.round((completedCount / sections.length) * 100),
    // The generated summary of older versions, until the memory says more than it does.
    profileSummary: liveEntries(profile.memory).length ? null : profile.profileSummary,
    lastSessionAt: profile.lastSessionAt
  };
}

/**
 * Build progress for a taste question.
 * `current` is the 1-based index among *core* questions (not total responses),
 * so the UI can show "Question 2 of 3" even after follow-ups inflate the response list.
 */
function buildQuestionProgress(config, sectionData, coreQuestion) {
  const coreIndex = config.questions.findIndex(cq => cq.id === coreQuestion.id);
  return {
    current: coreIndex >= 0 ? coreIndex + 1 : sectionData.responses.length + 1,
    coreTotal: config.questions.length,
    totalAnswered: sectionData.responses.length
  };
}

/**
 * Get the next question for a section.
 * Returns core questions in order, interleaved with pending triggered follow-ups.
 */
export async function getNextQuestion(sectionId) {
  if (!TASTE_SECTIONS[sectionId]) return null;
  return getNextQuestionInternal(sectionId, await loadTasteProfile());
}

function getSkippedFollowUpIds(section) {
  return Array.isArray(section?.skippedFollowUpIds) ? section.skippedFollowUpIds : [];
}

function getNextQuestionInternal(sectionId, profile) {
  const config = TASTE_SECTIONS[sectionId];

  const sectionData = profile.sections[sectionId] || { responses: [] };
  const answeredIds = new Set(sectionData.responses.map(r => r.questionId));
  const skippedIds = new Set(getSkippedFollowUpIds(sectionData));

  // First: serve unanswered core questions in order
  for (const q of config.questions) {
    if (!answeredIds.has(q.id)) {
      return {
        questionId: q.id,
        section: sectionId,
        sectionLabel: config.label,
        text: q.text,
        type: q.type,
        isFollowUp: false,
        progress: buildQuestionProgress(config, sectionData, q)
      };
    }

    // Check for triggered follow-ups for this core question
    const coreResponse = sectionData.responses.find(r => r.questionId === q.id);
    if (!coreResponse) continue;

    for (const fu of q.followUps) {
      if (answeredIds.has(fu.id) || skippedIds.has(fu.id)) continue;
      const pattern = new RegExp(fu.trigger, 'i');
      if (pattern.test(coreResponse.answer)) {
        return {
          questionId: fu.id,
          section: sectionId,
          sectionLabel: config.label,
          text: fu.text,
          type: 'text',
          isFollowUp: true,
          triggeredBy: q.id,
          progress: buildQuestionProgress(config, sectionData, q)
        };
      }
    }
  }

  return null;
}

/**
 * Submit an answer for a taste question.
 */
export async function submitAnswer(sectionId, questionId, answer, { source, generatedQuestion, identityContextUsed } = {}) {
  const config = TASTE_SECTIONS[sectionId];
  if (!config) throw new Error(`Unknown taste section: ${sectionId}`);

  // Acquire the backup asset publication lease outside the taste profile queue so
  // the lock order (backup lease → taste queue → meta lock) is the same everywhere.
  const { sectionStatus, totalResponses } = await withBackupAssetPublication(() => mutateTasteProfile(async (profile) => {
    if (!profile.sections[sectionId]) {
      profile.sections[sectionId] = { status: 'pending', responses: [], summary: null };
    }
    const section = profile.sections[sectionId];

    // Prevent duplicate answers
    const existing = section.responses.find(r => r.questionId === questionId);
    let stored = existing;
    // A summary from an older version has no time. It covers the answers stored before this one.
    if (section.summary && !section.summaryAt) {
      const latest = Math.max(0, ...section.responses.map((r) => parseTsMs(answerStamp(r)) ?? 0));
      section.summaryAt = new Date(latest).toISOString();
    }
    // The new stamp must sort after the reset, the summary and the answer it replaces.
    const stamp = stampAfter([section.resetAt, section.summaryAt, existing && answerStamp(existing)]);
    const key = `${sectionId}/${questionId}`;
    if (existing) {
      const replaced = { question: resolveQuestionText(sectionId, existing), answer: existing.answer };
      unpublishedAnswers.set(key, [...(unpublishedAnswers.get(key) || []), replaced]);
      existing.answer = answer;
      existing.updatedAt = stamp;
      if (source) existing.source = source;
      if (generatedQuestion && !existing.generatedQuestion) existing.generatedQuestion = generatedQuestion;
    } else {
      const responseEntry = {
        questionId,
        answer,
        answeredAt: stamp
      };
      if (source) responseEntry.source = source;
      if (generatedQuestion) responseEntry.generatedQuestion = generatedQuestion;
      if (identityContextUsed) responseEntry.identityContextUsed = identityContextUsed;
      section.responses.push(responseEntry);
      stored = responseEntry;
    }

    if (!profile.createdAt) profile.createdAt = now();
    profile.lastSessionAt = now();

    section.status = getNextQuestionInternal(sectionId, profile) ? 'in_progress' : 'completed';

    await writeTasteProfile(profile);

    // Also update the AESTHETICS.md document with the response — inside the
    // boundary, since it is a read-modify-write of its own.
    await appendToAestheticsDoc(config, resolveQuestionText(sectionId, stored), answer, knownAnswerBlocks(profile.sections));
    unpublishedAnswers.delete(key);

    return { sectionStatus: section.status, totalResponses: section.responses.length };
  }));

  console.log(`🎨 Taste answer submitted: ${sectionId}/${questionId} (${totalResponses} responses)`);

  const nextQuestion = await getNextQuestion(sectionId);
  return {
    section: sectionId,
    questionId,
    sectionStatus,
    totalResponses,
    nextQuestion
  };
}

/**
 * Skip the pending triggered follow-up without recording an answer.
 */
export async function skipFollowUp(sectionId, questionId) {
  if (!findQuestionDef(sectionId, questionId)?.trigger) {
    throw new ServerError('Only triggered follow-up questions can be skipped', {
      status: 400,
      code: 'VALIDATION_ERROR'
    });
  }
  return mutateTasteProfile(async (profile) => {
    const section = profile.sections[sectionId];
    const skippedIds = getSkippedFollowUpIds(section);
    const pending = getNextQuestionInternal(sectionId, profile);
    if (skippedIds.includes(questionId)) return { nextQuestion: pending };
    if (pending?.questionId !== questionId) {
      throw new ServerError('This follow-up is no longer the current question. Reopen the section to continue.', {
        status: 409,
        code: 'TASTE_QUESTION_STALE'
      });
    }

    section.skippedFollowUpIds = [...skippedIds, questionId];
    const nextQuestion = getNextQuestionInternal(sectionId, profile);
    section.status = nextQuestion ? 'in_progress' : 'completed';
    profile.lastSessionAt = now();
    await writeTasteProfile(profile);
    return { nextQuestion };
  });
}

/**
 * Generate a taste profile summary for a section using AI.
 */
export async function generateSectionSummary(sectionId, providerId, model) {
  const config = TASTE_SECTIONS[sectionId];
  if (!config) throw new Error(`Unknown taste section: ${sectionId}`);

  // Phase 1: capture an immutable transcript and the fingerprint of its inputs.
  const { transcript, fingerprint } = await mutateTasteProfile(async (profile) => {
    const responses = profile.sections[sectionId]?.responses;
    if (!responses?.length) {
      throw new Error(`No responses to summarize for section: ${sectionId}`);
    }
    return { transcript: buildTranscript(sectionId, responses), fingerprint: responsesFingerprint(responses) };
  });

  const provider = await resolveTextProvider(providerId);
  if (!provider) throw new Error(NO_API_PROVIDER_HINT);

  const modelId = model || provider.defaultModel;

  const prompt = `Analyze the following taste/preference interview responses about ${config.label} and produce a structured profile summary. Extract concrete preferences, patterns, anti-preferences, and aesthetic principles. Be specific — cite actual examples they mentioned.

## Interview Transcript

${transcript}

## Output Format

Respond with a concise profile in this exact structure:

### ${config.label} Profile

**Core Preferences:**
- [Specific preference 1]
- [Specific preference 2]
- ...

**Anti-Preferences (Actively Dislikes):**
- [What they avoid and why]

**Key Patterns:**
- [Recurring theme or principle]

**In Their Words:**
- [1-2 direct quotes that capture their taste]`;

  const result = await callProviderAISimple(provider, modelId, prompt, {
    // A creative source (lib/creativeLatitude.js): the whole point is to cite
    // the named films/albums/artists the user mentioned; a model that
    // genericizes them produces a useless profile.
    source: 'taste-summary',
    temperature: 0.3,
    max_tokens: 1000,
    op: `taste-summary:${sectionId}`,
    opLabel: `Generating ${config.label} taste summary`
  });

  if (result.error) throw new Error(`AI analysis failed: ${result.error}`);

  const summary = result.text?.trim();
  if (!summary) throw new Error('AI returned empty summary');

  // Phase 2: the provider call ran outside the queue, so answers may have
  // changed (a local edit, a reset, or an accepted peer sync). Save onto the
  // CURRENT record only when this summary still describes it.
  await mutateTasteProfile(async (profile) => {
    const section = profile.sections[sectionId];
    if (responsesFingerprint(section?.responses) !== fingerprint) throw staleSummaryError(config.label);
    section.summary = summary;
    section.summaryAt = stampAfter(section.responses.map(answerStamp));
    await writeTasteProfile(profile);
  });

  console.log(`🎨 Taste summary generated for ${sectionId}`);

  return { section: sectionId, summary };
}

/**
 * Get all responses for a section (for review/editing)
 */
export async function getSectionResponses(sectionId) {
  const config = TASTE_SECTIONS[sectionId];
  if (!config) throw new Error(`Unknown taste section: ${sectionId}`);

  const profile = await loadTasteProfile();
  const sectionData = profile.sections[sectionId] || { responses: [] };

  return sectionData.responses.map(r => {
    const isPersonalized = r.questionId.includes('-p25-') || r.source === 'personalized';
    return {
      questionId: r.questionId,
      questionText: resolveQuestionText(sectionId, r),
      answer: r.answer,
      isFollowUp: r.questionId.includes('-fu-'),
      isPersonalized,
      ...(r.identityContextUsed && { identityContextUsed: r.identityContextUsed }),
      answeredAt: r.answeredAt
    };
  });
}

export const purgeTasteAnswerRuns = () => purgeRunsAfterDelete(/^(taste-summary|taste-deep-question)$/, 'Taste');

/**
 * Reset a section: clear its answers here and in AESTHETICS.md. `resetAt` carries the reset to other machines.
 */
export async function resetSection(sectionId) {
  // Same lock order as `submitAnswer`.
  await withBackupAssetPublication(() => mutateTasteProfile(async (profile) => {
    const before = profile.sections[sectionId];
    if (!before && !TASTE_SECTIONS[sectionId]) return;
    // Past every answer it clears and the reset before it: a peer with a fast clock may have stamped either.
    const resetAt = stampAfter([before?.resetAt, ...(before?.responses || []).map(answerStamp)]);
    const section = { status: 'pending', responses: [], summary: null, resetAt };
    profile.sections[sectionId] = section;
    await writeTasteProfile(profile);
    // The answers name the personalized headings. Put them back when the document
    // cannot be written, so another reset still finds them.
    await removeAestheticsAnswers(resetAnswerEntries(sectionId, section, [before], sectionQuestionTexts(sectionId))).catch(async (err) => {
      profile.sections[sectionId] = before;
      await writeTasteProfile(profile);
      throw err;
    });
    console.log(`🎨 Taste section reset: ${sectionId}`);
  }));
  await purgeTasteAnswerRuns();
  return { section: sectionId, status: 'reset' };
}

// =============================================================================
// PERSONALIZED QUESTION GENERATION
// =============================================================================

const IDENTITY_DOCS = ['BOOKS.md', 'AUDIO.md', 'MUSIC.md', 'MOVIES.md', 'CREATIVE.md', 'PREFERENCES.md', 'PERSONALITY.md'];
const CONTEXT_SEPARATOR = '\n\n---\n\n';

/**
 * Aggregate identity context from digital twin documents for personalized prompting.
 */
async function aggregateIdentityContext(sectionId) {
  const sources = [];

  // A switched-off document must never reach the provider. The lock makes an
  // unreadable meta.json throw instead of serving defaults that list nothing.
  const meta = await withMetaLock(loadMeta);
  const disabled = new Set(
    (Array.isArray(meta.documents) ? meta.documents : [])
      .filter(d => d?.enabled === false)
      .map(d => d.filename)
  );

  // Read identity documents in their established priority order.
  for (const docName of IDENTITY_DOCS) {
    if (disabled.has(docName)) continue;
    const docPath = join(DIGITAL_TWIN_DIR, docName);
    if (!existsSync(docPath)) continue;
    const content = await readFile(docPath, 'utf-8');
    if (content.trim().length > 0) {
      sources.push({ name: docName, heading: docName, content });
    }
  }

  const enrichmentSummary = Object.entries(meta.enrichment?.questionsAnswered || {})
    .filter(([, count]) => count > 0)
    .map(([cat, count]) => `${cat}: ${count} answers`)
    .join(', ');
  if (enrichmentSummary) {
    sources.push({ name: 'enrichment', heading: 'Enrichment Progress', content: enrichmentSummary });
  }

  // Read existing taste responses from other completed sections
  const profile = await loadTasteProfile();
  for (const [sid, sectionData] of Object.entries(profile.sections)) {
    if (sid === sectionId || !sectionData.responses?.length) continue;
    const config = TASTE_SECTIONS[sid];
    if (!config) continue;
    const excerpt = sectionData.responses.slice(0, 3).map(r => {
      return `Q: ${resolveQuestionText(sid, r)}\nA: ${r.answer.slice(0, 300)}`;
    }).join('\n\n');
    if (excerpt) {
      sources.push({ name: `taste:${sid}`, heading: `Taste: ${config.label}`, content: excerpt });
    }
  }

  let context = '';
  let remaining = MAX_TWIN_CONTENT_CHARS;
  const sourcesUsed = sources.map(({ name, heading, content }) => {
    const prefix = `${context ? CONTEXT_SEPARATOR : ''}## ${heading}\n`;
    const { text, sentChars } = trimContextWithUsage(content, remaining - prefix.length);
    if (text) context += prefix + text;
    // Keep the ordered prefix of sources and report everything beyond the first cut.
    remaining = sentChars < content.length ? 0 : MAX_TWIN_CONTENT_CHARS - context.length;
    return { name, chars: content.length, sentChars };
  });
  return { context, sourcesUsed };
}

/**
 * Generate a personalized follow-up question for a taste section using LLM.
 *
 * Returns `{ question, reason }` — never a bare null. A failed provider call and
 * a legitimate "there is nothing to ask" are different outcomes and must not
 * collapse into the same value (#2733):
 *
 *   - `{ question, reason: null }`          — success.
 *   - `{ question: null, reason: <why> }`   — nothing to ask. `reason` names which
 *     precondition was missing so the caller can explain the right thing instead of
 *     blaming the user's identity documents for every empty result.
 *   - throws `ServerError` (`AI_PROVIDER_ERROR`, warning severity) — the provider call
 *     itself failed. `callProviderAISimple` has already emitted `ai:status` phase
 *     `error` carrying the real reason, so that toast is the single voice: the client
 *     silences `request()`'s toast and skips its own for this code, and the warning
 *     severity keeps the global `error:notified` channel quiet. Three layers can report
 *     this — exactly one must. Do not add a fourth.
 */
export async function generatePersonalizedTasteQuestion(sectionId, providerId, model) {
  const config = TASTE_SECTIONS[sectionId];
  if (!config) return { question: null, reason: 'unknown-section' };

  const { context, sourcesUsed } = await aggregateIdentityContext(sectionId);
  if (!context) return { question: null, reason: 'no-context' };

  const provider = await resolveTextProvider(providerId);
  if (!provider) return { question: null, reason: 'no-provider' };

  const modelId = model || provider.defaultModel;

  // Build existing responses transcript
  const profile = await loadTasteProfile();
  const transcript = buildTranscript(sectionId, profile.sections[sectionId]?.responses || []);

  const prompt = `You are a thoughtful interviewer building an aesthetic taste profile for someone. You already know a lot about this person from their identity documents and previous responses. Your job is to ask ONE follow-up question about "${config.label}" that:

1. References something specific from their identity context (a book they read, music they like, a personality trait, a preference)
2. Connects it to the ${config.label} domain in a surprising or insightful way
3. Feels conversational and curious, not clinical or formulaic
4. Goes deeper than generic taste questions — probe the "why" behind their preferences

## Identity Context
${context}

## Previous ${config.label} Responses
${transcript || '(No responses yet for this section)'}

## Instructions
Generate exactly ONE question. Do not include any preamble, numbering, or explanation. Just the question text itself. Keep it under 150 words. Make it feel like a question from someone who genuinely knows and is curious about this person.`;

  const result = await callProviderAISimple(provider, modelId, prompt, {
    source: 'taste-deep-question',
    temperature: 0.8,
    max_tokens: 200,
    op: `taste-deep-question:${sectionId}`,
    opLabel: `Crafting a deeper ${config.label} question`
  });

  // `result.error` is the one provider-failure signal — an empty completion is
  // classified as an error by callProviderAISimple, so it arrives here too.
  if (result.error) {
    console.log(`🎨 Personalized question generation failed for ${sectionId}: ${result.error}`);
    // `severity: 'warning'` keeps this off the global error channel: every route error
    // is broadcast as `error:notified` and toasted by useErrorNotifications, which
    // would be a SECOND red toast on top of the `ai:status` one that already named the
    // provider's real reason. Warning-severity opts out of that surfacing (precedent:
    // routes/mediaJobs.js), leaving ai:status the single voice. The response is
    // unchanged — callers still get a 502 + AI_PROVIDER_ERROR code.
    throw new ServerError(`Personalized question generation failed: ${result.error}`, {
      status: 502,
      code: 'AI_PROVIDER_ERROR',
      severity: 'warning'
    });
  }

  const questionId = `${sectionId}-p25-${uuidv4()}`;
  console.log(`🎨 Personalized question generated for ${sectionId} (${sourcesUsed.length} sources)`);

  return {
    question: {
      questionId,
      text: result.text.trim(),
      isPersonalized: true,
      identityContextUsed: sourcesUsed,
      section: sectionId,
      sectionLabel: config.label
    },
    reason: null
  };
}
