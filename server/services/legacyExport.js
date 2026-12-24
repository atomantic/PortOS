/**
 * Legacy Export — a portable, self-contained identity bundle.
 *
 * Gathers identity across every PortOS domain (digital twin, personas, social
 * accounts, autobiography, brain, memories, goals, health) into a zip of
 * Markdown + machine-readable JSON + a SHA-256 `manifest.json`. The bundle is readable with **zero PortOS
 * running** — plain Markdown/JSON, no database. Closes the GOALS "Knowledge
 * Legacy" gap (issue #901).
 *
 * Modeled after `backup.js`: gather data (each source degrades to a fallback so
 * one missing domain never fails the export), build per-section Markdown + JSON,
 * compute a SHA-256 manifest, emit `legacy-export:*` socket events, and return a
 * single zip Buffer via the dependency-free `zipWriter.js`.
 *
 * The bundle can include a PDF rendering of the same sections
 * (`legacy-portrait.pdf`). The export UI is the Legacy Export tab in Digital Twin.
 */

import { emitToOperatorsOn } from './socketIo.js';
import { createHash } from 'node:crypto';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { createZipAsync } from '../lib/zipWriter.js';
import { wrapToWidth } from '../lib/pdfTextWrap.js';
import { getCurrentVersion } from './updateChecker.js';
import { exportDigitalTwin } from './digitalTwin/digital-twin-export.js';
import { getStories } from './autobiography.js';
import { getPersonas } from './digitalTwin/digital-twin-personas.js';
import { getAllAccounts, PLATFORMS } from './socialAccounts.js';
import { getGenomeSummary } from './genome.js';
import { getTasteProfile } from './taste-questionnaire.js';
import { getChronotype, getLongevity } from './identity.js';
import { isStatedLongevity } from './identity/longevity.js';
import { isStatedChronotype } from './identity/chronotype.js';
import { foundMarkerCount } from './identity/markers.js';
import { getTraits } from './digitalTwin/digital-twin-analysis.js';
import { autobiographyMd, longevityMd, tasteMd, traitCount, traitsMd } from '../lib/digitalTwin/identityPortraitMarkdown.js';
import { describeTraitAdjustments } from '../lib/personaTraitBlend.js';
import { getAll as getBrainAll } from './brain/brainStorage.js';
import { getBrainMemoryLinks, getMemories, peekMemories } from './memory/memoryBackend.js';
import { bridgeKey, brainRecordToMemory } from './brain/brainMemoryBridge.js';
import { importedConversationText } from './chatgptImport.js';
import { PERSISTENT_MIND_MEMORY_PROTECTION_TAGS } from '../lib/persistent/persistentMindMemory.js';
import { PERSISTENT_MIND_ID } from '../lib/persistent/persistentMindTrajectory.js';
import { PERSISTENT_MIND_CHOSEN_NAME_TAG } from '../lib/persistent/persistentMindChosenName.js';
import { getGoalsTree } from './identity/goals.js';
import { getLatestMetricValues } from './appleHealthQuery.js';


// Brain entity stores that belong in a personal legacy bundle. We deliberately
// skip operational stores (`admin`, `buckets`, `inbox`) — they're workflow
// scaffolding, not identity.
const BRAIN_LEGACY_TYPES = ['people', 'projects', 'ideas', 'journals', 'links'];

// Health metrics surfaced in the summary, with the human label used in Markdown.
// Each value carries its own freshness date (last sync) as the source caveat.
// Keys are the canonical stored metric names — `heart_rate_variability_sdnn`
// (the alias in appleHealthQuery resolves it to `heart_rate_variability` too).
// Only metrics whose points expose a numeric `qty`/`Avg`/`value` are listed:
// `getLatestMetricValues` can't extract sleep (stored as `totalSleep`), so sleep
// is left to the dedicated health follow-up rather than perpetually reported absent.
export const HEALTH_METRICS = [
  ['resting_heart_rate', 'Resting heart rate', 'bpm'],
  ['heart_rate_variability_sdnn', 'Heart rate variability', 'ms'],
  ['body_mass', 'Body mass', ''],
  ['step_count', 'Daily steps', ''],
  ['vo2_max', 'VO₂ max', ''],
];

// Soft size guardrail (issue #901 open Q3). The bundle is intentionally a FULL
// plaintext dump — silently truncating identity data would defeat its purpose —
// so instead of capping, the preview surfaces a warning above this threshold so
// the user knows a large export is coming (and which section drives it). The
// estimate is of the uncompressed content; the delivered zip is deflated and
// smaller. 25 MB is generous for text identity data; a bundle past it is almost
// always a very large brain/memory corpus the user should be aware of.
const SIZE_WARNING_BYTES = 25 * 1024 * 1024;

const HEALTH_CAVEAT =
  '> ⚠️ **Source caveat:** the figures below are device-reported (Apple Health / manual lab entry) ' +
  'and unvalidated. They are a personal-tracking snapshot, **not a verified medical record**, and ' +
  'each line states its own source and freshness.';

/**
 * Mask obvious secrets that may have been pasted into free-text identity
 * content (brain notes, journals, autobiography). Defense-in-depth: the bundle
 * leaves the machine, so a stray API key in a note must not ride along. Pure,
 * conservative — only high-confidence token shapes are touched so prose is never
 * mangled.
 */
export function redactSecrets(text) {
  if (typeof text !== 'string' || !text) return text;
  return text
    // OpenAI / Anthropic style: sk-..., sk-ant-...
    .replace(/\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}\b/g, '[REDACTED]')
    // GitHub tokens: ghp_, gho_, ghu_, ghs_, ghr_, github_pat_
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '[REDACTED]')
    // AWS access key id
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED]')
    // Slack tokens
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED]')
    // Bearer tokens in headers
    .replace(/\bBearer\s+[A-Za-z0-9._-]{20,}\b/g, 'Bearer [REDACTED]')
    // PEM private-key blocks
    .replace(/-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]')
    // Quoted config/JSON secret assignments — `"password": "..."`, `api_key='...'`.
    // Require the value to be QUOTE-DELIMITED so free-text prose like
    // `my secret: I never learned to swim` is not mangled (a real false-positive
    // risk in autobiography/journal content). Token-shaped secrets pasted into
    // prose are already caught by the specific patterns above, quoted or not.
    .replace(/(["']?(?:password|passwd|secret|api[_-]?key|token)["']?\s*[:=]\s*)(["'])[^"'\n]{6,}\2/gi, '$1$2[REDACTED]$2');
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

const listMemories = async () => (await getMemories({ limit: 100000 })).memories.filter((m) => !isMindPrivateMemory(m));

// The memory list carries only short summaries, and the memory of a long imported conversation
// holds a shortened preview. The bundle outlives PortOS, so both get their whole text here.
// `incomplete` marks a conversation whose full text is not on this machine.
async function getWholeMemories() {
  const kept = await listMemories();
  const content = new Map((await peekMemories(kept.map((m) => m.id))).map((m) => [m.id, m.content]));
  const links = await getBrainMemoryLinks({}, { readOnly: true });
  const incomplete = new Set();
  for (const record of await getBrainAll('memories')) {
    const memoryId = links[bridgeKey('memories', record.id)];
    if (record.source !== 'chatgpt-import' || !record.sourceRef || !content.has(memoryId)) continue;
    const { text, cut } = await importedConversationText(record);
    content.set(memoryId, brainRecordToMemory('memories', { ...record, content: text }).content);
    if (cut) incomplete.add(memoryId);
  }
  return kept.map((m) => ({ ...m, content: content.get(m.id) ?? m.summary, ...(incomplete.has(m.id) ? { incomplete: true } : {}) }));
}

/**
 * Gather identity data across every domain. Each source is independently
 * `.catch`-guarded so a single unavailable backend (e.g. Postgres-backed brain
 * when running file-only) degrades to an empty section instead of failing the
 * whole export. `wholeMemories: false` leaves the memories at their list summaries,
 * for a caller that only counts them.
 */
// The resident mind's memories are machine-local, never part of the human's
// portable export (ETHOS; mirrors memorySync's outbound filter).
const MIND_PRIVATE_TAGS = new Set([
  PERSISTENT_MIND_CHOSEN_NAME_TAG,
  ...Object.values(PERSISTENT_MIND_MEMORY_PROTECTION_TAGS),
]);
const isMindPrivateMemory = (mem) => mem?.sourceAgentId === PERSISTENT_MIND_ID
  || (Array.isArray(mem?.tags) && mem.tags.some((t) => MIND_PRIVATE_TAGS.has(t)));

export async function gatherLegacyData({ wholeMemories = true } = {}) {
  // A section whose data could not be read is named in the bundle, not passed off as empty.
  const unread = new Set();
  const read = (section, promise, fallback) => promise.catch((err) => {
    console.error(`❌ Legacy export could not read ${section}: ${err.code || err.name}`);
    unread.add(section);
    return fallback;
  });

  const brainEntries = {};
  await Promise.all(BRAIN_LEGACY_TYPES.map(async (type) => {
    brainEntries[type] = await read('brain', getBrainAll(type), []);
  }));

  const [
    twinPrompt, claudeMd, stories, genome, taste, chronotype, longevity, traits,
    memories, goalsTree, healthValues, personas, accounts,
  ] = await Promise.all([
    read('identity', exportDigitalTwin('system_prompt').then(r => r?.content || ''), ''),
    read('identity', exportDigitalTwin('claude_md').then(r => r?.content || ''), ''),
    read('autobiography', getStories(), []),
    read('identity', getGenomeSummary(), { uploaded: false }),
    read('identity', getTasteProfile(), { sections: [] }),
    read('identity', getChronotype(), null),
    read('identity', getLongevity(), null),
    read('identity', getTraits(), null),
    read('brain', wholeMemories ? getWholeMemories() : listMemories(), []),
    read('goals', getGoalsTree({ strict: true }), { roots: [], flat: [] }),
    read('health', getLatestMetricValues(HEALTH_METRICS.map(m => m[0])), {}),
    read('personas', getPersonas(), []),
    read('accounts', getAllAccounts(), []),
  ]);
  // Decisions are taken from these two.
  if (unread.has('brain') || unread.has('goals')) unread.add('decisions');

  return {
    twinPrompt,
    claudeMd,
    stories: Array.isArray(stories) ? stories : [],
    genome: genome || { uploaded: false },
    taste: taste || { sections: [] },
    chronotype: chronotype || null,
    longevity: longevity || null,
    traits: traits || null,
    brain: brainEntries,
    memories,
    goals: Array.isArray(goalsTree?.flat) ? goalsTree.flat : [],
    health: healthValues || {},
    personas,
    accounts,
    unread: [...unread],
  };
}

// identity.json is a portable archive, so raw SNP data never leaves the machine:
// the genome keeps only aggregate counts (no rsids/genotypes/notes, no upload
// filename that often embeds a legal name), and the marker maps are dropped.
const CHRONOTYPE_MARKER_KEYS = ['geneticMarkers', 'caffeineMarkers'];
const LONGEVITY_MARKER_KEYS = ['longevityMarkers', 'cardiovascularMarkers'];

function omitKeys(obj, keys) {
  if (!obj || typeof obj !== 'object') return obj || null;
  const out = { ...obj };
  for (const k of keys) delete out[k];
  return out;
}

function genomeAggregates(g) {
  if (!g) return null;
  const { uploaded, uploadedAt, snpCount, build, markerCount, statusCounts, lastScanAt } = g;
  return { uploaded, uploadedAt, snpCount, build, markerCount, statusCounts, lastScanAt };
}

// === Section descriptors ===
// Each section is self-describing: how to detect presence, count records, and
// render Markdown + machine-readable JSON. The route's section-filter and the
// manifest both iterate this one list, so adding a domain is a single entry.

const SECTIONS = [
  {
    key: 'identity',
    dir: 'identity',
    label: 'Identity & Values',
    present: (d) => !!(d.twinPrompt || d.claudeMd || d.traits || d.chronotype || d.longevity || d.taste?.sections?.length),
    counts: (d) => ({ hasTwinPrompt: !!d.twinPrompt, traits: traitCount(d.traits) }),
    files: (d) => {
      const out = [];
      if (d.twinPrompt) out.push({ name: 'identity/digital-twin-prompt.md', data: redactSecrets(d.twinPrompt) });
      if (d.claudeMd) out.push({ name: 'identity/claude.md', data: redactSecrets(d.claudeMd) });
      out.push({ name: 'identity/profile.md', data: buildIdentityProfileMd(d) });
      out.push({ name: 'data/identity.json', data: jsonFile({
        traits: d.traits || null,
        chronotype: omitKeys(d.chronotype, CHRONOTYPE_MARKER_KEYS),
        longevity: omitKeys(d.longevity, LONGEVITY_MARKER_KEYS),
        taste: d.taste || null,
        genome: genomeAggregates(d.genome),
      }) });
      return out;
    },
  },
  {
    key: 'personas',
    dir: 'personas',
    label: 'Personas',
    present: (d) => d.personas.length > 0,
    counts: (d) => ({ personas: d.personas.length }),
    files: (d) => [
      { name: 'personas/personas.md', data: buildPersonasMd(d.personas) },
      { name: 'data/personas.json', data: jsonFile(d.personas) },
    ],
  },
  {
    key: 'accounts',
    dir: 'accounts',
    label: 'Social Accounts',
    present: (d) => d.accounts.length > 0,
    counts: (d) => ({ accounts: d.accounts.length }),
    files: (d) => [
      { name: 'accounts/social-accounts.md', data: buildAccountsMd(d.accounts) },
      { name: 'data/accounts.json', data: jsonFile(d.accounts) },
    ],
  },
  {
    key: 'autobiography',
    dir: 'autobiography',
    label: 'Life Stories',
    present: (d) => d.stories.length > 0,
    counts: (d) => ({ stories: d.stories.length }),
    files: (d) => [
      { name: 'autobiography/autobiography.md', data: buildAutobiographyMd(d.stories) },
      { name: 'data/autobiography.json', data: jsonFile(d.stories) },
    ],
  },
  {
    key: 'brain',
    dir: 'brain',
    label: 'Brain & Memories',
    present: (d) => d.memories.length > 0 || BRAIN_LEGACY_TYPES.some(t => (d.brain[t] || []).length > 0),
    counts: (d) => ({
      memories: d.memories.length,
      ...Object.fromEntries(BRAIN_LEGACY_TYPES.map(t => [t, (d.brain[t] || []).length])),
    }),
    files: (d) => {
      const out = [];
      for (const type of BRAIN_LEGACY_TYPES) {
        const records = d.brain[type] || [];
        if (records.length === 0) continue;
        out.push({ name: `brain/${type}.md`, data: buildBrainTypeMd(type, records) });
      }
      if (d.memories.length > 0) {
        out.push({ name: 'brain/memories.md', data: buildMemoriesMd(d.memories) });
      }
      out.push({ name: 'data/brain.json', data: jsonFile({ ...d.brain, memories: d.memories }) });
      return out;
    },
  },
  {
    key: 'goals',
    dir: 'goals',
    label: 'Goals & Milestones',
    present: (d) => d.goals.length > 0,
    counts: (d) => ({ goals: d.goals.length }),
    files: (d) => [
      { name: 'goals/goals.md', data: buildGoalsMd(d.goals) },
      { name: 'data/goals.json', data: jsonFile(d.goals) },
    ],
  },
  {
    key: 'decisions',
    dir: 'decisions',
    label: 'Key Decisions',
    // Derived (never a first-class entity) from three existing signals:
    // completed goals, completed goal milestones, and decision-tagged brain
    // entries. PortOS has no dedicated life-decisions store (decisionLog.js is
    // CoS task scheduling), and an ADR records why we keep deriving rather than
    // add one (docs/decisions/2026-06-19-legacy-export-decisions-source.md).
    present: (d) => collectDecisions(d).length > 0,
    counts: (d) => ({ decisions: collectDecisions(d).length }),
    files: (d) => [
      { name: 'decisions/key-decisions.md', data: buildDecisionsMd(d) },
    ],
    source: 'Derived from completed goals, completed goal milestones, and decision-tagged brain entries (PortOS has no dedicated life-decisions store; see ADR 2026-06-19-legacy-export-decisions-source).',
  },
  {
    key: 'health',
    dir: 'health',
    label: 'Health Summary',
    present: (d) => HEALTH_METRICS.some(([metric]) => d.health[metric]),
    counts: (d) => ({ metrics: HEALTH_METRICS.filter(([m]) => d.health[m]).length }),
    files: (d) => [
      { name: 'health/health-summary.md', data: buildHealthMd(d.health) },
      { name: 'data/health.json', data: jsonFile(d.health) },
    ],
    source: 'Device-reported (Apple Health) and manual lab entry — unvalidated, not a medical record.',
  },
];

export function getSectionKeys() {
  return SECTIONS.map(s => s.key);
}

// === Markdown builders (pure) ===

function mdHeader(title, subtitle) {
  return `# ${title}\n\n*${subtitle}*\n`;
}

function buildIdentityProfileMd(d) {
  const out = [mdHeader('Identity Profile', 'Personality, chronotype, taste, genome, and longevity')];
  const traitBlocks = traitsMd(d.traits, { redact: redactSecrets });
  if (traitBlocks.length) out.push('## Personality Traits\n', ...traitBlocks);
  if (isStatedChronotype(d.chronotype)) {
    out.push('## Chronotype\n');
    out.push(`**Type**: ${d.chronotype.type} (${Math.round(d.chronotype.confidence * 100)}% confidence)`);
  }
  const tasteBlocks = tasteMd(d.taste, { redact: redactSecrets });
  if (tasteBlocks.length) out.push('## Taste Profile\n', ...tasteBlocks);
  if (d.genome?.uploaded) {
    out.push('## Genome\n');
    const g = [`- **SNPs analyzed**: ${num(d.genome.snpCount) != null ? d.genome.snpCount.toLocaleString() : 'unknown'}`];
    const markers = foundMarkerCount(d.genome);
    if (markers > 0) g.push(`- **Markers tracked**: ${markers}`);
    out.push(g.join('\n'));
  }
  const longevityBlocks = isStatedLongevity(d.longevity) ? longevityMd(d.longevity) : [];
  if (longevityBlocks.length) out.push('## Longevity\n', ...longevityBlocks);
  return out.join('\n\n');
}

function buildPersonasMd(personas) {
  const out = [mdHeader('Personas', 'How the twin speaks in different contexts')];
  for (const persona of personas) {
    out.push(`## ${redactSecrets(persona.name)}`);
    if (persona.description) out.push(redactSecrets(persona.description));
    if (persona.instructions) out.push(redactSecrets(persona.instructions));
    const voice = describeTraitAdjustments(persona.traitAdjustments);
    if (voice.length) out.push(`**Voice**: ${redactSecrets(voice.join(', '))}`);
  }
  return out.join('\n\n');
}

function buildAccountsMd(accounts) {
  const out = [mdHeader('Social Accounts', `${accounts.length} ${accounts.length === 1 ? 'account' : 'accounts'}`)];
  for (const account of accounts) {
    out.push(`## ${PLATFORMS[account.platform]?.label ?? titleize(account.platform)}: ${redactSecrets(account.username)}`);
    if (account.displayName && account.displayName !== account.username) out.push(`**Name**: ${redactSecrets(account.displayName)}`);
    if (account.url) out.push(`**Address**: <${redactSecrets(account.url)}>`);
    for (const text of [account.bio, account.notes]) if (text) out.push(redactSecrets(text));
  }
  return out.join('\n\n');
}

function buildAutobiographyMd(stories) {
  const out = [mdHeader('Autobiography', `${stories.length} life ${stories.length === 1 ? 'story' : 'stories'}`)];
  out.push(...autobiographyMd(stories, { level: 2, redact: redactSecrets }));
  return out.join('\n\n');
}

// What each Brain type keeps outside the free-text body.
const BRAIN_TYPE_FIELDS = {
  people: [['context', 'Context'], ['followUps', 'Follow-ups']],
  projects: [['status', 'Status'], ['nextAction', 'Next action']],
  ideas: [['status', 'Status'], ['oneLiner', 'In one line']],
  links: [['url', 'Address'], ['note', 'Note']],
};

function brainFieldsMd(type, record) {
  return (BRAIN_TYPE_FIELDS[type] ?? []).flatMap(([key, label]) => {
    const items = [record[key]].flat().filter(Boolean).map((v) => redactSecrets(String(v)));
    if (!items.length) return [];
    if (key === 'followUps') return [`**${label}**:\n\n${items.map((v) => `- ${v}`).join('\n')}`];
    // Angle brackets keep an address with parentheses a working Markdown link.
    return [`**${label}**: ${key === 'url' ? `<${items[0]}>` : items[0]}`];
  });
}

function buildBrainTypeMd(type, records) {
  const out = [mdHeader(titleize(type), `${records.length} ${records.length === 1 ? 'entry' : 'entries'} from the Brain`)];
  for (const r of records) {
    const title = r.title || r.name || r.label || r.id;
    out.push(`## ${redactSecrets(String(title))}`, ...brainFieldsMd(type, r));
    const body = r.content || r.body || r.text || r.notes || r.description || '';
    if (body) out.push(redactSecrets(String(body)));
    if (Array.isArray(r.tags) && r.tags.length) out.push(`*Tags: ${r.tags.join(', ')}*`);
  }
  return out.join('\n\n');
}

function buildMemoriesMd(memories) {
  const out = [mdHeader('Memories', `${memories.length} ${memories.length === 1 ? 'memory' : 'memories'}`)];
  const byCategory = {};
  for (const m of memories) {
    const cat = m.category || 'uncategorized';
    (byCategory[cat] ||= []).push(m);
  }
  for (const [cat, items] of Object.entries(byCategory)) {
    out.push(`## ${titleize(cat)}\n`);
    for (const m of items) {
      // Indented, the later paragraphs stay part of their list item.
      const text = m.content || m.summary || '';
      if (text) out.push(`- ${redactSecrets(String(text)).replace(/\n(?=[^\n])/g, '\n  ')}`);
    }
  }
  return out.join('\n\n');
}

function buildGoalsMd(goals) {
  const out = [mdHeader('Goals & Milestones', `${goals.length} ${goals.length === 1 ? 'goal' : 'goals'}`)];
  for (const g of goals) {
    const status = ['completed', 'abandoned'].includes(g.status) ? ` [${g.status}]` : num(g.progress) != null ? ` (${g.progress}%)` : '';
    out.push(`## ${redactSecrets(String(g.title || 'Untitled'))}${status}`);
    if (g.description) out.push(redactSecrets(String(g.description)));
    const ms = Array.isArray(g.milestones) ? g.milestones : [];
    if (ms.length) {
      out.push(ms.map(m => `- [${m.completedAt ? 'x' : ' '}] ${redactSecrets(String(m.title || m.description || ''))}`).join('\n'));
    }
  }
  return out.join('\n\n');
}

// Tokens that mark a brain entry (idea / journal / project) as a deliberate
// life decision — matched case-insensitively against tags and the title.
const DECISION_TOKENS = ['decision', 'decided', 'choice', 'chose', 'pivot'];

function isDecisionEntry(record) {
  const tags = Array.isArray(record?.tags) ? record.tags : [];
  if (tags.some(t => DECISION_TOKENS.includes(String(t).toLowerCase()))) return true;
  const title = String(record?.title || record?.name || record?.label || '').toLowerCase();
  return DECISION_TOKENS.some(tok => title.includes(tok));
}

// Gather the decision signals into a single, dated, deduped list. Each item is
// `{ label, detail, date }`. Derivation, not a stored entity — see the ADR.
function collectDecisions(d) {
  const out = [];
  const goals = Array.isArray(d?.goals) ? d.goals : [];
  for (const g of goals) {
    if (g.status === 'completed') {
      out.push({ label: g.title || 'Goal', detail: g.description || '', date: g.completedDate || g.updatedAt || '' });
    }
    for (const m of (Array.isArray(g.milestones) ? g.milestones : [])) {
      if (m.completedAt) {
        out.push({ label: g.title || 'Goal', detail: m.title || m.description || '', date: m.completedAt });
      }
    }
  }
  const brain = d?.brain || {};
  for (const type of ['ideas', 'journals', 'projects']) {
    for (const r of (Array.isArray(brain[type]) ? brain[type] : [])) {
      if (!isDecisionEntry(r)) continue;
      out.push({
        label: r.title || r.name || r.label || 'Note',
        detail: r.content || r.body || r.text || r.notes || r.description || '',
        date: r.updatedAt || r.createdAt || '',
      });
    }
  }
  // Dedup on label+detail (the same milestone could be reachable twice), then
  // sort newest-first with undated items last.
  const seen = new Set();
  const deduped = out.filter(item => {
    const key = `${item.label}\0${item.detail}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  deduped.sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
  return deduped;
}

function buildDecisionsMd(d) {
  const decisions = collectDecisions(d);
  const out = [mdHeader('Key Decisions', 'Derived from completed goals, milestones, and decision-tagged notes')];
  out.push('> *Source note:* PortOS has no dedicated life-decisions store, so this section is **derived** — from goals carried to completion, completed milestones across goals, and Brain entries you tagged or titled as a decision. Tag a note `decision` to surface it here.');
  for (const item of decisions) {
    const when = item.date ? ` _(${String(item.date).slice(0, 10)})_` : '';
    // The decisions section is a digest — truncate a long brain-entry body to a
    // single-line summary (the full text already lives in the Brain section).
    // Redact BEFORE truncating: clipping first could cut a token-shaped secret
    // below redactSecrets' min-length and leak a partial key (e.g. `ghp_0123…`).
    const detail = item.detail ? ` — ${truncateOneLine(redactSecrets(String(item.detail)), 280)}` : '';
    out.push(`- **${redactSecrets(String(item.label || 'Decision'))}**${detail}${when}`);
  }
  return out.join('\n\n');
}

function buildHealthMd(health) {
  const out = [mdHeader('Health Summary', 'Self-tracked vitals'), HEALTH_CAVEAT];
  const lines = [];
  for (const [metric, label, unit] of HEALTH_METRICS) {
    const v = health[metric];
    if (!v) continue;
    const value = v.value != null ? v.value : v;
    const date = v.date ? ` (last sync ${String(v.date).slice(0, 10)})` : '';
    lines.push(`- **${label}**: ${value}${unit ? ` ${unit}` : ''} — Apple Health${date}`);
  }
  out.push(lines.length ? lines.join('\n') : '_No health metrics available._');
  return out.join('\n\n');
}

// Collapse whitespace/newlines and clip to `max` chars with an ellipsis — used
// to keep the derived decisions digest to one line per item. Pure.
function truncateOneLine(text, max) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

function titleize(s) {
  return String(s || '')
    .replace(/([A-Z])/g, ' $1')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^./, c => c.toUpperCase());
}

// Serialize to JSON with the SAME secret redaction the Markdown renderers
// apply — the `data/*.json` mirror is the half of the bundle most likely to be
// machine-scraped, so a token pasted into a note must not ride along in it
// either. The replacer touches every string value.
function jsonFile(obj) {
  return JSON.stringify(obj, (_key, value) => (typeof value === 'string' ? redactSecrets(value) : value), 2);
}

// === Bundle assembly ===

const README_PRIVACY_BANNER =
  '# PortOS Legacy Export\n\n' +
  '> ⚠️ **Privacy notice:** this bundle contains your full plaintext identity — autobiography, ' +
  'personas, social accounts, brain notes, memories, goals, and health/genome summaries. It was generated on your machine, ' +
  'at your request, and is **not** uploaded anywhere by PortOS. Treat the file as sensitive: anyone ' +
  'who opens it can read everything inside.\n\n' +
  'This is a self-contained portrait of your identity, knowledge, and life story — readable with no ' +
  'PortOS running. Open any `.md` file for the human-readable record; the `data/` folder mirrors each ' +
  'section as machine-readable JSON, and `manifest.json` indexes every file with a SHA-256 checksum.\n';

// What the bundle holds and what it leaves out, section by section.
function contentsMd(sections) {
  const all = Object.values(sections);
  const line = ({ label, present, included, unread, source: _source, ...counts }) => {
    if (present && !included) return `- **${label}**: not selected`;
    if (!present) return `- **${label}**: ${unread ? 'could not be read' : 'no data found'}`;
    const parts = Object.entries(counts).filter(([, count]) => count > 0 && typeof count === 'number').map(([name, count]) => `${count} ${name}`);
    return `- **${label}**${parts.length ? `: ${parts.join(', ')}` : ''}${unread ? ' (a part could not be read)' : ''}`;
  };
  const left = all.filter(({ included }) => !included);
  return `\n## What this bundle holds\n\n${all.filter(({ included }) => included).map(line).join('\n')}\n`
    + (left.length ? `\n## Left out\n\n${left.map(line).join('\n')}\n` : '');
}

const incompleteNote = (count) =>
  `\n> ⚠️ **Not complete:** ${count} long imported ${count === 1 ? 'conversation is' : 'conversations are'} missing a part, ` +
  'because the full text was not on this machine. Look for `"incomplete": true` in `data/brain.json`. Make the bundle on the machine that imported them, or import the same ChatGPT export here first.\n';

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function describeSections(data, wanted) {
  return Object.fromEntries(SECTIONS.map((section) => {
    const present = section.present(data);
    return [section.key, {
      label: section.label,
      present,
      included: present && wanted.includes(section),
      ...(present ? section.counts(data) : {}),
      ...(data.unread?.includes(section.key) ? { unread: true } : {}),
      ...(section.source ? { source: section.source } : {}),
    }];
  }));
}

/**
 * Build the list of bundle files for the selected sections. Pure over gathered
 * `data` — no I/O. Returns `{ files, sections }` where `files` is the
 * `{ name, data }` list ready for `createZip` and `sections` is the manifest's
 * per-section presence/counts metadata.
 */
export function buildBundleFiles(data, { sections: selected = null } = {}) {
  const wanted = Array.isArray(selected) && selected.length
    ? SECTIONS.filter(s => selected.includes(s.key))
    : SECTIONS;

  const files = [];
  const sectionMeta = describeSections(data, wanted);

  for (const section of SECTIONS) {
    if (sectionMeta[section.key].included) {
      for (const f of section.files(data)) {
        files.push({ name: f.name, data: Buffer.isBuffer(f.data) ? f.data : Buffer.from(String(f.data), 'utf-8') });
      }
    }
  }

  return { files, sections: sectionMeta };
}

/**
 * Build the manifest object (SHA-256 per file). `kind`/`schemaVersion` let a
 * future reader (or `parseZip` round-trip verifier) validate the bundle.
 */
export function buildManifest(files, { sections, portosVersion, generatedAt, pdfIncluded = false }) {
  const fileHashes = {};
  for (const f of files) fileHashes[f.name] = sha256(f.data);
  return {
    schemaVersion: 1,
    kind: 'portos-legacy-export',
    generatedAt,
    portosVersion,
    sections,
    files: fileHashes,
    fileCount: files.length,
    pdf: { included: !!pdfIncluded, ...(pdfIncluded ? { file: 'legacy-portrait.pdf' } : {}) },
  };
}

// === PDF rendering (Phase 2) ===
// A rendered, human-readable portrait of the same per-section Markdown the
// bundle already produces. Uses the owned PDF writer (`lib/pdfWriter.js`,
// shared with `pipeline/comicPdf.js`) — Helvetica family, basic word-wrap,
// heading sizing. No images, no embedded fonts: the Markdown bundle stays the
// primary artifact; the PDF is a convenience for reading/printing offline.

const PDF_PAGE = { width: 612, height: 792 };       // US Letter, in points
const PDF_MARGIN = 56;                              // ~0.78in
const PDF_LINE_GAP = 4;                             // extra leading between lines
const PDF_TEXT_WIDTH = PDF_PAGE.width - PDF_MARGIN * 2;

// Heading sizes by Markdown level (`#`=1 … `###`=3); anything deeper uses level 3.
const PDF_HEADING_SIZE = { 1: 22, 2: 16, 3: 13 };
const PDF_BODY_SIZE = 11;

// Strip the inline Markdown emphasis/link syntax the PDF can't render so it
// doesn't print literal `**`/`*`/`[text](url)` markers. Pure.
function stripInlineMarkdown(text) {
  return String(text)
    .replace(/!?\[([^\]]*)\]\(([^)]*)\)/g, '$1')  // [label](url) / ![alt](src) → label
    .replace(/\*\*([^*]+)\*\*/g, '$1')            // **bold**
    .replace(/(^|[^*])\*([^*]+)\*/g, '$1$2')      // *italic* (leave bare * alone)
    .replace(/`([^`]+)`/g, '$1');                 // `code`
}

// Markdown lines are already newline-split. Preserve tab spacing and strip
// pasted controls and emoji before preparing the text of the legacy portrait.
const stripLegacyPdfControls = (text) => text
  .replace(/[#*0-9]\uFE0F?\u20E3|\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F|⚠/gu, '')
  .replace(/\t/g, ' ')
  .replace(/[\x00-\x1F\x7F-\x9F]/g, '');

/**
 * Render the per-section Markdown into a single PDF. Pure-ish (async only for
 * the writer's deferred import and save) — takes the same `{ name, data }` content files
 * `buildBundleFiles` produces and walks the `.md` ones in bundle order.
 * Returns the PDF bytes (Uint8Array), page count, and substitution summary.
 */
export async function buildLegacyPdf(contentFiles, { portosVersion = '0.0.0', generatedAt = '' } = {}) {
  // Loaded here, not at module top: only an export pays for the PDF writer (#16558).
  const { createPdf, rgb } = await import('../lib/pdfWriter.js');
  const { createWinAnsiTextPreparation } = await import('../lib/pdfStandardFonts.js');
  const { prepare, summarize } = createWinAnsiTextPreparation();
  const pdf = createPdf();
  pdf.setTitle('PortOS Legacy Export');
  pdf.setProducer('PortOS');
  pdf.setCreator('PortOS legacy export');

  const font = pdf.embedStandardFont('Helvetica');
  const fontBold = pdf.embedStandardFont('Helvetica-Bold');

  let page = pdf.addPage([PDF_PAGE.width, PDF_PAGE.height]);
  let cursor = PDF_PAGE.height - PDF_MARGIN;

  // Draw one wrapped block; paginates when the cursor runs past the bottom margin.
  const draw = (raw, { size = PDF_BODY_SIZE, bold = false, color = rgb(0.12, 0.12, 0.12), gapAfter = PDF_LINE_GAP } = {}) => {
    const f = bold ? fontBold : font;
    const text = prepare(stripLegacyPdfControls(stripInlineMarkdown(raw)));
    for (const line of wrapToWidth(text, f, size, PDF_TEXT_WIDTH)) {
      if (cursor - size < PDF_MARGIN) {
        page = pdf.addPage([PDF_PAGE.width, PDF_PAGE.height]);
        cursor = PDF_PAGE.height - PDF_MARGIN;
      }
      page.drawText(line, { x: PDF_MARGIN, y: cursor - size, size, font: f, color });
      cursor -= size + gapAfter;
    }
  };
  const space = (h = PDF_BODY_SIZE) => { cursor -= h; };

  // Title page.
  draw('PortOS Legacy Export', { size: 28, bold: true, color: rgb(0, 0, 0) });
  space(6);
  draw('A self-contained portrait of identity, knowledge, and life story.', { size: 12, color: rgb(0.35, 0.35, 0.35) });
  if (generatedAt) draw(`Generated: ${generatedAt.slice(0, 19).replace('T', ' ')} UTC`, { size: 10, color: rgb(0.45, 0.45, 0.45) });
  draw(`PortOS ${portosVersion}`, { size: 10, color: rgb(0.45, 0.45, 0.45) });

  // A bundle with years of conversations fills thousands of pages: let other requests run in between.
  let turnStart = performance.now();
  const markdownFiles = contentFiles.filter(f => f.name.endsWith('.md'));
  for (const file of markdownFiles) {
    page = pdf.addPage([PDF_PAGE.width, PDF_PAGE.height]);
    cursor = PDF_PAGE.height - PDF_MARGIN;
    const lines = file.data.toString('utf-8').split('\n');
    for (const rawLine of lines) {
      if (performance.now() - turnStart > 20) {
        await yieldToEventLoop();
        turnStart = performance.now();
      }
      const line = rawLine.replace(/\s+$/, '');
      const heading = line.match(/^(#{1,6})\s+(.*)$/);
      if (heading) {
        const level = Math.min(heading[1].length, 3);
        space(6);
        draw(heading[2], { size: PDF_HEADING_SIZE[level], bold: true, color: rgb(0, 0, 0), gapAfter: 6 });
        continue;
      }
      if (line.trim() === '') { space(6); continue; }
      const quote = line.match(/^>\s?(.*)$/);
      if (quote) {
        draw(quote[1], { color: rgb(0.4, 0.4, 0.4) });
        continue;
      }
      const bullet = line.match(/^[-*]\s+\[[ xX]\]\s+(.*)$/) || line.match(/^[-*]\s+(.*)$/);
      if (bullet) {
        draw(`- ${bullet[1]}`);
        continue;
      }
      draw(line);
    }
  }

  const bytes = await pdf.save();
  return { bytes, pageCount: pdf.getPageCount(), textSubstitutions: summarize() };
}

/**
 * Build the full legacy-export zip. Returns the zip, manifest, and PDF substitution summary.
 * `io` (optional) receives `legacy-export:*` progress events.
 * `includePdf` adds a rendered `legacy-portrait.pdf` (Phase 2); default false —
 * the Markdown bundle is the primary artifact.
 */
export async function buildLegacyZip({ sections = null, io = null, includePdf = false } = {}) {
  emit(io, 'legacy-export:started', { sections });
  const data = await gatherLegacyData();
  emit(io, 'legacy-export:progress', { phase: 'gathered' });

  const { files, sections: sectionMeta } = buildBundleFiles(data, { sections });
  const portosVersion = await getCurrentVersion().catch(() => '0.0.0');
  const generatedAt = new Date().toISOString();

  // README first, then content files. The optional rendered PDF is derived from
  // those same Markdown files (so it carries no data the bundle doesn't already
  // expose) and joins the hashed file set. The manifest hashes every content
  // file — build it before adding manifest.json so it doesn't hash itself.
  const incomplete = sectionMeta.brain.included ? data.memories.filter((m) => m.incomplete).length : 0;
  const readme = { name: 'README.md', data: Buffer.from(README_PRIVACY_BANNER + contentsMd(sectionMeta) + (incomplete ? incompleteNote(incomplete) : ''), 'utf-8') };
  const contentFiles = [readme, ...files];

  let textSubstitutions = { total: 0, characters: [] };
  if (includePdf) {
    const { bytes, pageCount, textSubstitutions: substitutions } = await buildLegacyPdf(contentFiles, { portosVersion, generatedAt });
    textSubstitutions = substitutions;
    contentFiles.push({ name: 'legacy-portrait.pdf', data: Buffer.from(bytes) });
    emit(io, 'legacy-export:progress', { phase: 'pdf', pageCount });
  }

  const manifest = buildManifest(contentFiles, { sections: sectionMeta, portosVersion, generatedAt, pdfIncluded: includePdf });
  const manifestFile = { name: 'manifest.json', data: Buffer.from(jsonFile(manifest), 'utf-8') };

  // Deflate the bundle (per-entry, kept only where it shrinks the file) — the
  // identity bundle is overwhelmingly text, so this is a large win for free and
  // directly answers issue #901 open Q5. Manifest hashes are of the original
  // (uncompressed) bytes, so they're unchanged by compression.
  const buffer = await createZipAsync([...contentFiles, manifestFile], { compress: true });
  console.log(`📦 Legacy export: ${manifest.fileCount} files${includePdf ? ' (+PDF)' : ''}, ${(buffer.length / 1024).toFixed(1)} KB`);
  emit(io, 'legacy-export:completed', { fileCount: manifest.fileCount, bytes: buffer.length });
  return { buffer, manifest, textSubstitutions };
}

/** Which sections hold data, with their counts. Reads no conversation archive and builds no file. */
export async function legacyExportSections() {
  return describeSections(await gatherLegacyData({ wholeMemories: false }), SECTIONS);
}

/**
 * Preview — section presence + counts + an estimated byte size,
 * WITHOUT building the zip. Used by `GET /api/legacy-export/preview`.
 */
export async function previewLegacyExport() {
  const data = await gatherLegacyData();
  const { files, sections } = buildBundleFiles(data, { sections: null });
  const estimatedBytes = files.reduce((sum, f) => sum + f.data.length, 0);

  // Soft size guardrail: warn (don't truncate) when the uncompressed estimate is
  // large, and point at the biggest section so the user knows what's driving it.
  let sizeWarning = null;
  if (estimatedBytes > SIZE_WARNING_BYTES) {
    const bySection = sectionByteEstimates(files);
    const largest = Object.entries(bySection).sort((a, b) => b[1] - a[1])[0];
    sizeWarning = {
      thresholdBytes: SIZE_WARNING_BYTES,
      estimatedBytes,
      largestSection: largest ? largest[0] : null,
    };
  }

  return {
    sections,
    fileCount: files.length + 2 /* README + manifest */,
    estimatedBytes,
    sizeWarning,
  };
}

// Sum content bytes per section so the preview can name what's driving a large
// bundle. A `data/<section>.json` mirror is attributed to its section (not a
// generic "data" bucket); everything else uses its first path segment. Pure.
function sectionByteEstimates(files) {
  const out = {};
  for (const f of files) {
    let section;
    const dataMirror = f.name.match(/^data\/([^/]+)\.json$/);
    if (dataMirror) section = dataMirror[1];
    else section = f.name.includes('/') ? f.name.slice(0, f.name.indexOf('/')) : f.name;
    out[section] = (out[section] || 0) + f.data.length;
  }
  return out;
}

function emit(io, event, payload) {
  emitToOperatorsOn(io, event, payload);
}
