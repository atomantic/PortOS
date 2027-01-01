import { readFile, unlink } from 'node:fs/promises';
import { atomicWrite } from '../../lib/fileUtils.js';
import { withBackupAssetPublication } from '../../lib/backupSnapshotBoundary.js';
import { join } from 'node:path';
import { ServerError } from '../../lib/http/serverError.js';
import { getActiveProvider } from '../provider/providers.js';
import { requireEnabledProvider } from './digitalTwinProvider.js';
import { buildPrompt } from '../promptService.js';
import { extractJson } from '../../lib/jsonExtract.js';
import { isPlainObject } from '../../lib/objects.js';
import { recordAnswerBlock } from '../../lib/digitalTwin/answerBlocks.js';
import { answeredQuestionIndexes } from '../../lib/digitalTwin/enrichmentQuestions.js';
import { ENRICHMENT_CATEGORIES, SCALE_QUESTIONS, CATEGORY_DIMENSIONS, DIMENSION_LABELS, SCALE_WEIGHT, CONFIDENCE_BOOST } from './digital-twin-constants.js';
import { DIGITAL_TWIN_DIR, generateId, now, ensureSoulDir, callProviderAI, ensureDocumentInMeta, UNREADABLE_REPLY } from './digital-twin-helpers.js';
import { loadMeta, saveMeta, withMetaLock, digitalTwinEvents } from './digital-twin-meta.js';
import { getDigitalTwinContextWithDocs } from './digital-twin-context.js';
import { applyConfidenceDimensions, refreshLocalConfidence } from './digital-twin-analysis.js';

// Raise one dimension's stored confidence by CONFIDENCE_BOOST (capped at 1) and
// re-derive overall/gaps through the shared validated writer.
function boostConfidenceDimension(meta, dimension) {
  const stored = meta.confidence?.dimensions?.[dimension];
  // Clamp so an out-of-range stored value still climbs back into 0-1.
  const current = typeof stored === 'number' && Number.isFinite(stored) ? Math.min(1, Math.max(0, stored)) : 0;
  applyConfidenceDimensions(meta, { [dimension]: Math.min(1, current + CONFIDENCE_BOOST) });
}

// The dimension a text answer raises: the named one if the category rates it (e.g. one of the Big Five), else the category's own.
const creditedDimension = (category, requested) =>
  SCALE_QUESTIONS.some(q => q.category === category && q.dimension === requested) ? requested : CATEGORY_DIMENSIONS[category];

const bulletList = (questions) => questions.map((question) => `- ${question}`).join('\n');

export async function generateEnrichmentQuestion(category, providerOverride, modelOverride, skipIndices = [], { structuredOnly = false, dimension, skippedQuestions = [] } = {}) {
  const config = ENRICHMENT_CATEGORIES[category];
  if (!config) {
    throw new Error(`Unknown enrichment category: ${category}`);
  }

  const { enrichment, confidence } = await loadMeta();
  const questionsAnswered = enrichment.questionsAnswered?.[category] || 0;
  const skipped = new Set(skipIndices);

  // The named dimension's open ratings come first, then predefined questions in order, then the
  // other ratings. A skipped one stays open for the next session.
  const answeredIndexes = answeredQuestionIndexes(enrichment, category);
  const ratings = enrichment.scaleQuestionsAnswered || {};
  const scaleQuestions = SCALE_QUESTIONS.filter(q => q.category === category);
  const structuredAnswered = answeredIndexes.length + scaleQuestions.filter(q => q.id in ratings).length;
  // Skipped ratings arrive as negative indices: -(scaleIndex+1)
  const isOpenScale = (q, i) => !(q.id in ratings) && !skipped.has(-(i + 1));
  const dimensionIndex = scaleQuestions.findIndex((q, i) => q.dimension === dimension && isOpenScale(q, i));

  const questionIndex = config.questions.findIndex((_, i) => !answeredIndexes.includes(i) && !skipped.has(i));
  if (dimensionIndex === -1 && questionIndex !== -1) {
    return {
      questionId: generateId(),
      category,
      question: config.questions[questionIndex],
      questionIndex,
      isGenerated: false,
      questionNumber: answeredIndexes.length + 1,
      totalQuestions: config.questions.length
    };
  }

  const scaleIndex = dimensionIndex !== -1 ? dimensionIndex : scaleQuestions.findIndex(isOpenScale);
  if (scaleIndex !== -1) {
    const sq = scaleQuestions[scaleIndex];
    return {
      questionId: generateId(),
      category,
      question: sq.text,
      questionType: 'scale',
      labels: sq.labels,
      dimension: sq.dimension,
      scaleQuestionId: sq.id,
      scaleIndex,
      isGenerated: false,
      questionNumber: structuredAnswered + 1,
      totalQuestions: config.questions.length + scaleQuestions.length
    };
  }

  // An automatic load stops here: a generated question is a provider call the
  // user has to ask for (#14445).
  if (structuredOnly) return { category, exhausted: true };

  // More answers than structured ones: at least one AI/fallback question was answered
  const fallbackAlreadyAnswered = questionsAnswered > structuredAnswered;

  // Generate follow-up question using AI
  const { content: existingSoul, ...context } = await getDigitalTwinContextWithDocs({
    maxTokens: 2000, includePrivacyContext: false, firstDocument: config.targetDoc
  });

  // Named only when the answer will count for it.
  const named = dimension && creditedDimension(category, dimension) === dimension;
  const gap = named && confidence?.gaps?.find((entry) => entry.dimension === dimension);

  const prompt = await buildPrompt('soul-enrichment', {
    category,
    categoryLabel: config.label,
    categoryDescription: config.description,
    existingSoul,
    questionsAnswered,
    dimensionLabel: named ? DIMENSION_LABELS[dimension] : '',
    suggestedQuestions: bulletList(gap?.suggestedQuestions ?? []),
    skippedQuestions: bulletList(skippedQuestions)
  }).catch(() => null);

  if (!prompt) {
    // Only serve the generic fallback once — if already answered, signal category is done
    if (fallbackAlreadyAnswered) return null;
    return {
      questionId: generateId(),
      category,
      question: `What else should your digital twin know about your ${config.label.toLowerCase()}?`,
      isGenerated: true,
      questionNumber: questionsAnswered + 1,
      totalQuestions: null
    };
  }

  const provider = providerOverride
    ? await requireEnabledProvider(providerOverride)
    : await getActiveProvider();

  if (!provider?.enabled) {
    throw new ServerError('No enabled AI provider available', { status: 400, code: 'NO_PROVIDER' });
  }

  const model = modelOverride || provider.defaultModel;

  const result = await callProviderAI(provider, model, prompt);
  if (result.error) throw new ServerError(result.error, { status: 502, code: 'AI_ERROR' });

  // If AI didn't produce a question, use generic fallback (but only once)
  let question = result.text?.trim();
  if (!question) {
    if (fallbackAlreadyAnswered) return null;
    question = `What else should your digital twin know about your ${config.label.toLowerCase()}?`;
  }

  return {
    questionId: generateId(),
    category,
    question,
    isGenerated: true,
    questionNumber: questionsAnswered + 1,
    totalQuestions: null, // Unlimited for generated questions
    context
  };
}

// Count one answer, and remember the text it adds to the document and which predefined question it was for.
// Every answer writes the list, so a count from an older version is read as answered text questions only once.
function recordAnswer(enrichment, category, addedText, questionIndex = -1) {
  const answered = new Set(answeredQuestionIndexes(enrichment, category));
  if (questionIndex !== -1) answered.add(questionIndex);
  enrichment.answeredQuestions = { ...enrichment.answeredQuestions, [category]: [...answered].sort((a, b) => a - b) };

  const count = (enrichment.questionsAnswered?.[category] || 0) + 1;
  enrichment.questionsAnswered = { ...enrichment.questionsAnswered, [category]: count };
  enrichment.lastSession = now();
  recordAnswerBlock(enrichment, ENRICHMENT_CATEGORIES[category].targetDoc, addedText, enrichment.lastSession);

  // 3+ answers complete a category
  if (count >= 3 && !enrichment.completedCategories.includes(category)) {
    enrichment.completedCategories.push(category);
  }
}

// File append + meta update share withMetaLock so overlapping answers cannot
// each read the same markdown and drop one another's block.
const processScaleAnswer = data =>
  withBackupAssetPublication(() => withMetaLock(() => processScaleAnswerLeased(data)));

async function readEnrichmentTarget(config) {
  await ensureSoulDir();
  const targetPath = join(DIGITAL_TWIN_DIR, config.targetDoc);
  const previousContent = await readFile(targetPath).catch((err) => {
    if (err.code === 'ENOENT') return null;
    throw err;
  });
  return { targetPath, previousContent };
}

// Reads the target doc (or its header) and reports whether this exact block was already appended.
async function readTargetForAppend(config, formattedContent) {
  const target = await readEnrichmentTarget(config);
  const existingContent = target.previousContent?.toString('utf8') ?? `# ${config.label}\n\n`;
  return { ...target, existingContent, duplicate: existingContent.includes(formattedContent) };
}

async function saveEnrichmentDocument({ targetPath, previousContent }, content, meta) {
  await atomicWrite(targetPath, content, { mode: 0o600, dirMode: 0o700 });
  try {
    await saveMeta(meta);
  } catch (err) {
    // A stranded answer would look like a duplicate on retry.
    try {
      if (previousContent === null) await unlink(targetPath);
      else await atomicWrite(targetPath, previousContent, { mode: 0o600, dirMode: 0o700 });
    } catch {
      console.error('❌ Digital twin enrichment restore failed');
    }
    throw err;
  }
}

async function processScaleAnswerLeased(data) {
  const { category, question, scaleValue, scaleQuestionId } = data;
  const config = ENRICHMENT_CATEGORIES[category];
  if (!config) throw new Error(`Unknown enrichment category: ${category}`);

  const scaleDef = SCALE_QUESTIONS.find(q => q.id === scaleQuestionId);
  if (!scaleDef) throw new Error(`Unknown scale question: ${scaleQuestionId}`);

  // Convert 1-5 to 0-1, apply direction
  const rawScore = (scaleValue - 1) / 4;
  const adjustedScore = scaleDef.direction === 1 ? rawScore : (1 - rawScore);

  const labelText = scaleDef.labels[scaleValue - 1] || String(scaleValue);
  const formattedContent = `### ${question}\n\nResponse: ${labelText} (${scaleValue}/5)\n\n`;
  const target = await readTargetForAppend(config, formattedContent);

  const currentMeta = await loadMeta();
  if (target.duplicate) {
    // Same answer already applied: leave the cached meta untouched.
    return {
      category,
      targetDoc: config.targetDoc,
      contentAdded: '',
      traitsUpdated: false,
      dimension: scaleDef.dimension,
      newConfidence: currentMeta.confidence?.dimensions?.[scaleDef.dimension]
    };
  }
  const meta = structuredClone(currentMeta);
  if (!meta.traits) meta.traits = {};

  // Update trait score via weighted moving average
  if (scaleDef.traitPath) {
    const parts = scaleDef.traitPath.split('.');
    const section = parts[0]; // e.g. 'bigFive' or 'communicationProfile'
    const field = parts[1];   // e.g. 'O' or 'formality'

    if (!meta.traits[section]) meta.traits[section] = {};
    // A stored non-number (bad earlier write or peer) must not poison the blend with NaN.
    const stored = meta.traits[section][field];
    const existing = typeof stored === 'number' && Number.isFinite(stored) ? stored : null;

    // communicationProfile fields are integer 1-10
    if (section === 'communicationProfile') {
      const mapped = Math.round(adjustedScore * 9) + 1; // 1-10
      meta.traits[section][field] = existing == null
        ? mapped
        : Math.round(existing * (1 - SCALE_WEIGHT) + mapped * SCALE_WEIGHT);
    } else {
      meta.traits[section][field] = existing == null
        ? Math.round(adjustedScore * 100) / 100
        : Math.round((existing * (1 - SCALE_WEIGHT) + adjustedScore * SCALE_WEIGHT) * 100) / 100;
    }

    meta.traits.lastAnalyzed = now();
  }

  // Before the rating is stored: a count without a list is split by the ratings it holds.
  recordAnswer(meta.enrichment, category, formattedContent);
  meta.enrichment.scaleQuestionsAnswered = { ...meta.enrichment.scaleQuestionsAnswered, [scaleQuestionId]: scaleValue };

  // After the answer is recorded: the derived gaps count it.
  boostConfidenceDimension(meta, scaleDef.dimension);

  ensureDocumentInMeta(meta, config.targetDoc, config.label, config.targetCategory || 'enrichment');

  await saveEnrichmentDocument(target, target.existingContent + '\n' + formattedContent, meta);

  digitalTwinEvents.emit('traits:updated', meta.traits);
  digitalTwinEvents.emit('confidence:calculated', meta.confidence);

  console.log(`📊 Scale answer processed for ${category} (${scaleDef.dimension})`);

  return {
    category,
    targetDoc: config.targetDoc,
    contentAdded: formattedContent,
    traitsUpdated: true,
    dimension: scaleDef.dimension,
    newConfidence: meta.confidence?.dimensions?.[scaleDef.dimension]
  };
}

export async function processEnrichmentAnswer(data) {
  const { confidence } = await loadMeta();
  const result = await saveEnrichmentAnswer(data);
  // An answer raises one dimension. Without an estimate, the others would have no score and no gap.
  if (!confidence) await refreshLocalConfidence();
  return result;
}

async function saveEnrichmentAnswer(data) {
  // Branch for scale questions
  if (data.questionType === 'scale') return processScaleAnswer(data);

  const { category, question, answer, dimension, providerOverride, modelOverride } = data;
  const config = ENRICHMENT_CATEGORIES[category];

  if (!config) {
    throw new Error(`Unknown enrichment category: ${category}`);
  }

  // Generate content to add to the target document
  const provider = providerOverride
    ? await requireEnabledProvider(providerOverride)
    : await getActiveProvider();

  let formattedContent = `### ${question}\n\n${answer}\n\n`;

  if (provider?.enabled) {
    const prompt = await buildPrompt('soul-enrichment-process', {
      category,
      categoryLabel: config.label,
      question,
      answer
    }).catch(() => null);

    if (prompt) {
      const result = await callProviderAI(provider, modelOverride || provider.defaultModel, prompt);
      if (!result.error && result.text) {
        formattedContent = result.text.trim() || formattedContent;
      }
    }
  }

  // Provider work finishes before admission; only the durable publication drains.
  return withBackupAssetPublication(() => withMetaLock(() => persistEnrichmentAnswer(category, config, question, formattedContent, dimension)));
}

async function persistEnrichmentAnswer(category, config, question, formattedContent, requestedDimension) {
  const target = await readTargetForAppend(config, formattedContent);
  if (target.duplicate) {
    // Same answer already applied: no second block, no counter bump.
    return { category, targetDoc: config.targetDoc, contentAdded: '' };
  }

  const meta = structuredClone(await loadMeta());
  recordAnswer(meta.enrichment, category, formattedContent, config.questions.indexOf(question));
  const dimension = creditedDimension(category, requestedDimension);

  ensureDocumentInMeta(meta, config.targetDoc, config.label, config.targetCategory || 'enrichment');

  if (dimension) {
    // A recalculation reads the answers back, and the category alone does not say which dimension.
    if (dimension !== CATEGORY_DIMENSIONS[category]) {
      const moved = meta.enrichment.redirectedAnswers?.[category] ?? {};
      meta.enrichment.redirectedAnswers = {
        ...meta.enrichment.redirectedAnswers,
        [category]: { ...moved, [dimension]: (moved[dimension] ?? 0) + 1 }
      };
    }
    boostConfidenceDimension(meta, dimension);
  }

  await saveEnrichmentDocument(target, target.existingContent + '\n' + formattedContent, meta);

  digitalTwinEvents.emit('confidence:calculated', meta.confidence);

  console.log(`🧬 Enrichment answer processed for ${category}${dimension ? ` (${dimension})` : ''}`);

  return {
    category,
    targetDoc: config.targetDoc,
    contentAdded: formattedContent,
    dimension,
    newConfidence: dimension ? meta.confidence?.dimensions?.[dimension] : undefined
  };
}

export async function getEnrichmentProgress() {
  const meta = await loadMeta();
  const categories = Object.keys(ENRICHMENT_CATEGORIES);

  const progress = {};
  for (const cat of categories) {
    const config = ENRICHMENT_CATEGORIES[cat];
    const answered = meta.enrichment.questionsAnswered?.[cat] || 0;
    const baseQuestions = config.questions.length;
    progress[cat] = {
      answered,
      baseQuestions,
      listBased: !!config.listBased,
      completed: meta.enrichment.completedCategories.includes(cat),
      percentage: Math.min(100, Math.round((answered / baseQuestions) * 100))
    };
  }

  return {
    categories: progress,
    completedCount: meta.enrichment.completedCategories.length,
    totalCategories: categories.length,
    lastSession: meta.enrichment.lastSession
  };
}

/**
 * Analyze a list of items (books, movies, music) and generate document content
 * @param {string} category - The enrichment category
 * @param {Array} items - Array of { title, note } objects
 * @param {string} providerId - Provider to use for analysis
 * @param {string} model - Model to use
 * @returns {Object} - { analysis, suggestedContent, items }
 */
export async function analyzeEnrichmentList(category, items, providerId, model) {
  const config = ENRICHMENT_CATEGORIES[category];
  if (!config) {
    throw new Error(`Unknown enrichment category: ${category}`);
  }

  if (!config.listBased) {
    throw new ServerError(`Category ${category} does not support list-based enrichment`, { status: 400, code: 'VALIDATION_ERROR' });
  }

  if (!items || items.length === 0) {
    throw new Error('No items provided');
  }

  const provider = await requireEnabledProvider(providerId);

  // Format items for the prompt
  const itemsList = items.map((item, i) => {
    let entry = `${i + 1}. ${item.title}`;
    if (item.note) {
      entry += `\n   User's note: ${item.note}`;
    }
    return entry;
  }).join('\n\n');

  // Build the analysis prompt
  const prompt = `You are analyzing someone's ${config.label.toLowerCase()} to understand their personality, values, and preferences.

${config.analyzePrompt}

## Items provided:

${itemsList}

## Your task:

1. **Analysis**: For each item, briefly note what it might reveal about the person (themes, values, intellectual interests, emotional patterns).

2. **Patterns**: Identify 3-5 overarching patterns or themes across all choices.

3. **Personality Insights**: What does this collection suggest about the person's:
   - Intellectual interests and curiosities
   - Values and worldview
   - Aesthetic preferences
   - Emotional landscape

4. **Generate Document**: Create a markdown document for ${config.targetDoc} that captures these insights in a format useful for an AI digital twin.

Respond in JSON format:
\`\`\`json
{
  "itemAnalysis": [
    { "title": "...", "insights": "..." }
  ],
  "patterns": ["pattern 1", "pattern 2", ...],
  "personalityInsights": {
    "intellectualInterests": "...",
    "valuesWorldview": "...",
    "aestheticPreferences": "...",
    "emotionalLandscape": "..."
  },
  "suggestedDocument": "# ${config.label}\\n\\n..."
}
\`\`\``;

  const result = await callProviderAI(provider, model, prompt);
  if (result.error) {
    throw new Error(result.error);
  }

  const responseText = result.text || '';

  // Parse the JSON response. The prompt contains a fenced schema example;
  // walk all balanced blocks so a provider echo cannot win over the answer.
  const responseSource = prompt && responseText.includes(prompt)
    ? responseText.replace(prompt, '')
    : responseText;
  const { value: parsed } = extractJson(responseSource, {
    skipInnerFence: true,
    shapePredicate: (value) => value && typeof value === 'object' && !Array.isArray(value)
      && ['itemAnalysis', 'patterns', 'personalityInsights', 'suggestedDocument']
        .some((key) => key in value),
  });
  // Blank and wrong-type entries are dropped before deciding whether anything was said.
  const isText = (value) => typeof value === 'string' && value.trim().length > 0;
  const list = (value) => (Array.isArray(value) ? value : []);
  const itemAnalysis = list(parsed?.itemAnalysis).filter((entry) => isText(entry?.title) && isText(entry.insights));
  const patterns = list(parsed?.patterns).filter(isText);
  // A model may answer one insight as a list; the page shows each as one string.
  const insights = isPlainObject(parsed?.personalityInsights) ? parsed.personalityInsights : {};
  const personalityInsights = Object.fromEntries(Object.entries(insights)
    .map(([key, value]) => [key, Array.isArray(value) ? value.filter(isText).join(', ') : value])
    .filter(([, value]) => isText(value)));
  const suggestedDocument = isText(parsed?.suggestedDocument) ? parsed.suggestedDocument : '';
  if (!itemAnalysis.length && !patterns.length && !Object.keys(personalityInsights).length && !suggestedDocument) {
    return { error: UNREADABLE_REPLY };
  }

  return {
    category,
    items,
    itemAnalysis,
    patterns,
    personalityInsights,
    suggestedDocument,
    targetDoc: config.targetDoc,
    targetCategory: config.targetCategory,
    // Saving overwrites the whole file, so the page says so before it does.
    replaces: (await readEnrichmentTarget(config)).previousContent !== null
  };
}

/**
 * Save a list and its analyzed document. Without `content` the document, if there is one, stays as it is.
 */
export const saveEnrichmentListDocument = (category, content, items) =>
  withBackupAssetPublication(() => withMetaLock(() => saveEnrichmentListDocumentLeased(category, content, items)));

async function saveEnrichmentListDocumentLeased(category, content, items) {
  const config = ENRICHMENT_CATEGORIES[category];
  if (!config) {
    throw new Error(`Unknown enrichment category: ${category}`);
  }

  const target = content && await readEnrichmentTarget(config);
  const meta = structuredClone(await loadMeta());

  // A list with its document completes the category
  if (content && !meta.enrichment.completedCategories.includes(category)) {
    meta.enrichment.completedCategories.push(category);
  }

  // Store the list items for future reference/editing
  if (!meta.enrichment.listItems) {
    meta.enrichment.listItems = {};
  }
  meta.enrichment.listItems[category] = items;

  // Track items as answered questions so progress displays correctly
  if (!meta.enrichment.questionsAnswered) meta.enrichment.questionsAnswered = {};
  meta.enrichment.questionsAnswered[category] = items.length;

  meta.enrichment.lastSession = now();
  meta.enrichment.listItemsUpdatedAt = { ...meta.enrichment.listItemsUpdatedAt, [category]: meta.enrichment.lastSession };

  if (content) {
    ensureDocumentInMeta(meta, config.targetDoc, config.label, config.targetCategory || 'enrichment');
    await saveEnrichmentDocument(target, content, meta);
  } else {
    await saveMeta(meta);
  }

  console.log(`🧬 Saved list-based enrichment for ${category} (${items.length} items)`);

  return {
    category,
    targetDoc: content ? config.targetDoc : null,
    itemCount: items.length
  };
}

/**
 * Get previously saved list items for a category
 */
export async function getEnrichmentListItems(category) {
  const meta = await loadMeta();
  return meta.enrichment.listItems?.[category] || [];
}
