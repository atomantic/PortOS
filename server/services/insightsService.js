/**
 * Insights Service
 *
 * Cross-domain insights engine: correlates genome markers with blood test data
 * (rule-based), generates LLM taste-to-identity themes, and produces cross-domain
 * narrative summaries.
 *
 * Three insight domains:
 *   1. Genome-Health correlations (INS-01) — pure rule-based, no LLM
 *   2. Taste-identity themes (INS-02) — LLM generation, cached to disk
 *   3. Cross-domain narrative (INS-04) — LLM generation with diff support
 */

import { join } from 'path';
import { insightThemeSchema } from '../lib/insightsValidation.js';
import { atomicWrite, PATHS, ensureDir, readJSONFile, unlinkGuarded } from '../lib/fileUtils.js';
import { createFileWriteQueue } from '../lib/fileWriteQueue.js';
import { getGenomeSummary } from './genome.js';
import { getBloodTests } from './meatspace/meatspaceHealth.js';
import { MARKER_CATEGORIES, CURATED_MARKERS } from '../lib/curatedGenomeMarkers.js';
import { getTasteProfile } from './taste-questionnaire.js';
import { getActiveProvider, getProviderById } from './provider/providers.js';
import { getCorrelationData, hasAppleHealthData } from './appleHealthQuery.js';
import { assertRequestFitsContext } from './promptRunner/localBudget.js';
import { userLocalToday } from './userTimezone.js';
import { ymdShift } from '../lib/post/postStreak.js';
import { estimateTokens } from '../lib/contextBudget.js';
import { stripCodeFences, parseLLMJSON, callProviderAISimple } from './aiProvider.js';

const MARKER_BY_RSID = new Map(CURATED_MARKERS.map(m => [m.rsid, m]));

const INSIGHTS_DIR = join(PATHS.data, 'insights');
const THEMES_FILE = join(INSIGHTS_DIR, 'themes.json');
const NARRATIVE_FILE = join(INSIGHTS_DIR, 'narrative.json');
const queueNarrativeWrite = createFileWriteQueue();
let narrativeEpoch = 0;

// =============================================================================
// CATEGORY → BLOOD ANALYTE MAPPING
// =============================================================================

const CATEGORY_BLOOD_MAP = {
  cardiovascular: ['total_cholesterol', 'ldl', 'hdl', 'triglycerides', 'homocysteine'],
  iron: ['ferritin', 'serum_iron', 'transferrin_saturation', 'tibc'],
  methylation: ['homocysteine', 'b12', 'folate'],
  diabetes: ['fasting_glucose', 'hba1c', 'insulin'],
  thyroid: ['tsh', 't3', 't4'],
  nutrient: ['vitamin_d', 'b12', 'folate', 'magnesium', 'zinc']
};

// =============================================================================
// CONFIDENCE LEVELS (contextual labels — not causal claims)
// =============================================================================
// Two marker polarities:
//   - "protective"  : rare variant is desirable (e.g. FOXO3A longevity)
//                     `concern` just means "no benefit variant" — not a risk
//   - "risk"        : rare variant is undesirable (e.g. HFE iron overload)
//                     `concern` means carrier, `major_concern` means homozygous risk
//
// Inference: if a marker's rules contain `major_concern`, it's a risk marker.
// Otherwise it's treated as protective (only beneficial/typical/concern rules).

function inferMarkerPolarity(rules = []) {
  return rules.some(r => r.status === 'major_concern') ? 'risk' : 'protective';
}

const CONFIDENCE_PROTECTIVE = {
  beneficial:    { level: 'strong',   color: 'green',  label: 'Beneficial Variant' },
  typical:       { level: 'moderate', color: 'yellow', label: 'Partial Variant' },
  concern:       { level: 'neutral',  color: 'gray',   label: 'No Benefit Variant' },
  major_concern: { level: 'neutral',  color: 'gray',   label: 'No Benefit Variant' }
};

const CONFIDENCE_RISK = {
  beneficial:    { level: 'strong',      color: 'green',  label: 'No Risk Variant' },
  typical:       { level: 'moderate',    color: 'yellow', label: 'Typical' },
  concern:       { level: 'weak',        color: 'orange', label: 'Carrier' },
  major_concern: { level: 'significant', color: 'red',    label: 'Risk Variant' }
};

function confidenceForStatus(status, polarity) {
  const table = polarity === 'protective' ? CONFIDENCE_PROTECTIVE : CONFIDENCE_RISK;
  const entry = table[status];
  return entry ? { ...entry, polarity } : null;
}

// =============================================================================
// HELPERS
// =============================================================================

/**
 * Normalize blood analyte name for consistent lookups.
 * Lowercases, trims, and maps common abbreviation variants.
 */
function normalizeAnalyteName(name) {
  if (!name) return '';
  let normalized = name.toLowerCase().trim();

  // Common abbreviation / label mappings
  const abbreviationMap = {
    'ldl cholesterol': 'ldl',
    'hdl cholesterol': 'hdl',
    // MeatSpace's blood-test form stores total cholesterol under the bare key `cholesterol`.
    'cholesterol': 'total_cholesterol',
    'total cholesterol': 'total_cholesterol',
    'cholesterol total': 'total_cholesterol',
    'triglycerides': 'triglycerides',
    'homocysteine': 'homocysteine',
    'ferritin': 'ferritin',
    'serum iron': 'serum_iron',
    'iron': 'serum_iron',
    'transferrin saturation': 'transferrin_saturation',
    'tibc': 'tibc',
    'total iron binding capacity': 'tibc',
    'vitamin b12': 'b12',
    'b12': 'b12',
    'folate': 'folate',
    'folic acid': 'folate',
    'fasting glucose': 'fasting_glucose',
    'glucose': 'fasting_glucose',
    'hba1c': 'hba1c',
    'hemoglobin a1c': 'hba1c',
    'haemoglobin a1c': 'hba1c',
    'insulin': 'insulin',
    'tsh': 'tsh',
    'thyroid stimulating hormone': 'tsh',
    't3': 't3',
    'triiodothyronine': 't3',
    't4': 't4',
    'thyroxine': 't4',
    'vitamin d': 'vitamin_d',
    'vitamin d3': 'vitamin_d',
    '25-hydroxyvitamin d': 'vitamin_d',
    'magnesium': 'magnesium',
    'zinc': 'zinc'
  };

  return abbreviationMap[normalized] ?? normalized.replace(/\s+/g, '_');
}

/**
 * Extract the most recent value for each analyte from the blood tests array.
 * Returns a Map of normalized analyte name → { value, date, unit }.
 */
function getLatestBloodValues(tests) {
  const latest = new Map();

  for (const test of tests) {
    const { date, ...analytes } = test;
    for (const [key, val] of Object.entries(analytes)) {
      if (val === null || val === undefined) continue;

      const normalized = normalizeAnalyteName(key);
      if (!normalized) continue;

      const existing = latest.get(normalized);
      if (!existing || date > existing.date) {
        latest.set(normalized, {
          value: typeof val === 'object' ? val.value : val,
          unit: typeof val === 'object' ? val.unit ?? '' : '',
          date
        });
      }
    }
  }

  return latest;
}

// =============================================================================
// EXPORTED FUNCTIONS
// =============================================================================
//
// LLM TRIGGER CONTRACT (no-cold-bootstrap policy — see AGENTS.md "AI Provider
// Usage Policy"). The insights source data (genome, blood tests, taste profile,
// Apple Health) is sensitive, so provider calls must be *explicitly* user-driven:
//
//   - generateThemeAnalysis (INS-02) and refreshCrossDomainNarrative (INS-04)
//     are the ONLY functions here that call an AI provider. Each is reached solely
//     from an explicit POST (`/api/insights/themes/refresh`,
//     `/api/insights/narrative/refresh`) that the user triggers by clicking
//     "Refresh" in the Insights UI (CrossDomainTab / TasteIdentityTab handleRefresh).
//   - The read paths getThemeAnalysis / getCrossDomainNarrative are disk-only
//     (readJSONFile → cached JSON, never a provider call), mirroring the
//     initDrillCache/requestCacheFill split in meatspacePostDrillCache.js. The
//     Insights page mounts by calling ONLY these read paths.
//   - getGenomeHealthCorrelations (INS-01) is pure rule-based (no LLM).
//
// Boot/init (server/index.js) mounts the router only — it must NEVER call a
// generation function. No scheduler (taskSchedule / backupScheduler /
// cosJobScheduler) references insights. Do not add a
// boot-time warm-up, a background refresh, or a page-mount auto-generate — any
// new caller of the two generation functions must be a direct user action in the
// same request (or an explicitly user-configured scheduled automation).

/**
 * INS-01: Get genome-health correlations (pure rule-based, no LLM).
 * Groups genome markers by clinical category and matches blood test values.
 *
 * Returns { available: false, reason } when source data is missing.
 * Status labels indicate correlation strength — not causal claims.
 */
export async function getGenomeHealthCorrelations() {
  const summary = await getGenomeSummary();

  if (!summary?.uploaded) {
    return { available: false, reason: 'no_genome' };
  }

  const savedMarkers = summary.savedMarkers ?? {};

  // Filter out not_found markers
  const activeMarkers = Object.values(savedMarkers).filter(m => m.status !== 'not_found');

  // A failed blood-test read is reported as `failed`, never folded into `none`:
  // the tab must not tell a user with blood tests that none are on record.
  let bloodValues = new Map();
  let bloodTestsStatus = 'none';
  try {
    const bloodData = await getBloodTests();
    if (bloodData?.tests?.length) {
      bloodValues = getLatestBloodValues(bloodData.tests);
      bloodTestsStatus = 'ok';
    }
  } catch (err) {
    bloodTestsStatus = 'failed';
    console.warn(`⚠️ Insights could not read blood tests: ${err.message}`);
  }

  // Group markers by category
  const categoryMap = {};
  for (const marker of activeMarkers) {
    const cat = marker.category;
    if (!cat) continue;
    if (!categoryMap[cat]) {
      categoryMap[cat] = { markers: [], notFoundCount: 0 };
    }
    categoryMap[cat].markers.push(marker);
  }

  // Count not_found per category for context
  for (const marker of Object.values(savedMarkers)) {
    if (marker.status === 'not_found' && marker.category) {
      if (!categoryMap[marker.category]) {
        categoryMap[marker.category] = { markers: [], notFoundCount: 0 };
      }
      categoryMap[marker.category].notFoundCount++;
    }
  }

  // Build category output
  const categories = [];
  for (const [catKey, catData] of Object.entries(categoryMap)) {
    const catMeta = MARKER_CATEGORIES[catKey];
    const mappedAnalytes = CATEGORY_BLOOD_MAP[catKey] ?? [];

    const enrichedMarkers = catData.markers.map(marker => {
      // The synthetic APOE haplotype has no curated rules; it is a risk marker.
      const polarity = inferMarkerPolarity(
        MARKER_BY_RSID.get(marker.rsid)?.rules
          ?? (marker.rsid === 'apoe_haplotype' ? [{ status: 'major_concern' }] : undefined)
      );
      const confidence = confidenceForStatus(marker.status, polarity);

      const matchedBloodValues = mappedAnalytes
        .map(analyte => {
          const hit = bloodValues.get(analyte);
          return hit ? { analyte, ...hit } : null;
        })
        .filter(Boolean);

      return {
        rsid: marker.rsid,
        gene: marker.gene,
        name: marker.name,
        genotype: marker.genotype ?? null,
        status: marker.status,
        polarity,
        description: marker.description,
        implications: marker.implications,
        confidence,
        bloodLinked: mappedAnalytes.length > 0,
        matchedBloodValues,
        references: marker.references ?? []
      };
    });

    categories.push({
      category: catKey,
      label: catMeta?.label ?? catKey,
      icon: catMeta?.icon ?? 'Circle',
      color: catMeta?.color ?? 'gray',
      markers: enrichedMarkers,
      notFoundCount: catData.notFoundCount
    });
  }

  // Determine sources
  const sources = ['23andMe'];
  if (bloodTestsStatus === 'ok') sources.push('Blood Tests');

  // Check for Apple Health data availability
  const today = await userLocalToday();
  const appleHealthData = await getCorrelationData(ymdShift(today, -30), today).catch(() => null);
  if (hasAppleHealthData(appleHealthData?.dailyData)) sources.push('Apple Health');

  const totalMarkers = Object.values(savedMarkers).length;

  return {
    available: true,
    categories,
    totalMarkers,
    foundMarkers: activeMarkers.length,
    bloodTestsStatus,
    sources
  };
}

function normalizeThemes(entries) {
  if (!Array.isArray(entries)) return [];
  return entries.flatMap(entry => {
    const parsed = insightThemeSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

/** Taste sections with a generated summary: the only input theme generation reads. */
async function getCompletedTasteSections() {
  const tasteProfile = await getTasteProfile();
  return (tasteProfile?.sections ?? []).filter(s => s.summary);
}

/**
 * INS-02: Return cached taste-identity themes (no generation, disk-only).
 * Returns { available: false, reason: 'no_taste_data' } when nothing is cached and
 * no taste section is completed, else { reason: 'not_generated' } when only the
 * generation is missing.
 */
export async function getThemeAnalysis() {
  // Cache: explicit generation replaces themes entirely from authoritative source records.
  const cached = await readJSONFile(THEMES_FILE, null);
  const themes = normalizeThemes(cached?.themes);
  if (themes.length) return { ...cached, themes, available: true };
  if (!(await getCompletedTasteSections()).length) {
    return { available: false, reason: 'no_taste_data' };
  }
  return { available: false, reason: 'not_generated' };
}

/**
 * INS-02: Generate taste-identity themes via LLM and persist to disk.
 * Reads taste profile sections, constructs prompt, parses JSON response.
 *
 * LLM CALL — user-triggered only. See the trigger-contract note above. Reached
 * solely from POST /api/insights/themes/refresh (a user "Refresh" click). Never
 * call from boot, a warm-up, or a page-mount effect.
 *
 * @param {string} [providerId] - Optional provider ID override
 * @param {string} [model] - Optional model override
 */
export async function generateThemeAnalysis(providerId, model) {
  const completedSections = await getCompletedTasteSections();
  if (!completedSections.length) {
    return { available: false, reason: 'no_taste_data' };
  }

  const provider = providerId
    ? await getProviderById(providerId)
    : await getActiveProvider();

  if (!provider) {
    return { available: false, reason: 'no_provider' };
  }

  const selectedModel = model ?? provider.defaultModel;

  const sectionContext = completedSections
    .map(s => `## ${s.label}\n${s.summary}`)
    .join('\n\n');

  const prompt = `You are analyzing taste preference data to identify patterns that reveal identity-level themes.

The data below contains questionnaire summaries across different aesthetic and lifestyle domains.

${sectionContext}

Based on these preference summaries, identify 3-5 cross-domain themes that reveal this person's core aesthetic identity and values. The data indicates patterns — analyze them objectively.

Respond with a JSON array only (no markdown fences, no explanation). Each element must have:
- "title": short theme name (3-6 words)
- "narrative": 2-3 sentence analytical description in third-person ("The data indicates...", "This pattern suggests...")
- "evidence": array of objects with "preference" (specific preference observed), "domain" (which section), "connection" (how it connects to the theme)
- "strength": one of "strong", "moderate", "tentative"

Example format:
[{"title":"...","narrative":"...","evidence":[{"preference":"...","domain":"...","connection":"..."}],"strength":"strong"}]`;

  const result = await callProviderAISimple(provider, selectedModel, prompt, {
    source: 'insights-taste-themes',
    temperature: 0.4,
    max_tokens: 2000
  });

  if (result.error) {
    return { available: false, reason: result.error };
  }

  let parsed;
  try {
    parsed = parseLLMJSON(result.text);
  } catch {
    return { available: false, reason: 'invalid_response' };
  }
  const themes = normalizeThemes(Array.isArray(parsed) ? parsed : parsed?.themes);
  if (!themes.length) {
    return { available: false, reason: 'invalid_response' };
  }

  await ensureDir(INSIGHTS_DIR);
  const output = {
    themes,
    generatedAt: new Date().toISOString(),
    model: selectedModel
  };
  await atomicWrite(THEMES_FILE, output, { mode: 0o600, dirMode: 0o700 });

  console.log(`🧠 Taste-identity themes generated: ${themes.length} themes`);

  return { ...output, available: true };
}

/**
 * INS-04: Return cached cross-domain narrative (no generation).
 * Returns { available: false, reason: 'not_generated' } if no cache exists.
 */
export async function getCrossDomainNarrative() {
  // Read-only presentation; refresh uses a separate strict read to retain the prior narrative.
  const cached = await readJSONFile(NARRATIVE_FILE, null);
  if (!cached) {
    return { available: false, reason: 'not_generated' };
  }
  return { ...cached, available: true };
}

/**
 * INS-04: Remove the cached cross-domain narrative (e.g. when genome data is deleted).
 * Idempotent: ignores ENOENT and rethrows unexpected filesystem errors.
 * When supplied, afterClear removes the source data while new refreshes wait.
 */
export function clearCrossDomainNarrative(afterClear) {
  return queueNarrativeWrite(async () => {
    narrativeEpoch++;
    await unlinkGuarded(NARRATIVE_FILE).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    await afterClear?.();
  });
}

const mean = values => values.reduce((sum, v) => sum + v, 0) / values.length;

/** Every marker category with markers: status, genotype and matched blood values. */
function buildGenomeSection(genomeCorrResult) {
  if (!genomeCorrResult?.available) return null;
  const lines = genomeCorrResult.categories
    .filter(c => c.markers.length > 0)
    .map(c => {
      const markers = c.markers
        .map(m => `${m.name ?? m.gene} (${[m.genotype, m.confidence?.label ?? m.status].filter(Boolean).join(', ')})`)
        .join('; ');
      // Matched blood values depend on the category only, so list them once.
      const blood = (c.markers[0].matchedBloodValues ?? [])
        .map(b => `${b.analyte} ${b.value}${b.unit ? ` ${b.unit}` : ''} (${b.date})`)
        .join(', ');
      return `- ${c.label}: ${markers}${blood ? ` | blood: ${blood}` : ''}`;
    });
  return lines.length ? `GENOME HEALTH MARKERS:\n${lines.join('\n')}` : null;
}

/** Compact 90-day Apple Health summary; each figure carries its own day count and is omitted when absent. */
function buildAppleHealthSection(dailyData) {
  if (!hasAppleHealthData(dailyData)) return null;
  const figure = (label, key, unit = '') => {
    const values = dailyData.map(d => d?.[key]).filter(v => Number.isFinite(v));
    if (!values.length) return null;
    const n = values.length;
    return `- ${label}: ${Math.round(mean(values) * 10) / 10}${unit} (${n} day${n === 1 ? '' : 's'})`;
  };
  const lines = [
    figure('Mean daily steps', 'steps'),
    figure('Mean heart rate', 'hr', ' bpm'),
    figure('Mean resting heart rate', 'restingHr', ' bpm'),
    figure('Mean HRV (SDNN)', 'hrv', ' ms'),
    figure('Mean alcohol on logged days', 'alcoholGrams', ' g'),
    figure('Mean nicotine on logged days', 'nicotineMg', ' mg')
  ].filter(Boolean);
  return lines.length ? `APPLE HEALTH (last 90 days):\n${lines.join('\n')}` : null;
}

/**
 * INS-04: Generate cross-domain narrative via LLM with diff support.
 * Gathers genome, taste-identity, and Apple Health context; writes narrative
 * to disk preserving previousText for client-side diff.
 *
 * LLM CALL — user-triggered only. See the trigger-contract note above. Reached
 * solely from POST /api/insights/narrative/refresh (a user "Refresh" click).
 * Never call from boot, a warm-up, or a page-mount effect.
 *
 * @param {string} [providerId] - Optional provider ID override
 * @param {string} [model] - Optional model override
 */
export async function refreshCrossDomainNarrative(providerId, model) {
  // Capture the epoch and diff baseline together, after any pending deletion.
  const { epoch, existingNarrative } = await queueNarrativeWrite(async () => ({
    epoch: narrativeEpoch,
    existingNarrative: await readJSONFile(NARRATIVE_FILE, null, { strict: true })
  }));

  const provider = providerId
    ? await getProviderById(providerId)
    : await getActiveProvider();

  if (!provider) {
    return { available: false, reason: 'no_provider' };
  }

  const selectedModel = model ?? provider.defaultModel;

  // Gather context from all domains
  const today = await userLocalToday();
  const [genomeCorrResult, themeResult, appleHealthData] = await Promise.all([
    getGenomeHealthCorrelations().catch(() => null),
    getThemeAnalysis().catch(() => null),
    getCorrelationData(ymdShift(today, -90), today).catch(() => null)
  ]);

  // Build context sections
  const contextParts = [];

  const genomeSection = buildGenomeSection(genomeCorrResult);
  if (genomeSection) contextParts.push(genomeSection);

  if (themeResult?.themes?.length) {
    const themes = themeResult.themes
      .map(t => `- ${t.title} (${t.strength}): ${t.narrative}`)
      .join('\n');
    contextParts.push(`TASTE-IDENTITY THEMES:\n${themes}`);
  }

  const appleHealthSection = buildAppleHealthSection(appleHealthData?.dailyData);
  if (appleHealthSection) contextParts.push(appleHealthSection);

  if (!contextParts.length) {
    return { available: false, reason: 'no_data' };
  }

  const prompt = `You are generating a cross-domain personal narrative based on health, genome, and lifestyle data.

${contextParts.join('\n\n')}

Write a 2-3 paragraph analytical narrative in second person ("Your data shows...") that synthesizes patterns across these domains. Be specific but accessible. Focus on actionable insights and meaningful connections between domains. Do not make medical claims — frame findings as patterns and correlations.

Respond with only the narrative text, no JSON, no headings, no markdown.`;

  // Refuse an over-window prompt with the count instead of cutting it silently.
  try {
    await assertRequestFitsContext(provider, selectedModel, { requiredContextTokens: estimateTokens(prompt) });
  } catch (err) {
    if (err?.errorAnalysis?.category === 'context-length') {
      return { available: false, reason: err.message };
    }
    throw err;
  }

  const result = await callProviderAISimple(provider, selectedModel, prompt, {
    source: 'insights-narrative',
    persistContent: false,
    temperature: 0.5,
    max_tokens: 2000
  });

  if (result.error) {
    return { available: false, reason: result.error };
  }

  const newText = stripCodeFences(result.text);

  return queueNarrativeWrite(async () => {
    // The provider ran outside the queue. Recheck inside it before writing or
    // returning text (including the prior narrative used for comparison).
    if (epoch !== narrativeEpoch) return { available: false, reason: 'not_generated' };

    const output = {
      text: newText,
      previousText: existingNarrative?.text ?? null,
      generatedAt: new Date().toISOString(),
      previousGeneratedAt: existingNarrative?.generatedAt ?? null,
      model: selectedModel
    };
    await atomicWrite(NARRATIVE_FILE, output, { mode: 0o600, dirMode: 0o700 });

    console.log(`🔮 Cross-domain narrative generated (${newText.length} chars)`);
    return { ...output, available: true };
  });
}
