/**
 * Pure markdown builders for the identity sections of the Legacy Portrait and the Legacy Bundle (personality, taste, longevity, autobiography).
 *
 * Each builder reads the shape its writer really stores: traits as `{ bigFive, valuesHierarchy, communicationProfile }` (digitalTwinSchemas), taste sections with `status: 'completed'` (taste-questionnaire), longevity as `lifeExpectancy.{baseline,adjusted}` (identity/longevity) and stories with `promptText` and `themeLabel` (autobiography). Builders return body blocks without a section heading, or an empty array when the data has nothing to say, so callers decide the heading and separators. `redact` is applied to free text at the call site's choice.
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

export function traitsMd(traits, { redact = identity } = {}) {
  const blocks = [];
  const bigFive = Object.entries(BIG_FIVE_NAMES)
    .filter(([key]) => isScore(traits?.bigFive?.[key]))
    .map(([key, name]) => `- **${name}**: ${Math.round(traits.bigFive[key] * 100)}/100`);
  if (bigFive.length) blocks.push(bigFive.join('\n'));

  const values = (Array.isArray(traits?.valuesHierarchy) ? traits.valuesHierarchy : [])
    .filter(v => v?.value)
    .sort((a, b) => (a.priority ?? Infinity) - (b.priority ?? Infinity))
    .map(v => `- ${redact(v.value)}${v.description ? `: ${redact(v.description)}` : ''}`);
  if (values.length) blocks.push(`**Values, in priority order**\n\n${values.join('\n')}`);

  const cp = traits?.communicationProfile;
  const comm = [];
  if (isScore(cp?.formality)) comm.push(`- Formality: ${cp.formality}/10`);
  if (isScore(cp?.verbosity)) comm.push(`- Verbosity: ${cp.verbosity}/10`);
  if (cp?.preferredTone) comm.push(`- Preferred tone: ${redact(cp.preferredTone)}`);
  if (cp?.emojiUsage) comm.push(`- Emoji usage: ${cp.emojiUsage}`);
  if (comm.length) blocks.push(`**Communication style**\n\n${comm.join('\n')}`);
  return blocks;
}

export function tasteMd(taste, { redact = identity } = {}) {
  const blocks = [];
  for (const section of (Array.isArray(taste?.sections) ? taste.sections : [])) {
    if (section?.status !== 'completed') continue;
    blocks.push(`### ${section.label}\n`);
    if (section.summary) blocks.push(redact(section.summary));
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
