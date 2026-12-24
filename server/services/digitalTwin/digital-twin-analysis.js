import { join } from 'node:path';
import { getProviderById } from '../provider/providers.js';
import { buildPrompt } from '../promptService.js';
import { extractJson } from '../../lib/jsonExtract.js';
import { trimContextToBudget, assertContentFitsWindow } from '../../lib/contextBudget.js';
import { joinWritingSamples } from '../../lib/digitalTwin/inputLimits.js';
import {
  documentFilenameSchema,
  bigFiveSchema,
  communicationProfileSchema,
  valuedTraitSchema,
  confidenceSchema,
  confidenceDimensionEnum,
  confidenceOverall,
  suiteTestSchema,
} from '../../lib/digitalTwinSchemas.js';
import { isPlainObject, canonicalStringify } from '../../lib/objects.js';
import { DIGITAL_TWIN_DIR, callProviderAI, UNREADABLE_REPLY } from './digital-twin-helpers.js';
import { loadMeta, mutateMeta, digitalTwinEvents } from './digital-twin-meta.js';
import { getDigitalTwinContextWithDocs, readTwinDoc } from './digital-twin-context.js';
import {
  ENRICHMENT_CATEGORIES,
  MAX_TWIN_CONTENT_CHARS,
  MAX_ANALYSIS_INPUT_CHARS,
  CONFIDENCE_BOOST,
  answerCountsByDimension,
} from './digital-twin-constants.js';

const TWIN_CONTENT_SEPARATOR = '\n\n---\n\n';

// Required sections for a complete digital twin
const REQUIRED_SECTIONS = [
  {
    id: 'identity',
    label: 'Identity Basics',
    description: 'Name, role, and one-liner description',
    keywords: ['name', 'role', 'who i am', 'identity', 'about me'],
    suggestedEnrichment: null,
    suggestedDoc: 'SOUL.md'
  },
  {
    id: 'values',
    label: 'Core Values',
    description: 'At least 3 clearly defined principles',
    keywords: ['values', 'principles', 'believe', 'important to me'],
    suggestedEnrichment: 'values',
    suggestedDoc: 'VALUES.md'
  },
  {
    id: 'communication',
    label: 'Communication Style',
    description: 'How you prefer to give and receive information',
    keywords: ['communication', 'prefer', 'feedback', 'style', 'tone'],
    suggestedEnrichment: 'communication',
    suggestedDoc: 'COMMUNICATION.md'
  },
  {
    id: 'decision_making',
    label: 'Decision Making',
    description: 'How you approach choices and uncertainty',
    keywords: ['decision', 'choose', 'uncertainty', 'risk', 'intuition'],
    suggestedEnrichment: 'decision_heuristics',
    suggestedDoc: 'DECISION_HEURISTICS.md'
  },
  {
    id: 'non_negotiables',
    label: 'Non-Negotiables',
    description: 'Principles and boundaries you never compromise',
    keywords: ['non-negotiable', 'never', 'boundary', 'refuse', 'limit'],
    suggestedEnrichment: 'non_negotiables',
    suggestedDoc: 'NON_NEGOTIABLES.md'
  },
  {
    id: 'error_intolerance',
    label: 'Error Intolerance',
    description: 'What your digital twin should never do',
    keywords: ['never do', 'irritate', 'annoy', 'hate', 'worst'],
    suggestedEnrichment: 'error_intolerance',
    suggestedDoc: 'ERROR_INTOLERANCE.md'
  }
];

// Two Enrich categories ask about decisions, and each writes its own document.
const sectionFilenames = ({ id, suggestedDoc }) => [
  suggestedDoc, ...(id === 'decision_making' ? [ENRICHMENT_CATEGORIES.decision_making.targetDoc] : [])
].map((name) => name.toLowerCase());

// What the setup wizard wrote for a skipped field before it left such fields out.
const SKIPPED_FIELD = /^- \*\*[^*]+\*\*: not specified$/i;

/** The Markdown headings with text below them, also under a smaller heading. A `---` line ends what a heading covers. */
function headingsWithText(content) {
  const headings = [];
  let open = [];
  for (const line of content.split('\n')) {
    const level = line.match(/^#{1,6}(?=\s)/)?.[0].length;
    if (level) {
      const heading = { level, text: line, filled: false };
      headings.push(heading);
      open = [...open.filter((above) => above.level < level), heading];
    } else if (/^\s*-{3,}\s*$/.test(line)) {
      open = [];
    } else if (line.trim() && !SKIPPED_FIELD.test(line.trim())) {
      for (const heading of open) heading.filled = true;
    }
  }
  return headings.filter(({ filled }) => filled).map(({ text }) => text);
}

// From the start of a word: "tone" must not find "Milestones".
const namesSection = (text, { keywords }) => keywords.some((keyword) => new RegExp(`(?<!\\w)${keyword}`).test(text));

const CONTRADICTION_MAX_CHARS = 15000;

const enabledNonBehavioralDocs = (meta) => (Array.isArray(meta.documents) ? meta.documents : [])
  .filter(d => d && documentFilenameSchema.safeParse(d.filename).success && d.enabled && d.category !== 'behavioral');

export async function validateCompleteness() {
  const meta = await loadMeta();
  const candidateDocs = enabledNonBehavioralDocs(meta);

  // Load content for all enabled documents in parallel via readTwinDoc (cached
  // by mtimeMs). Missing files resolve to null without a blocking existsSync
  // pre-check; real I/O errors (EACCES/EIO) still throw so unreadable docs
  // surface loudly.
  const loaded = await Promise.all(
    candidateDocs.map(async (doc) => {
      const entry = await readTwinDoc(join(DIGITAL_TWIN_DIR, doc.filename));
      if (!entry?.content.trim()) return null;
      return { filename: doc.filename.toLowerCase(), title: doc.title.toLowerCase(), headings: headingsWithText(entry.content.toLowerCase()) };
    })
  );
  const docs = loaded.filter(Boolean);
  const found = [];
  const missing = [];

  for (const section of REQUIRED_SECTIONS) {
    const filenames = sectionFilenames(section);
    const present = docs.some(({ filename, title, headings }) => filenames.includes(filename)
      || title.includes(section.label.toLowerCase())
      || headings.some((heading) => namesSection(heading, section)));

    if (present) {
      found.push(section.id);
    } else {
      missing.push({
        id: section.id,
        label: section.label,
        description: section.description,
        suggestion: section.suggestedEnrichment
          ? `Answer questions in the "${ENRICHMENT_CATEGORIES[section.suggestedEnrichment]?.label}" enrichment category`
          : `Create a ${section.suggestedDoc} document`,
        enrichmentCategory: section.suggestedEnrichment
      });
    }
  }

  const score = Math.round((found.length / REQUIRED_SECTIONS.length) * 100);

  return {
    score,
    total: REQUIRED_SECTIONS.length,
    found: found.length,
    missing,
    suggestions: missing.map(m => m.suggestion)
  };
}

/** A result without an `issues` list means nothing was compared; `message` or `error` says why. */
export async function detectContradictions(providerId, model) {
  const meta = await loadMeta();
  const enabledDocs = enabledNonBehavioralDocs(meta);

  if (enabledDocs.length < 2) {
    return { message: 'Need at least 2 documents to detect contradictions' };
  }

  const { text: combinedContent, ...context } = await getTwinContext({
    maxChars: CONTRADICTION_MAX_CHARS,
    meta
  });

  if (context.documentsUsed.length < 2 && !context.truncated) {
    return { message: 'Need at least 2 documents to detect contradictions' };
  }

  const prompt = await buildPrompt('soul-contradiction-detector', {
    soulContent: combinedContent
  }).catch(() => null);

  if (!prompt) {
    return { error: 'Contradiction detector prompt template not found' };
  }

  const provider = await getProviderById(providerId);
  if (!provider || !provider.enabled) {
    return { error: 'Provider not found or disabled' };
  }

  const result = await callProviderAI(provider, model, prompt);
  if (!result.error && result.text) {
    const findings = parseContradictionResponse(result.text, prompt);
    if (!findings) return { error: UNREADABLE_REPLY };
    return {
      ...findings,
      context,
      ...(context.documentsOmitted > 0 && {
        message: `${context.documentsOmitted} of ${enabledDocs.length} documents did not fit the ${CONTRADICTION_MAX_CHARS.toLocaleString('en-US')}-character budget and were not compared`
      })
    };
  }

  return { error: result.error || 'Failed to analyze contradictions' };
}

// `null` when any finding is unusable: dropping it could turn a real finding into "no contradictions".
function readContradictions(list, summary) {
  if (!Array.isArray(list) || !list.every((issue) => typeof issue?.explanation === 'string')) return null;
  return {
    issues: list.map((issue) => ({ ...issue, docs: [issue.docs].flat().filter((doc) => typeof doc === 'string') })),
    summary: typeof summary === 'string' ? summary : undefined,
  };
}

function parseContradictionResponse(response, promptToStrip = '') {
  const source = promptToStrip && typeof response === 'string' && response.includes(promptToStrip)
    ? response.replace(promptToStrip, '')
    : response;
  // The legacy parser accepted a top-level array when the provider returned
  // one directly. Check that form first so the object walker does not harvest
  // the first item inside the array.
  if (typeof source === 'string' && /^\s*(?:```(?:json)?\s*)?\[/.test(source)) {
    const arrayResult = extractJson(source, { blockType: 'array', skipInnerFence: true });
    if (Array.isArray(arrayResult.value)) return readContradictions(arrayResult.value);
  }
  const { value: parsed } = extractJson(source, {
    skipInnerFence: true,
    shapePredicate: (value) => value && typeof value === 'object'
      && (Array.isArray(value.issues) || typeof value.summary === 'string'),
  });
  if (!parsed) return null;
  return readContradictions(Object.hasOwn(parsed, 'issues') ? parsed.issues : [], parsed.summary);
}

export async function generateDynamicTests(providerId, model) {
  const { content: soulContent, ...context } = await getDigitalTwinContextWithDocs({ maxTokens: 8000, includePrivacyContext: false });

  if (!soulContent || soulContent.length < 100) {
    return { tests: [], error: 'Insufficient soul content to generate tests' };
  }

  const prompt = await buildPrompt('soul-test-generator', {
    soulContent
  }).catch(() => null);

  if (!prompt) {
    return { tests: [], error: 'Test generator prompt template not found' };
  }

  const provider = await getProviderById(providerId);
  if (!provider || !provider.enabled) {
    return { tests: [], error: 'Provider not found or disabled' };
  }

  const result = await callProviderAI(provider, model, prompt);
  if (!result.error && result.text) {
    return { ...parseGeneratedTests(result.text, prompt), context };
  }

  return { tests: [], error: result.error || 'Failed to generate tests' };
}

function readGeneratedList(response, promptToStrip) {
  const source = promptToStrip && typeof response === 'string' && response.includes(promptToStrip)
    ? response.replace(promptToStrip, '')
    : response;
  // Preserve direct top-level arrays; walking object blocks first would return
  // the first test item rather than the collection.
  if (typeof source === 'string' && /^\s*(?:```(?:json)?\s*)?\[/.test(source)) {
    const arrayResult = extractJson(source, { blockType: 'array', skipInnerFence: true });
    if (Array.isArray(arrayResult.value)) return arrayResult.value;
  }
  const { value: parsed } = extractJson(source, {
    skipInnerFence: true,
    shapePredicate: (value) => Array.isArray(value)
      || (value && typeof value === 'object' && Array.isArray(value.tests)),
  });
  const list = Array.isArray(parsed) ? parsed : parsed?.tests;
  if (Array.isArray(list)) return list;
  // `extractJson` defaults to object blocks. Preserve the old direct-array
  // response contract for providers that return a top-level list.
  const arrayResult = extractJson(source, {
    blockType: 'array',
    skipInnerFence: true,
    shapePredicate: Array.isArray,
  });
  return Array.isArray(arrayResult.value) ? arrayResult.value : [];
}

const asLines = (value) => (Array.isArray(value) && value.every((item) => typeof item === 'string') ? value.join('\n') : value);

// The page shows only tests that the suite takes, so one bad test cannot block "Add all".
function parseGeneratedTests(response, promptToStrip = '') {
  const tests = readGeneratedList(response, promptToStrip).flatMap((item) => {
    if (!isPlainObject(item)) return [];
    const { success, data } = suiteTestSchema.safeParse({
      ...item,
      prompt: asLines(item.prompt),
      expectedBehavior: asLines(item.expectedBehavior),
      failureSignals: asLines(item.failureSignals),
    });
    if (!success) return [];
    const notes = Object.entries({ category: item.category, rationale: item.rationale }).filter(([, text]) => typeof text === 'string');
    return [{ ...data, ...Object.fromEntries(notes) }];
  });
  return tests.length ? { tests } : { tests, error: UNREADABLE_REPLY };
}

export async function analyzeWritingSamples(samples, providerId, model) {
  if (!samples || samples.length === 0) {
    return { error: 'No writing samples provided' };
  }

  // Refuse, never cut: the route schema already does; this covers direct callers.
  const combinedSamples = assertContentFitsWindow(joinWritingSamples(samples), {
    contentMax: MAX_ANALYSIS_INPUT_CHARS,
    label: 'Writing samples'
  });

  const prompt = await buildPrompt('soul-writing-analyzer', {
    samples: combinedSamples
  }).catch(() => null);

  if (!prompt) {
    return { error: 'Writing analyzer prompt template not found' };
  }

  const provider = await getProviderById(providerId);
  if (!provider || !provider.enabled) {
    return { error: 'Provider not found or disabled' };
  }

  const result = await callProviderAI(provider, model, prompt);
  if (!result.error && result.text) {
    return parseWritingAnalysis(result.text, prompt) ?? { error: UNREADABLE_REPLY };
  }

  return { error: result.error || 'Failed to analyze writing samples' };
}

function parseWritingAnalysis(response, promptToStrip = '') {
  const source = promptToStrip && typeof response === 'string' && response.includes(promptToStrip)
    ? response.replace(promptToStrip, '')
    : response;
  const { value: parsed } = extractJson(source, {
    skipInnerFence: true,
    shapePredicate: (value) => value && typeof value === 'object' && !Array.isArray(value)
      && ('analysis' in value || 'suggestedContent' in value || 'document' in value),
  });
  // Some models put the fields beside `suggestedContent` instead of under `analysis`.
  const { analysis: nested, suggestedContent: suggested, document, ...flat } = parsed ?? {};
  const analysis = isPlainObject(nested) ? nested : flat;
  const markdown = source.match(/```markdown\s*([\s\S]*?)\s*```/)?.[1];
  const suggestedContent = [suggested, document, parsed ? null : markdown]
    .find((text) => typeof text === 'string' && text.trim()) ?? '';
  return Object.keys(analysis).length || suggestedContent ? { analysis, suggestedContent } : null;
}

// =============================================================================
// TRAIT ANALYSIS & CONFIDENCE SCORING
// =============================================================================

/**
 * Get enabled non-behavioral twin document content ordered by weight (desc)
 * then priority (asc). When `maxChars` is provided, stops reading once the
 * budget is exceeded and trims via `trimContextToBudget`.
 */
export async function getAllTwinContent(options = {}) {
  return (await getTwinContext(options)).text;
}

/**
 * Same assembly as `getAllTwinContent`, plus how the text relates to its
 * budget: `{ text, truncated, chars, limit }`. `limit` is null for an
 * unbudgeted call; `truncated` is true only when documents were shortened;
 * `chars` is the length of the text actually returned.
 */
export async function getTwinContext(options = {}) {
  const maxChars = options?.maxChars;
  const meta = options?.meta ?? await loadMeta();
  const enabledDocs = enabledNonBehavioralDocs(meta)
    .sort((a, b) => {
      const weightA = a.weight || 5;
      const weightB = b.weight || 5;
      if (weightB !== weightA) return weightB - weightA;
      return (a.priority ?? 0) - (b.priority ?? 0);
    });

  const hasBudget = typeof maxChars === 'number' && Number.isFinite(maxChars);
  if (!hasBudget) {
    const entries = await Promise.all(
      enabledDocs.map(doc => readTwinDoc(join(DIGITAL_TWIN_DIR, doc.filename)))
    );
    const text = entries
      .map((entry, i) => entry ? `## ${enabledDocs[i].title} (${enabledDocs[i].filename})\n\n${entry.content}` : null)
      .filter(Boolean)
      .join(TWIN_CONTENT_SEPARATOR);
    const documentsUsed = enabledDocs.filter((_, i) => entries[i]).map(d => d.filename);
    return { text, truncated: false, chars: text.length, limit: null, documentsUsed, documentsOmitted: 0 };
  }

  const cap = Math.max(0, Math.floor(maxChars));
  if (cap === 0) return { text: '', truncated: enabledDocs.length > 0, chars: 0, limit: 0, documentsUsed: [], documentsOmitted: enabledDocs.length };

  const chunks = [];
  const chunkDocs = [];
  let totalLen = 0;
  let missing = 0;
  for (const doc of enabledDocs) {
    const entry = await readTwinDoc(join(DIGITAL_TWIN_DIR, doc.filename));
    if (!entry) { missing++; continue; }
    const block = `## ${doc.title} (${doc.filename})\n\n${entry.content}`;
    const sepLen = chunks.length > 0 ? TWIN_CONTENT_SEPARATOR.length : 0;
    chunks.push(block);
    chunkDocs.push({ filename: doc.filename, start: totalLen + sepLen });
    totalLen += sepLen + block.length;
    if (totalLen > cap) break;
  }

  const joined = chunks.join(TWIN_CONTENT_SEPARATOR);
  const text = trimContextToBudget(joined, cap);
  // Documents never read after the budget filled, or cut away entirely by the
  // trim, were not sent. A document whose body starts inside the text was.
  const sent = chunkDocs.filter(d => d.start < text.length).map(d => d.filename);
  const documentsOmitted = enabledDocs.length - missing - sent.length;
  return {
    text,
    truncated: text.length < joined.length || documentsOmitted > 0,
    chars: text.length,
    limit: cap,
    documentsUsed: sent,
    documentsOmitted,
  };
}

/**
 * Get current traits from meta
 */
export async function getTraits() {
  const meta = await loadMeta();
  return meta.traits || null;
}

// Field-by-field merge of an object section: keep only candidate fields that
// pass their schema; an absent or non-object section keeps the stored value.
function mergeSectionFields(current, candidate, schema) {
  if (!isPlainObject(candidate)) return current;
  const merged = { ...(isPlainObject(current) ? current : {}) };
  let accepted = false;
  for (const [key, fieldSchema] of Object.entries(schema.shape)) {
    if (candidate[key] === undefined) continue;
    const result = fieldSchema.safeParse(candidate[key]);
    if (!result.success) continue;
    merged[key] = result.data;
    accepted = true;
  }
  // Nothing valid: keep the stored section (or none) rather than inventing {}.
  return accepted ? merged : current;
}

const TRAIT_SECTIONS = ['bigFive', 'valuesHierarchy', 'communicationProfile'];

function mergeValuesHierarchy(current, candidate) {
  if (!Array.isArray(candidate)) return current;
  const valid = candidate.flatMap((entry) => {
    const result = valuedTraitSchema.safeParse(entry);
    return result.success ? [result.data] : [];
  }).slice(0, 20);
  // A valid empty list clears; a non-empty list with nothing valid is garbage.
  return candidate.length > 0 && valid.length === 0 ? current : valid;
}

/**
 * Merge a model answer or manual edit into the stored traits. Each section is
 * validated against the Digital Twin schemas: bigFive and communicationProfile
 * merge field by field keeping only valid fields, valuesHierarchy is replaced
 * by its valid entries (an empty list clears), and an absent or invalid section
 * keeps the stored value. Stamps are the caller's concern.
 */
export function mergeTraits(current, candidate) {
  const base = isPlainObject(current) ? current : {};
  const source = isPlainObject(candidate) ? candidate : {};
  const merged = { ...base };
  const sections = {
    bigFive: mergeSectionFields(base.bigFive, source.bigFive, bigFiveSchema),
    valuesHierarchy: mergeValuesHierarchy(base.valuesHierarchy, source.valuesHierarchy),
    communicationProfile: mergeSectionFields(base.communicationProfile, source.communicationProfile, communicationProfileSchema),
  };
  for (const [key, value] of Object.entries(sections)) {
    if (value !== undefined) merged[key] = value;
  }
  return merged;
}

/**
 * Update traits manually (partial update)
 */
export async function updateTraits(updates) {
  let newTraits;
  let changed = false;
  await mutateMeta((meta) => {
    const previous = isPlainObject(meta.traits) ? meta.traits : {};
    const merged = mergeTraits(previous, updates);
    changed = TRAIT_SECTIONS.some((key) => canonicalStringify(merged[key]) !== canonicalStringify(previous[key]));
    // A manual edit whose fields were all rejected must not restamp the traits
    // as freshly analyzed (federation merges newer-wins on that stamp).
    newTraits = changed
      ? { ...merged, lastAnalyzed: new Date().toISOString(), analysisVersion: 'manual' }
      : previous;
    if (changed) meta.traits = newTraits;
  });
  if (changed) digitalTwinEvents.emit('traits:updated', newTraits);

  return newTraits;
}

/**
 * Analyze digital twin documents to extract personality traits
 */
export async function analyzeTraits(providerId, model, forceReanalyze = false) {
  const meta = await loadMeta();

  // Check if we have recent analysis and don't need to reanalyze
  if (!forceReanalyze && meta.traits?.lastAnalyzed) {
    const lastAnalyzed = new Date(meta.traits.lastAnalyzed);
    const hoursSince = (Date.now() - lastAnalyzed.getTime()) / (1000 * 60 * 60);
    if (hoursSince < 24) {
      return { traits: meta.traits, cached: true };
    }
  }

  const { text: twinContent, ...context } = await getTwinContext({ maxChars: MAX_TWIN_CONTENT_CHARS });
  if (!twinContent || twinContent.length < 100) {
    return { error: 'Not enough digital twin content to analyze. Add more documents first.' };
  }

  const prompt = await buildPrompt('twin-trait-extractor', {
    twinContent
  }).catch(() => null);

  if (!prompt) {
    return { error: 'Trait extractor prompt template not found' };
  }

  const provider = await getProviderById(providerId);
  if (!provider || !provider.enabled) {
    return { error: 'Provider not found or disabled' };
  }

  const result = await callProviderAI(provider, model, prompt);
  if (result.error) {
    return { error: result.error };
  }

  const parsedTraits = parseTraitsResponse(result.text || '', prompt);
  if (parsedTraits.error) {
    return parsedTraits;
  }
  // Without one usable section, a write would only put a new date on the old
  // traits (federation merges newer-wins on that stamp).
  if (Object.keys(mergeTraits({}, parsedTraits)).length === 0) return { error: UNREADABLE_REPLY };

  // Save to meta, keeping stored sections the answer omitted or got wrong
  let traits;
  await mutateMeta((latest) => {
    traits = {
      ...mergeTraits(latest.traits, parsedTraits),
      lastAnalyzed: new Date().toISOString(),
      analysisVersion: '1.0'
    };
    latest.traits = traits;
  });
  digitalTwinEvents.emit('traits:analyzed', traits);

  // Recalculate confidence with updated traits
  await refreshLocalConfidence();

  return { traits, analysisNotes: parsedTraits.analysisNotes, context };
}

export function parseTraitsResponse(response, promptToStrip = '') {
  const source = promptToStrip && typeof response === 'string' && response.includes(promptToStrip)
    ? response.replace(promptToStrip, '')
    : response;
  if (typeof source === 'string' && /^\s*(?:```(?:json)?\s*)?\[/.test(source)) {
    return { error: 'Failed to parse traits response - invalid JSON', rawResponse: response };
  }
  const { value: parsed } = extractJson(source, {
    skipInnerFence: true,
    shapePredicate: (value) => value && typeof value === 'object' && !Array.isArray(value),
  });
  // A fenced ```json block can wrap a bare scalar (e.g. the model responds
  // with just `42`; guard for a genuine object before treating it as a traits
  // response.
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { error: 'Failed to parse traits response - invalid JSON', rawResponse: response };
  }

  return parsed;
}

/**
 * Get current confidence scores from meta
 */
export async function getConfidence() {
  const meta = await loadMeta();
  return meta.confidence || null;
}

/**
 * The local estimate after traits or documents changed. Scores the user asked a
 * model for stay: only Recalculate replaces them.
 */
export async function refreshLocalConfidence() {
  const { confidence } = await loadMeta();
  return confidence?.source === 'model' ? { confidence } : calculateConfidence();
}

/**
 * Calculate confidence scores for all personality dimensions. Without a
 * provider this is the local estimate. With one, the scores come from that
 * model or not at all: a `{ error }` never silently becomes the local estimate.
 */
export async function calculateConfidence(providerId, model) {
  if (!providerId) return calculateLocalConfidence();

  const meta = await loadMeta();
  const currentTraits = meta.traits || {};
  const failed = (reason) => ({ error: `${reason} For the local estimate, calculate without a provider.` });

  const { text: twinContent, ...context } = await getTwinContext({ maxChars: MAX_TWIN_CONTENT_CHARS, meta });
  const prompt = await buildPrompt('twin-confidence-analyzer', {
    twinContent,
    currentTraits: JSON.stringify(currentTraits, null, 2)
  }).catch(() => null);

  if (!prompt) return failed('Confidence analyzer prompt template not found.');

  const provider = await getProviderById(providerId);
  if (!provider || !provider.enabled) return failed('Provider not found or disabled.');

  const result = await callProviderAI(provider, model, prompt);
  if (result.error) return failed(`The model call failed: ${result.error}.`);

  const parsed = parseConfidenceResponse(result.text || '', prompt);
  let confidence = null;
  if (!parsed.error) {
    const run = { source: 'model', scoredAt: new Date().toISOString(), questions: readGapQuestions(parsed.gaps) };
    await mutateMeta((latest) => { confidence = applyConfidenceDimensions(latest, parsed.dimensions, run); });
  }
  if (!confidence) return failed(UNREADABLE_REPLY);

  digitalTwinEvents.emit('confidence:calculated', confidence);
  return { confidence, context };
}

function parseConfidenceResponse(response, promptToStrip = '') {
  const source = promptToStrip && typeof response === 'string' && response.includes(promptToStrip)
    ? response.replace(promptToStrip, '')
    : response;
  const { value: parsed } = extractJson(source, {
    skipInnerFence: true,
    shapePredicate: (value) => value && typeof value === 'object' && !Array.isArray(value),
  });
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed
    : { error: 'Failed to parse confidence response' };
}

// The model's questions per known dimension; unusable ones are left out and do not fail the run.
function readGapQuestions(gaps) {
  return Object.fromEntries((Array.isArray(gaps) ? gaps : []).flatMap((gap) => {
    if (!confidenceDimensionEnum.safeParse(gap?.dimension).success || !Array.isArray(gap.suggestedQuestions)) return [];
    const questions = gap.suggestedQuestions
      .flatMap((question) => (typeof question === 'string' ? [question.trim()] : []))
      .filter((question) => question.length > 0 && question.length <= 500)
      .slice(0, 3);
    return [[gap.dimension, questions]];
  }));
}

/** The model run behind the stored scores, or null for the local estimate. Its questions are in the stored gaps. */
function storedRun(confidence) {
  if (confidence?.source !== 'model') return null;
  const { source, scoredAt, gaps } = confidence;
  return { source, scoredAt, questions: Object.fromEntries((gaps ?? []).map((gap) => [gap.dimension, gap.suggestedQuestions])) };
}

// The local estimate per dimension from keywords, documents and traits, before the answers count.
function estimateDimensions(twinContent, traits, metaDocuments) {
  const contentLower = twinContent.toLowerCase();
  const documents = Array.isArray(metaDocuments) ? metaDocuments : [];
  const enabledDocs = documents.filter(d => d && d.enabled && d.category !== 'behavioral');

  // Evidence counts based on keyword presence and document existence
  return {
    openness: calculateDimensionConfidence(contentLower, ['curious', 'creative', 'explore', 'novel', 'experiment', 'learn'], traits?.bigFive?.O),
    conscientiousness: calculateDimensionConfidence(contentLower, ['organize', 'plan', 'discipline', 'routine', 'structure', 'systematic'], traits?.bigFive?.C),
    extraversion: calculateDimensionConfidence(contentLower, ['social', 'energy', 'people', 'outgoing', 'network', 'collaborate'], traits?.bigFive?.E),
    agreeableness: calculateDimensionConfidence(contentLower, ['empathy', 'cooperate', 'trust', 'kind', 'help', 'support'], traits?.bigFive?.A),
    neuroticism: calculateDimensionConfidence(contentLower, ['stress', 'anxiety', 'emotion', 'worry', 'calm', 'stable'], traits?.bigFive?.N),
    values: calculateDimensionConfidence(contentLower, ['value', 'principle', 'believe', 'important', 'priority', 'matter'], null, enabledDocs.some(d => d.filename.toLowerCase().includes('value'))),
    communication: calculateDimensionConfidence(contentLower, ['communicate', 'prefer', 'feedback', 'tone', 'style', 'write'], null, enabledDocs.some(d => d.filename.toLowerCase().includes('communi') || d.filename.toLowerCase().includes('writing'))),
    decision_making: calculateDimensionConfidence(contentLower, ['decision', 'choose', 'heuristic', 'rule', 'approach', 'consider'], null, enabledDocs.some(d => d.filename.toLowerCase().includes('decision'))),
    boundaries: calculateDimensionConfidence(contentLower, ['never', 'boundary', 'non-negotiable', 'refuse', 'limit', 'error'], null, enabledDocs.some(d => d.filename.toLowerCase().includes('non_negot') || d.filename.toLowerCase().includes('error'))),
    identity: calculateDimensionConfidence(contentLower, ['name', 'who i am', 'identity', 'role', 'purpose', 'mission'], null, enabledDocs.some(d => d.filename.toLowerCase().includes('soul') || d.category === 'core'))
  };
}

// Answers add to the estimate as they did when given, so a gap they closed stays closed.
function addAnswers(dimensions, enrichment) {
  const answers = answerCountsByDimension(enrichment);
  return Object.fromEntries(Object.entries(dimensions).map(([name, estimate]) =>
    [name, Math.min(1, estimate + (answers[name] ?? 0) * CONFIDENCE_BOOST)]));
}

/**
 * Calculate confidence locally without LLM (simpler heuristic-based)
 */
async function calculateLocalConfidence() {
  let confidence = null;
  // Read inside the lock, so of two overlapping estimates the later one has the later documents.
  await mutateMeta(async (latest) => {
    const dimensions = estimateDimensions(await getAllTwinContent({ meta: latest }), latest.traits, latest.documents);
    confidence = applyConfidenceDimensions(latest, addAnswers(dimensions, latest.enrichment), null);
  });
  if (!confidence) return { error: 'Local confidence calculation produced no valid dimensions', method: 'local' };
  digitalTwinEvents.emit('confidence:calculated', confidence);

  return { confidence, method: 'local' };
}

/**
 * Apply dimension scores to `meta.confidence`: invalid dimensions (unknown
 * name, non-number, outside 0-1) are dropped and the stored value for them is
 * kept, values are rounded, then `overall`, gaps and the stamp are derived and
 * the result is checked against `confidenceSchema`. `run` is the model run that
 * scored them (`source`, `scoredAt`, and its `questions` per dimension), or null
 * for the local estimate; without it, the stored run stays. Returns the new
 * confidence block, or null (meta untouched) when nothing valid was supplied.
 */
export function applyConfidenceDimensions(meta, dimensions, run = storedRun(meta.confidence)) {
  const accepted = (source) => {
    const out = {};
    if (!isPlainObject(source)) return out;
    for (const [name, value] of Object.entries(source)) {
      if (!confidenceDimensionEnum.safeParse(name).success) continue;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) continue;
      out[name] = Math.round(value * 100) / 100;
    }
    return out;
  };
  const incoming = accepted(dimensions);
  if (Object.keys(incoming).length === 0) return null;

  const merged = { ...accepted(meta.confidence?.dimensions), ...incoming };
  const candidate = {
    overall: confidenceOverall(merged),
    dimensions: merged,
    gaps: generateGapRecommendations(merged, answerCountsByDimension(meta.enrichment), run?.questions),
    lastCalculated: new Date().toISOString(),
    ...(run && { source: run.source, ...(run.scoredAt && { scoredAt: run.scoredAt }) })
  };
  const check = confidenceSchema.safeParse(candidate);
  if (!check.success) {
    console.warn(`⚠️ Digital twin confidence rejected at ${check.error.issues[0]?.path?.join('.')}: ${check.error.issues[0]?.message}`);
    return null;
  }
  meta.confidence = candidate;
  return candidate;
}

function calculateDimensionConfidence(content, keywords, existingScore, hasDocument = false) {
  let score = 0;

  // Keyword evidence (up to 0.5)
  const keywordHits = keywords.filter(k => content.includes(k)).length;
  score += Math.min(0.5, keywordHits * 0.1);

  // Document existence bonus (0.2)
  if (hasDocument) score += 0.2;

  // Existing trait score bonus (0.3)
  if (existingScore !== undefined && existingScore !== null) score += 0.3;

  return Math.min(1, Math.round(score * 100) / 100);
}

/** `questions` holds those a model wrote per dimension; a gap without any shows the fixed ones. */
export function generateGapRecommendations(dimensions, answerCounts = {}, questions = {}) {
  const gaps = [];
  const threshold = 0.6;

  const dimensionConfig = {
    openness: {
      suggestedCategory: 'personality_assessments',
      questions: [
        'How do you typically react to new ideas or unconventional approaches?',
        'What topics or subjects consistently spark your curiosity?',
        'How comfortable are you with ambiguity and uncertainty?'
      ]
    },
    conscientiousness: {
      suggestedCategory: 'daily_routines',
      questions: [
        'Describe your typical approach to planning and organization.',
        'How do you handle deadlines and commitments?',
        'What systems or routines keep you productive?'
      ]
    },
    extraversion: {
      suggestedCategory: 'personality_assessments',
      questions: [
        'How do you prefer to spend your free time - with others or alone?',
        'In group settings, do you tend to lead conversations or observe?',
        'Where do you get your energy from - social interaction or solitude?'
      ]
    },
    agreeableness: {
      suggestedCategory: 'personality_assessments',
      questions: [
        'How do you typically handle disagreements with others?',
        'What role does empathy play in your decision-making?',
        'How do you balance your needs with the needs of others?'
      ]
    },
    neuroticism: {
      suggestedCategory: 'personality_assessments',
      questions: [
        'How do you typically respond to unexpected setbacks or failures?',
        'What situations tend to make you feel anxious or stressed?',
        'How would others describe your emotional stability?'
      ]
    },
    values: {
      suggestedCategory: 'values',
      questions: [
        'What principles guide your most important decisions?',
        'Which values would you never compromise, even under pressure?',
        'What do you want to be known for?'
      ]
    },
    communication: {
      suggestedCategory: 'communication',
      questions: [
        'How do you prefer to receive feedback - direct or diplomatic?',
        'What communication styles do you find most effective?',
        'How would you describe your writing voice?'
      ]
    },
    decision_making: {
      suggestedCategory: 'decision_heuristics',
      questions: [
        'What mental shortcuts or rules of thumb guide your choices?',
        'How do you balance intuition vs. analysis in decisions?',
        'What factors do you prioritize when making important choices?'
      ]
    },
    boundaries: {
      suggestedCategory: 'non_negotiables',
      questions: [
        'What behaviors or requests would you always refuse?',
        'What principles are absolutely non-negotiable for you?',
        'What should your digital twin never do or say?'
      ]
    },
    identity: {
      suggestedCategory: 'core_memories',
      questions: [
        'How would you introduce yourself in one sentence?',
        'What makes you uniquely you?',
        'What is your core purpose or mission?'
      ]
    }
  };

  for (const [dimension, score] of Object.entries(dimensions)) {
    if (score < threshold) {
      const config = dimensionConfig[dimension];
      gaps.push({
        dimension,
        confidence: score,
        evidenceCount: answerCounts[dimension] ?? 0,
        requiredEvidence: 5, // Not shown: stored gaps and older peers need the field to pass the schema.
        suggestedQuestions: questions[dimension]?.length ? questions[dimension] : config?.questions || [],
        suggestedCategory: config?.suggestedCategory || 'core_memories'
      });
    }
  }

  // Sort by confidence (lowest first)
  gaps.sort((a, b) => a.confidence - b.confidence);

  return gaps;
}

/**
 * Get gap recommendations (prioritized list of what to enrich)
 */
export async function getGapRecommendations() {
  const meta = await loadMeta();

  // If no confidence data, calculate it first
  if (!meta.confidence) {
    if (await getAllTwinContent({ meta })) return (await calculateConfidence()).confidence?.gaps || [];
    // Nothing to read yet: a stored 0% would stand as a measurement.
    const estimate = addAnswers(estimateDimensions('', meta.traits, meta.documents), meta.enrichment);
    return generateGapRecommendations(estimate, answerCountsByDimension(meta.enrichment));
  }

  // Derived from the stored scores, so a saved list never keeps an outdated category.
  const { dimensions, gaps } = meta.confidence;
  return Object.keys(dimensions ?? {}).length
    ? generateGapRecommendations(dimensions, answerCountsByDimension(meta.enrichment), storedRun(meta.confidence)?.questions)
    : gaps || [];
}
