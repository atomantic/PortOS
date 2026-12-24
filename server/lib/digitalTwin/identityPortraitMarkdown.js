/**
 * Pure markdown builders for the identity sections of the Legacy Portrait and the Legacy Bundle (personality, taste, longevity, autobiography).
 *
 * Each builder reads the shape its writer really stores: traits as `{ bigFive, valuesHierarchy, communicationProfile }` (digitalTwinSchemas), taste sections with a `summary` (taste-questionnaire), longevity as `lifeExpectancy.{baseline,adjusted}` (identity/longevity) and stories with `promptText` and `themeLabel` (autobiography). Builders return body blocks without a section heading, or an empty array when the data has nothing to say, so callers decide the heading and separators. `redact` is applied to free text at the call site's choice.
 */

const identity = (text) => text;

const BIG_FIVE_NAMES = Object.freeze({
  O: 'Openness',
  C: 'Conscientiousness',
  E: 'Extraversion',
  A: 'Agreeableness',
  N: 'Neuroticism',
});

const isScore = (v) => typeof v === 'number' && Number.isFinite(v);

function titleize(s) {
  return String(s || '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^./, c => c.toUpperCase());
}

/** Number of Big Five scores plus ranked values present in a stored traits object. */
export function traitCount(traits) {
  const bigFive = Object.keys(BIG_FIVE_NAMES).filter(k => isScore(traits?.bigFive?.[k])).length;
  const values = Array.isArray(traits?.valuesHierarchy) ? traits.valuesHierarchy.filter(v => v?.value).length : 0;
  return bigFive + values;
}

const bigFiveRows = (traits) => Object.entries(BIG_FIVE_NAMES)
  .filter(([key]) => isScore(traits?.bigFive?.[key]))
  .map(([key, name]) => [name, `${Math.round(traits.bigFive[key] * 100)}/100`]);

/** Stored values, the most important first. */
export const rankedValues = (traits) => (Array.isArray(traits?.valuesHierarchy) ? traits.valuesHierarchy : [])
  .filter(v => v?.value)
  .sort((a, b) => (a.priority ?? Infinity) - (b.priority ?? Infinity));

const communicationRows = (cp, redact = identity) => [
  ['Formality', isScore(cp?.formality) && `${cp.formality}/10`],
  ['Verbosity', isScore(cp?.verbosity) && `${cp.verbosity}/10`],
  ['Preferred tone', cp?.preferredTone && redact(cp.preferredTone)],
  ['Emoji usage', cp?.emojiUsage],
].filter(([, value]) => value);

/** The whole stored communication profile as `[name, text]` rows. */
export const communicationProfileRows = (cp) => [
  ...communicationRows(cp),
  ['Average sentence length', isScore(cp?.avgSentenceLength) && `${cp.avgSentenceLength} words`],
  ['Distinctive markers', Array.isArray(cp?.distinctiveMarkers) && cp.distinctiveMarkers.join(', ')],
].filter(([, value]) => value);

/** Stored traits as `[name, text]` rows in reading order. Equal rows mean the reader sees the same traits. */
export function traitRows(traits) {
  return [
    ...bigFiveRows(traits),
    ...communicationProfileRows(traits?.communicationProfile),
    ['Values in order', rankedValues(traits).map(v => v.value).join(', ')],
  ].filter(([, value]) => value);
}

export function traitsMd(traits, { redact = identity } = {}) {
  const blocks = [];
  const bigFive = bigFiveRows(traits).map(([name, score]) => `- **${name}**: ${score}`);
  if (bigFive.length) blocks.push(bigFive.join('\n'));

  const values = rankedValues(traits).map(v => `- ${redact(v.value)}${v.description ? `: ${redact(v.description)}` : ''}`);
  if (values.length) blocks.push(`**Values, in priority order**\n\n${values.join('\n')}`);

  const comm = communicationRows(traits?.communicationProfile, redact).map(([name, value]) => `- ${name}: ${value}`);
  if (comm.length) blocks.push(`**Communication style**\n\n${comm.join('\n')}`);
  return blocks;
}

export function tasteMd(taste, { redact = identity } = {}) {
  const blocks = [];
  for (const section of (Array.isArray(taste?.sections) ? taste.sections : [])) {
    // A corrected answer can reopen a section that has its summary.
    if (section?.summary) blocks.push(`### ${section.label}\n`, redact(section.summary));
  }
  return blocks;
}

export function longevityMd(longevity) {
  const { adjusted, baseline } = longevity?.lifeExpectancy || {};
  const lines = [];
  if (isScore(adjusted)) lines.push(`- **Estimated life expectancy**: ${adjusted} years`);
  if (isScore(baseline)) lines.push(`- **Baseline**: ${baseline} years`);
  return lines.length ? [lines.join('\n')] : [];
}

/** Stories grouped under their theme label (`level` is the heading depth), each led by the question it answers. */
export function autobiographyMd(stories, { level = 2, redact = identity } = {}) {
  const sorted = [...(Array.isArray(stories) ? stories : [])].sort((a, b) =>
    (a.themeId || '').localeCompare(b.themeId || '') ||
    String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  const blocks = [];
  let theme = null;
  for (const story of sorted) {
    if (story.themeId !== theme) {
      theme = story.themeId;
      const label = story.themeLabel || (theme ? titleize(theme) : 'Miscellaneous');
      blocks.push(`${'#'.repeat(level)} ${label}\n`);
    }
    if (story.promptText) blocks.push(`> *${redact(story.promptText)}*\n`);
    if (story.content) blocks.push(redact(story.content));
  }
  return blocks;
}
