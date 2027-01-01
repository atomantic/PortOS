/**
 * Ask Service
 *
 * Powers the "Ask Yourself" page — a retrieval-augmented chat with the user's
 * own digital twin. For each question:
 *
 *   1. Fan-out retrieval in parallel across memory (hybrid BM25 + vector),
 *      brain notes, autobiography stories, goals, and calendar events.
 *   2. Rerank + cap each source, then dedupe across sources.
 *   3. Assemble a persona-flavored prompt (twin tone + life context).
 *   4. Stream the completion through the selected AI provider.
 *
 * The function exported here returns an async iterable of stream events:
 *   { type: 'sources', sources: Source[] }
 *   { type: 'context', turnsSent: number, turnsOmitted: number, googleCalendarExcluded?: true, externalSourcesExcludedForTools?: true, reportExcludedForTools?: true }
 *   { type: 'delta', text: string }
 *   { type: 'done', answer: string, sources: Source[], providerId: string, model: string }
 *   { type: 'error', error: string }
 *
 * Routes consume this and forward as Server-Sent Events.
 */

import { voiceCatalogHref, voiceGoalHref, voiceInboxHref } from '../lib/voice/voiceSourceRoutes.js';
import { resolveSplashHarnessContext } from '../lib/splashHarnessLaunch.js';
import { getActiveProvider, getProviderById } from './provider/providers.js';
import { hybridSearchMemories, peekMemories, recordMemoryAccess } from './memory/memoryBackend.js';
import { generateQueryEmbedding } from './memory/memoryEmbeddings.js';
import { isPersistentMindPrivateMemory } from '../lib/memoryQuery.js';
import { embedSearchQuery } from './embeddings.js';
import { hybridSearchIngredients } from './catalog/catalogDB.js';
import { getCatalogType } from '../lib/catalog/catalogTypes.js';
import { listInboxEntries, getProjects, getIdeas } from './brain/brainStorage.js';
import { BRAIN_ASK_SUBKINDS, brainAskSourceId } from './brain/brainAskSources.js';
import { getStories } from './autobiography.js';
import { getGoals } from './identity.js';
import { getCharacter } from './character.js';
import { getActiveTwinBriefing } from './digitalTwin/digital-twin-context.js';
import { getEvents as getCalendarEvents } from './calendarSync.js';
import { tokenize as bm25Tokenize, STOP_WORDS } from '../lib/bm25.js';
import { VALID_MODES as STORAGE_VALID_MODES } from './askConversations.js';
import { askSourceId } from '../lib/askConversationIds.js';
import { argvHasFlag, resolveCliModel, stripBrokenModelFlags } from '../lib/provider/providerModels.js';
import {
  buildVendorCliArgs,
  isToolFreeOneShotProvider,
  prepareCliPrompt,
  toolFreeOneShotArgs,
  toolFreeOneShotRefusal,
} from '../lib/provider/providerVendors.js';
import { CONTENT_OVER_WINDOW_CODE } from '../lib/contextBudget.js';
import { ServerError } from '../lib/errorHandler.js';
import { HOST_CONTROL_FORBIDDEN_MESSAGE } from '../../lib/portosAuthCore.js';
import { isMoaProvider, isMoaProviderId } from '../lib/provider/providerTypes.js';
import { prepareCliSpawn, killProcessTree } from '../lib/bufferedSpawn.js';
import { applyCredentialBootstrap, needsProcessGroup, trackDetachedGroup } from '../lib/credentialBootstrap.js';
import { buildCliChildEnv } from '../lib/cliChildEnv.js';
import { ensureManagedRuntimeReady } from './provider/providerExecutionReadiness.js';
import { evaluateSecretEndpoint, providerAllowsCustomEndpoint } from '../lib/aiToolkit/endpointGuard.js';
import { openRouterBodyFragment, thinkLevelBodyFragment } from '../lib/aiToolkit/internal/generationOptions.js';
import { requestThinkLevel } from '../lib/aiToolkit/internal/ollamaBacked.js';
import { iterateOpenAiChat } from '../lib/openAiChatStream.js';
import { estimateTokens } from '../lib/contextBudget.js';
import { fenceBlock, UNTRUSTED_REFERENCE_NOTICE } from '../lib/promptFencing.js';
import { DIGEST_MARKERS, dailyLogTextWithoutDigest } from '../lib/brain/activityDigestSection.js';
import { OUTSIDE_TEXT_NOTICE } from './voice/outsideTextNotice.js';
import { recordSession, recordRunUsage } from './usage/usage.js';

import { spawn } from '../lib/childProcess.js';
// Re-export so the route can keep importing modes via askService — but
// askConversations is the source of truth (it owns the persistence schema).
export const VALID_MODES = STORAGE_VALID_MODES;

const CLI_STDOUT_MAX_BYTES = 1024 * 1024;
const CLI_STDERR_MAX_CHARS = 8 * 1024;

const PER_SOURCE_LIMIT = {
  memory: 6,
  'brain-note': 5,
  autobiography: 3,
  goal: 5,
  calendar: 6,
  catalog: 4,
};

// Source snippets are short summaries, normalized at
// retrieval time (not just at prompt assembly) because they're streamed to
// the client in the `sources` SSE event and persisted into the
// conversation JSON on every assistant turn — letting full bodies through
// would bloat both wire and disk.
const SNIPPET_MAX_CHARS = 600;
// How many prior turns a prompt carries. Each is sent whole; the count of turns
// left out is reported to the client, and an over-window prompt is refused.
const PROMPT_HISTORY_TURNS = 12;

// Cap snippet at retrieval time to bound what gets persisted + sent to
// the client. Collapse whitespace and trim before slicing.
function normalizeSnippet(text) {
  if (!text) return '';
  const collapsed = String(text).replace(/\s+/g, ' ').trim();
  if (collapsed.length <= SNIPPET_MAX_CHARS) return collapsed;
  return `${collapsed.slice(0, SNIPPET_MAX_CHARS - 1)}…`;
}
// Autobiography stories grow over time — cap how many we score per question
// so a user with hundreds of stories doesn't make every Ask quadratic.
const AUTOBIO_SCAN_LIMIT = 50;
// Calendar window default + cap. ±7 days covers the ambient "what do I have
// going on" case; the per-source cap on the result list does the rest.
const CALENDAR_DEFAULT_DAYS = 7;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

const PERSONA_FALLBACK = `You are the user's digital twin — speak in the first person, in their voice and with their values. Be direct, specific, and practical.`;

// =============================================================================
// PARALLEL RETRIEVAL
// =============================================================================

// `gatherSources` wraps every retriever in `Promise.allSettled`, so a thrown
// error here surfaces as `status: 'rejected'` rather than killing the answer
// — that's why these functions don't carry their own try/catch.

function stripDigestFromSummary(summary) {
  if (typeof summary !== 'string') return '';
  const withoutComplete = dailyLogTextWithoutDigest(summary);
  const startIdx = withoutComplete.indexOf(DIGEST_MARKERS.start);
  return (startIdx === -1 ? withoutComplete : withoutComplete.slice(0, startIdx)).trim();
}

async function retrieveMemories(
  question,
  queryEmbeddingPromise = generateQueryEmbedding(question),
  { stripActivityDigest = false } = {},
) {
  const queryEmbedding = await queryEmbeddingPromise;
  if (!queryEmbedding) return [];
  const result = await hybridSearchMemories(question, queryEmbedding, {
    limit: PER_SOURCE_LIMIT.memory,
    ftsWeight: 0.4,
    vectorWeight: 0.6,
    excludePersistentMind: true,
  });
  const hits = result?.memories || [];
  const hitIds = [];
  const seen = new Set();
  for (const hit of hits) {
    if (!hit?.id || seen.has(hit.id)) continue;
    seen.add(hit.id);
    hitIds.push(hit.id);
  }
  // One peek for the whole hit list. A missing id is skipped; the rest stay.
  const fetched = hitIds.length > 0 ? await peekMemories(hitIds) : [];
  const byId = new Map(fetched
    .filter(memory => memory && memory.status !== 'archived' && !isPersistentMindPrivateMemory(memory))
    .map(memory => [memory.id, memory]));
  const sources = [];
  const foundIds = [];
  for (const hit of hits) {
    const mem = byId.get(hit.id);
    if (!mem) continue;
    const rawContent = typeof mem.content === 'string' ? mem.content : '';
    const cleanedContent = stripActivityDigest ? dailyLogTextWithoutDigest(rawContent) : rawContent;
    const digestStripped = stripActivityDigest && cleanedContent !== rawContent;
    const snippet = normalizeSnippet(cleanedContent);
    // Drop a digest-only memory whose content disappears once the Activity Digest is stripped.
    if (digestStripped && !snippet) continue;
    const summary = stripActivityDigest ? stripDigestFromSummary(mem.summary) : mem.summary;
    if (!foundIds.includes(mem.id)) foundIds.push(mem.id);
    sources.push({
      kind: 'memory',
      id: askSourceId('memory', mem.id),
      title: summary || mem.type || 'Memory',
      snippet,
      relevance: hit.rrfScore ?? hit.similarity ?? 0.5,
      href: `/cos/memory/${encodeURIComponent(mem.id)}`,
      meta: { id: mem.id, type: mem.type, importance: mem.importance, updatedAt: mem.updatedAt },
    });
  }
  if (foundIds.length > 0) await recordMemoryAccess(foundIds);
  return sources;
}

// Creative Catalog ingredients (characters / places / objects / ideas / scenes
// / concepts) via the same RRF hybrid search the memory retriever uses, so the
// catalog slice shares Ask's scoring/budget model. Snippet is the type's
// primary-content payload field (falling back to summary/description/name).
// Vector matches only appear once embeddings are backfilled; FTS works
// immediately. The query vector comes from the catalog's own embedder
// (embeddings.js) — the backend that wrote the rows — never the memory one.
// No try/catch — gatherSources' allSettled isolates failures.
async function retrieveCatalog(question, queryEmbeddingPromise = embedSearchQuery(question)) {
  const queryEmbedding = await queryEmbeddingPromise;
  const hits = await hybridSearchIngredients(question, queryEmbedding, {
    limit: PER_SOURCE_LIMIT.catalog,
    ftsWeight: 0.4,
    vectorWeight: 0.6,
  });
  return hits.map(({ ingredient: ing, rrfScore }) => {
    const t = getCatalogType(ing.type);
    // Walk the type's registry snippet keys (primaryContentKey first, then its
    // snippetFallbackKeys in order) so a match whose useful text lives in a
    // secondary field (personality / role / significance / notes) still gets a
    // meaningful snippet instead of falling through to name-only.
    const payload = ing.payload || {};
    const snippetKeys = [t?.primaryContentKey, ...(t?.snippetFallbackKeys || [])].filter(Boolean);
    const firstNonEmpty = snippetKeys.map((k) => payload[k]).find((v) => typeof v === 'string' && v.trim());
    const snippetText = firstNonEmpty || ing.name;
    return {
      kind: 'catalog',
      id: askSourceId('catalog', `${ing.type}:${ing.id}`),
      title: ing.name || t?.label || 'Ingredient',
      snippet: normalizeSnippet(String(snippetText || '')),
      relevance: rrfScore ?? 0.5,
      href: voiceCatalogHref(ing.type, ing.id),
      meta: { id: ing.id, type: ing.type, tags: ing.tags },
    };
  });
}

// askService scores by query-term overlap, not BM25. We reuse the BM25
// module's lowercase / punctuation / stopword tokenizer so the stopword
// list stays in lockstep, then tighten the result for lexical-overlap
// scoring — drop tokens shorter than 3 chars (single-letter / two-letter
// query tokens are too noisy for our overlap ratio) and re-check stopwords
// in case the upstream list was extended after tokenization.
function tokenize(text) {
  return bm25Tokenize(text).filter((t) => t.length >= 3 && !STOP_WORDS.has(t));
}

function lexicalScore(text, queryTokens) {
  if (!queryTokens.length) return 0;
  const docTokens = tokenize(text);
  if (!docTokens.length) return 0;
  const docSet = new Set(docTokens);
  let hits = 0;
  for (const q of queryTokens) {
    if (docSet.has(q)) hits++;
  }
  return hits / queryTokens.length;
}

function rankAndCap(candidates, kind) {
  return candidates
    .filter((c) => c.relevance > 0)
    .sort((a, b) => b.relevance - a.relevance)
    .slice(0, PER_SOURCE_LIMIT[kind]);
}

async function retrieveBrainNotes(question, queryTokens) {
  if (!queryTokens.length) return [];
  // Memory already covers free-form thoughts via the brain→memory bridge;
  // this layer catches the structured records (ideas/projects/inbox) the
  // user is more likely to call by name.
  const [ideasArr, projectsArr, inbox] = await Promise.all([
    getIdeas(),
    getProjects(),
    listInboxEntries({ limit: 200, includeArchived: false }),
  ]);

  const candidates = [];
  // The title is already shown on the chip and prompt source line, so the
  // snippet should carry the body (description) rather than restate the
  // title. Fall back to the title only when the description is missing
  // entirely. Lexical scoring downstream still includes the title via the
  // `${c.title} ${c.snippet}` join, so ranking quality is unchanged.
  for (const idea of ideasArr || []) {
    if (idea.archived) continue;
    const body = (idea.description || '').trim();
    candidates.push({ kind: 'brain-note', subkind: BRAIN_ASK_SUBKINDS.ideas, recordId: idea.id, title: idea.title || '(idea)', snippet: normalizeSnippet(body || idea.title || ''), href: `/brain/memory/ideas/${encodeURIComponent(idea.id)}`, updatedAt: idea.updatedAt || idea.createdAt });
  }
  for (const proj of projectsArr || []) {
    if (proj.archived) continue;
    const body = (proj.description || '').trim();
    candidates.push({ kind: 'brain-note', subkind: BRAIN_ASK_SUBKINDS.projects, recordId: proj.id, title: proj.title || '(project)', snippet: normalizeSnippet(body || proj.title || ''), href: `/brain/memory/projects/${encodeURIComponent(proj.id)}`, updatedAt: proj.updatedAt || proj.createdAt });
  }
  for (const entry of inbox || []) {
    // Brain inbox records use `capturedText` / `capturedAt` (see
    // brainStorage.getInboxLog). Fall back to legacy field names for
    // forward-compat with any older entries that may exist on disk.
    const text = entry.capturedText || entry.text || entry.summary || '';
    if (!text || entry.archived) continue;
    candidates.push({ kind: 'brain-note', subkind: BRAIN_ASK_SUBKINDS.inbox, recordId: entry.id, title: text.slice(0, 80), snippet: normalizeSnippet(text), href: voiceInboxHref(entry.id) || '/brain/inbox', updatedAt: entry.capturedAt || entry.timestamp || entry.createdAt });
  }

  for (const c of candidates) {
    c.relevance = lexicalScore(`${c.title} ${c.snippet}`, queryTokens);
    c.id = brainAskSourceId(c.subkind, c.recordId);
    c.meta = { subkind: c.subkind, recordId: c.recordId, updatedAt: c.updatedAt };
  }
  return rankAndCap(candidates, 'brain-note');
}

async function retrieveAutobiography(queryTokens) {
  if (!queryTokens.length) return [];
  const stories = await getStories();
  // Stories accumulate over time; scoring everything is wasteful when only
  // the per-source cap survives. Trim to the most recent slice first —
  // getStories already sorts newest-first.
  const recent = (stories || []).slice(0, AUTOBIO_SCAN_LIMIT);
  const ranked = recent.map((s) => ({
    kind: 'autobiography',
    id: askSourceId('autobiography', s.id),
    title: s.themeId ? `${s.themeId} — ${(s.promptText || '').slice(0, 60)}` : (s.promptText || 'Autobiography'),
    snippet: normalizeSnippet(s.content),
    href: '/digital-twin/autobiography',
    relevance: lexicalScore(`${s.promptText || ''} ${s.content || ''}`, queryTokens),
    meta: { themeId: s.themeId, createdAt: s.createdAt },
  }));
  return rankAndCap(ranked, 'autobiography');
}

async function retrieveGoals(queryTokens) {
  // Skip the full goals load on tokenless / noise-only questions ("hi",
  // "ok") — without lexical signal the active-goal floor would otherwise
  // surface unrelated goals on every empty-ish query.
  if (!queryTokens.length) return [];
  const goalsData = await getGoals();
  const goals = goalsData?.goals || [];
  // Active goals get a small floor so they surface even on weak lexical
  // matches — your in-flight goals are nearly always relevant context.
  const ranked = goals.filter((g) => !g.archived).map((g) => ({
    kind: 'goal',
    id: askSourceId('goal', g.id),
    title: g.title || '(goal)',
    snippet: normalizeSnippet([g.description, g.horizon ? `horizon: ${g.horizon}` : '', g.status ? `status: ${g.status}` : ''].filter(Boolean).join(' · ')),
    href: voiceGoalHref(g.id) || '/goals/list',
    relevance: lexicalScore(`${g.title || ''} ${g.description || ''} ${(g.tags || []).join(' ')}`, queryTokens) + (g.status === 'active' ? 0.05 : 0),
    meta: { status: g.status, horizon: g.horizon, category: g.category },
  }));
  return rankAndCap(ranked, 'goal');
}

async function retrieveCalendar(queryTokens, timeWindow, onGoogleExcluded) {
  if (!queryTokens.length) return [];
  const now = Date.now();
  const days = Number(timeWindow?.days) || CALENDAR_DEFAULT_DAYS;
  const startDate = timeWindow?.startDate || new Date(now - days * MS_PER_DAY).toISOString();
  const endDate = timeWindow?.endDate || new Date(now + days * MS_PER_DAY).toISOString();
  const result = await getCalendarEvents({ ...(timeWindow?.allTime ? {} : { startDate, endDate }), forModel: true, limit: Number.POSITIVE_INFINITY });
  // The window is scored whole (the list is oldest-first); rankAndCap bounds what is sent.
  if (result?.googleAccountsExcluded) onGoogleExcluded?.();
  const events = result?.events || [];
  const ranked = events.map((e) => {
    const text = `${e.title || ''} ${e.description || ''} ${e.location || ''}`.trim();
    // Emit raw ISO startTime (or whatever the calendar gave us) — formatting
    // via toLocaleString() would silently apply the *server* TZ/locale,
    // baking inconsistent timestamps into prompts when the server and user
    // disagree on timezone.
    return {
      kind: 'calendar',
      id: askSourceId('calendar', e.id || `${e.startTime}-${e.title}`),
      title: e.title || '(event)',
      snippet: normalizeSnippet([e.startTime || '', e.location || '', (e.description || '').slice(0, 200)].filter(Boolean).join(' · ')),
      // AgendaTab doesn't currently honour a `date` query param. Land the
      // chip on the agenda and stash the timestamp + accountId in meta so
      // a future deep-link wiring can pick them up without touching the
      // source contract.
      href: '/calendar/agenda',
      relevance: lexicalScore(text, queryTokens),
      meta: { startTime: e.startTime, endTime: e.endTime, accountId: e.accountId },
    };
  });
  return rankAndCap(ranked, 'calendar');
}

// =============================================================================
// AGGREGATION
// =============================================================================

export async function gatherSources(
  question,
  { timeWindow, maxSources = 12, onGoogleCalendarExcluded, excludeExternalSources = false } = {},
) {
  const queryTokens = tokenize(question);

  // Memory and catalog rows are each queried with the embedder that wrote them
  // (#18296), so a vector is never compared against another model's space. A
  // failure resolves null so catalog falls back to FTS-only and memory to [].
  const memoryEmbeddingPromise = generateQueryEmbedding(question).catch(() => null);
  const catalogEmbeddingPromise = embedSearchQuery(question);

  // Fan out — each retriever is independently failable, so allSettled keeps
  // a single-source outage from killing the answer.
  const [memSettled, brainSettled, autoSettled, goalSettled, calSettled, catSettled] = await Promise.allSettled([
    retrieveMemories(question, memoryEmbeddingPromise, { stripActivityDigest: excludeExternalSources }),
    retrieveBrainNotes(question, queryTokens),
    retrieveAutobiography(queryTokens),
    retrieveGoals(queryTokens),
    excludeExternalSources ? Promise.resolve([]) : retrieveCalendar(queryTokens, timeWindow, onGoogleCalendarExcluded),
    retrieveCatalog(question, catalogEmbeddingPromise),
  ]);

  const all = [
    ...(memSettled.status === 'fulfilled' ? memSettled.value : []),
    ...(brainSettled.status === 'fulfilled' ? brainSettled.value : []),
    ...(autoSettled.status === 'fulfilled' ? autoSettled.value : []),
    ...(goalSettled.status === 'fulfilled' ? goalSettled.value : []),
    ...(calSettled.status === 'fulfilled' ? calSettled.value : []),
    ...(catSettled.status === 'fulfilled' ? catSettled.value : []),
  ];

  // Dedupe by id (parallel retrievers can occasionally surface the same
  // record via the brain→memory bridge).
  const seen = new Set();
  const deduped = [];
  for (const s of all) {
    if (seen.has(s.id)) continue;
    seen.add(s.id);
    deduped.push(s);
  }

  // Source-weighted final ranking — memory and goals are the highest-signal
  // PortOS surfaces; calendar wins time-bounded questions; autobiography is
  // long-form so it ranks last unless lexical match is very strong.
  const KIND_WEIGHT = { memory: 1.0, goal: 0.95, 'brain-note': 0.85, calendar: 0.85, catalog: 0.8, autobiography: 0.7 };
  deduped.sort((a, b) => (b.relevance * (KIND_WEIGHT[b.kind] || 0.5)) - (a.relevance * (KIND_WEIGHT[a.kind] || 0.5)));

  return deduped.slice(0, Math.max(1, Math.min(50, maxSources)));
}

// =============================================================================
// PROMPT ASSEMBLY
// =============================================================================

const MODE_DIRECTIVES = {
  ask: `Answer the question as the user would answer it themselves, drawing on their notes, memories, and goals below. If the sources don't contain the answer, say so plainly — don't fabricate.`,
  advise: `You are advising the user. Use the sources to ground the advice in their own life: their goals, their constraints, what they've already decided. Push back where their stated goals contradict the question.`,
  draft: `Draft text in the user's voice for the recipient/platform they specified. Keep it tight and authentic to the tone in the sources. Return only the drafted text — no preamble, no commentary.`,
};

export async function buildPersonaPreamble() {
  // Only name/class are read below, so skip both derived fan-outs — this runs per /ask
  // question.
  const [character, briefing] = await Promise.all([
    getCharacter({ withSkills: false, withMetrics: false }).catch(() => null),
    getActiveTwinBriefing(),
  ]);
  const name = character?.name || 'the user';
  const introduction = character?.name || character?.class
    ? `You are ${name}'s digital twin. Speak in the first person, in their voice. Be direct, specific, and grounded in the sources below. Where the user's perspective is unclear, say so explicitly rather than guessing.`
    : PERSONA_FALLBACK;
  return briefing ? `${introduction}\n\n## Digital Twin briefing\n\n${briefing}` : introduction;
}

// The saved citation of an attached research report. Its whole text goes only to the prompt.
const reportSource = ({ id, title, text }) => ({
  kind: 'research',
  id: askSourceId('research', id),
  title,
  snippet: normalizeSnippet(text),
  relevance: 1,
  href: `/brain/research/${encodeURIComponent(id)}`,
  meta: { reportId: id },
});

// The report is always source [1]. It is web text, and it has bracket numbers of its own.
const formatReportForPrompt = ({ text }) => [
  '## Attached research report',
  '',
  'The user attached this report to the question. It is source [1]. The bracket numbers inside it belong to its own source list, not to the sources of this prompt.',
  OUTSIDE_TEXT_NOTICE,
  UNTRUSTED_REFERENCE_NOTICE,
  fenceBlock('Attached research report', text, Number.MAX_SAFE_INTEGER),
  '',
];

function formatSourcesForPrompt(sources) {
  if (!sources?.length) return 'No retrieved sources for this question.';
  const entries = [];
  sources.forEach((s, i) => {
    const tag = `[${i + 1}]`;
    // Snippets are already normalized + capped at retrieval time, so we
    // don't repeat the trimming here.
    entries.push(`${tag} ${s.kind} — ${s.title}`);
    if (s.kind === 'research') entries.push('    The attached research report above.');
    else if (s.snippet) entries.push(`    ${s.snippet}`);
  });
  const fenced = fenceBlock('Retrieved sources', entries.join('\n'), Number.MAX_SAFE_INTEGER);
  return [
    '## Retrieved Sources',
    '',
    OUTSIDE_TEXT_NOTICE,
    UNTRUSTED_REFERENCE_NOTICE,
    fenced,
  ].join('\n');
}

function formatTranscriptForPrompt(history = []) {
  if (!history.length) return '';
  const lines = ['## Conversation so far'];
  for (const turn of history) {
    const who = turn.role === 'assistant' ? 'You (twin)' : 'User';
    lines.push(`${who}: ${turn.content || ''}`);
  }
  return lines.join('\n');
}

async function buildPromptParts({ question, mode = 'ask', sources = [], history = [], report = null }) {
  const persona = await buildPersonaPreamble();
  const directive = MODE_DIRECTIVES[mode] || MODE_DIRECTIVES.ask;
  const transcript = formatTranscriptForPrompt(history);
  // Citation instruction is only useful for `ask`/`advise` answers — `draft`
  // mode produces text in the user's voice for an external recipient who
  // would never want raw `[1]`-style markers leaking into the output.
  const citeInstruction = mode === 'draft'
    ? 'Use the sources below to inform tone and content, but do NOT include any citation markers, bracket numbers, or source references in the drafted text.'
    : 'Cite sources inline using their bracket numbers, e.g. [1] [3]. Only cite sources you actually relied on.';
  const request = [
    directive,
    '',
    citeInstruction,
    '',
    ...(report ? formatReportForPrompt(report) : []),
    formatSourcesForPrompt(sources),
    '',
    transcript,
    '',
    `## Question`,
    question,
  ].join('\n');
  return { persona, request };
}

export async function buildPrompt(options) {
  const { persona, request } = await buildPromptParts(options);
  return `${persona}\n\n${request}`;
}

// =============================================================================
// PROVIDER STREAMING
// =============================================================================

async function pickProvider(providerId) {
  if (!providerId) {
    const active = await getActiveProvider();
    return active?.enabled ? active : null;
  }

  let provider;
  if (isMoaProviderId(providerId)) {
    const { resolveMoaProvider } = await import('./moaPresets.js');
    provider = await resolveMoaProvider(providerId);
  } else {
    provider = await getProviderById(providerId);
  }
  if (provider?.enabled) return provider;
  throw new ServerError('The selected Ask provider is unavailable.', { status: 409, code: 'ASK_PROVIDER_UNAVAILABLE' });
}

// Every MoA member must be an API provider (lib/moaConfig.js#moaMemberRefusal,
// checked again at run time), so a preset is tool-free by construction.
const runsToolFree = (provider) => isMoaProvider(provider) || isToolFreeOneShotProvider(provider);

/**
 * The provider an Ask turn will run on, resolved up front so an HTTP caller can
 * be refused before any conversation write or SSE handshake.
 *
 * Ask hands the model the caller's own question, so a provider that cannot run
 * tool-free (#9008) — an agent CLI such as agy — needs host control. Returns
 * null when no provider was selected and no active provider is available.
 *
 * @param {string} [providerId]
 * @param {{ hasHostControl?: boolean }} [options] - server-derived authority
 * @returns {Promise<object|null>}
 * @throws {ServerError} 403 HOST_CONTROL_FORBIDDEN
 * @throws {ServerError} 409 ASK_PROVIDER_UNAVAILABLE
 */
export async function resolveAskProvider(providerId, { hasHostControl = false } = {}) {
  const provider = await pickProvider(providerId);
  if (!provider) return null;
  const refusal = isMoaProvider(provider) ? null : toolFreeOneShotRefusal(provider, hasHostControl);
  if (refusal) throw new ServerError(refusal.message, { status: refusal.status, code: refusal.code });
  return provider;
}

/**
 * Usage accounting runs outside the request lifecycle: a failed write is
 * logged and never fails the answer.
 */
function recordAskUsage(provider, model, { prompt, output, reported = null }) {
  const native = reported && reported.estimated === false
    && Number.isFinite(reported.completionTokens) && Number.isFinite(reported.promptTokens);
  return recordRunUsage({
    providerId: provider.id,
    model,
    tokensIn: native ? reported.promptTokens : estimateTokens(prompt),
    tokensOut: native ? reported.completionTokens : estimateTokens(output),
    source: native ? 'native' : 'estimate',
  }).catch(err => console.error(`❌ Ask usage record failed: ${err.message}`));
}

/**
 * Stream a completion from an API-style provider. Yields text chunks.
 * Falls back to a single-shot call for non-streaming providers (CLI).
 *
 * `signal` (optional) is an external AbortSignal — when the caller aborts
 * (e.g. SSE client disconnects), the provider fetch / child process is
 * cancelled so we stop wasting tokens/CPU on a stream nobody's reading.
 */
async function* streamCompletion(provider, model, effort, { persona, request }, signal) {
  const prompt = `${persona}\n\n${request}`;
  if (isMoaProvider(provider)) {
    // Advisors then aggregator, each a tracked bounded completion sharing
    // `signal`, so a client disconnect cancels every member. The answer
    // arrives whole: MoA has nothing to stream until the aggregator replies.
    // The conversation keeps the question, its sources and the answer, and an
    // erase blanks them there, so the runs keep no copy of the text (#26120).
    const { runPromptThroughProvider } = await import('./promptRunner.js');
    const result = await runPromptThroughProvider({ provider, prompt, source: 'ask', signal, persistContent: false, completion: { temperature: 0.4 } });
    yield result.text;
    return;
  }
  recordSession(provider.id, provider.name, model)
    .catch(err => console.error(`❌ Ask usage record failed: ${err.message}`));
  if (provider.type === 'api') {
    // Always enforce URL protocol and cloud-metadata SSRF blocking; also
    // enforce the secret-host allowlist whenever an API key is attached.
    const guard = evaluateSecretEndpoint(provider.endpoint, {
      hasSecret: Boolean(provider.apiKey),
      allowCustomEndpoint: providerAllowsCustomEndpoint(provider),
    });
    if (!guard.allowed) {
      throw new Error(`Provider endpoint blocked: ${guard.reason}`);
    }
    const ready = await ensureManagedRuntimeReady(provider);
    if (!ready.success) {
      throw new Error(ready.error);
    }
    // A pooled service may rotate this request onto another of its keys
    // (#17384). Deferred: only a record naming a service instance can have one.
    const credentialSession = typeof provider.serviceId === 'string' && provider.apiKey
      ? await import('./provider/credentialPoolRuntime.js')
        .then(({ openCredentialSession }) => openCredentialSession(provider, model))
        .catch(() => null)
      : null;
    let reported = null;
    let answer = '';
    for await (const chunk of iterateOpenAiChat({
      endpoint: provider.endpoint,
      apiKey: provider.apiKey,
      credentialSession,
      model,
      messages: [{ role: 'system', content: persona }, { role: 'user', content: request }],
      temperature: 0.4,
      extraBody: { ...openRouterBodyFragment(provider, model), ...thinkLevelBodyFragment(provider, requestThinkLevel(provider, model, effort || provider.effort)) },
      signal,
      timeoutMs: provider.timeout || 300000,
      onStats: (stats) => { reported = stats; },
    })) {
      // Ask's public SSE contract remains content-only. The shared transport
      // still parses reasoning/usage frames so lifecycle and compatibility
      // decisions stay canonical without exposing a new Ask event shape.
      if (chunk.kind === 'content') { answer += chunk.text; yield chunk.text; }
    }
    // An aborted turn records the session only, no tokens.
    if (signal?.aborted) return;
    void recordAskUsage(provider, model, { prompt, output: answer, reported });
    return;
  }

  // Build a headless invocation even when the selected record is a TUI provider.
  // Keep its provider identity and backend so the host-control check and
  // credential bootstrap still apply to the original record.
  const baseArgs = stripBrokenModelFlags([...(provider.args || []), ...(provider.headlessArgs || [])]);
  // Ask treats the child's stdout as answer text.
  if (provider.id === 'gemini-cli' && !argvHasFlag(baseArgs, ['--output-format', '-o'])) {
    baseArgs.push('--output-format', 'text');
  }
  const cliModel = resolveCliModel(model);
  const builtArgs = buildVendorCliArgs(provider, baseArgs, {
    model: cliModel,
    effort: effort || provider.effort,
    toolFree: true,
    customArgs(args) {
      if (provider.type === 'tui') {
        throw new Error(`Provider "${provider.id}" has no headless invocation for Ask. Choose a CLI or API provider.`);
      }
      return cliModel ? [...args, '--model', cliModel] : args;
    },
  });
  // Several vendor builders add approval bypasses. Strip them after building
  // argv and apply the vendor's tool-free posture before attaching the prompt.
  const { args } = toolFreeOneShotArgs(provider, builtArgs);
  const { args: deliveredArgs, useStdin: writePromptToStdin, cleanup: cleanupPromptFile } = prepareCliPrompt(provider.command, args, prompt);
  // Keep the selected route's env, including its declared OpenCode models.
  const childEnv = buildCliChildEnv({ provider: await resolveSplashHarnessContext(provider, cliModel), model: cliModel });
  // Resolve a bare npm-installed CLI (a .cmd/.bat shim on Windows) to its real
  // path and wrap it as `cmd.exe /c <path>` so spawn() under shell:false can
  // launch it — a bare shim name ENOENTs otherwise. No-op off Windows. Mirrors
  // the runner / agent / vision spawn paths. Resolved against childEnv so a
  // provider PATH override is honored.
  // Credential-bootstrap wrap first (credentialBootstrap.js): Ask carries
  // private records, and a bare harness would fall through to the machine's
  // ambient vendor auth instead of the backend this provider is configured for.
  const bootstrapped = applyCredentialBootstrap(provider, provider.command, deliveredArgs);
  // A bootstrap-wrapped child is the WRAPPER supervising the harness, so both
  // stop paths below — the timeout and the user's abort — must signal the whole
  // process group or the harness keeps running (and keeps reading the private
  // records this call handed it) past the rejection (#7496).
  const processGroup = needsProcessGroup(bootstrapped.wrapped);
  const { command: spawnCommand, args: spawnArgs } = prepareCliSpawn(bootstrapped.command, bootstrapped.args, childEnv);
  const out = await new Promise((resolve, reject) => {
    let buf = '';
    let stdoutBytes = 0;
    let errBuf = '';
    const child = spawn(spawnCommand, spawnArgs, {
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      detached: processGroup,
    });
    // Remember the detached group so the graceful-shutdown sweep can reach it:
    // detaching moved this child out of the server's own process group, and a
    // shutdown driven by a signal to THAT group would otherwise orphan it (#7496).
    trackDetachedGroup(child, processGroup);

    // Single settlement gate — the timer, the abort listener, and the close
    // handler are all racing each other. Without a settled flag, SIGKILL on a
    // platform that doesn't kill the child synchronously would let the timer
    // fire later and try to settle a Promise that's already done.
    let settled = false;
    let timer = null;
    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      signal?.removeEventListener('abort', onAbort);
      cleanupPromptFile();
    };
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(value);
    };

    const stop = (message) => {
      try {
        killProcessTree(child, 'SIGKILL', { processGroup });
      } catch (err) {
        console.error(`❌ Ask CLI termination failed: ${err.message}`);
      }
      settle(reject, new Error(message));
    };
    child.stdout.on('data', (chunk) => {
      if (settled) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > CLI_STDOUT_MAX_BYTES) {
        stop('CLI answer exceeded the 1 MiB output limit');
        return;
      }
      buf += chunk.toString();
    });
    child.stderr.on('data', (chunk) => {
      if (!settled) errBuf = (errBuf + chunk.toString()).slice(-CLI_STDERR_MAX_CHARS);
    });

    child.on('close', (code) => {
      if (code === 0) settle(resolve, buf);
      else settle(reject, new Error(`CLI exited ${code}: ${errBuf ? errBuf.slice(-500) : buf.slice(0, 500)}`));
    });
    child.on('error', (err) => { settle(reject, err); });

    timer = setTimeout(() => stop('CLI timed out'), provider.timeout || 300000);

    function onAbort() {
      stop('aborted');
    }
    if (signal) {
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    // Pipe the prompt in via stdin so we never blow the OS argv limit on
    // long retrieval-augmented prompts.
    child.stdin.on('error', () => { /* child may close stdin first; the close handler resolves */ });
    // When grok is delivered via a Windows temp file the prompt is already on
    // disk — just close stdin instead of writing it.
    if (writePromptToStdin) child.stdin.end(prompt);
    else child.stdin.end();
  });
  // CLI turns stay estimate-only: the transcript reconciler that recovers real
  // counts for Claude Code/Codex only covers hub runs, not Ask.
  void recordAskUsage(provider, model, { prompt, output: out });
  yield out;
}

// =============================================================================
// PUBLIC ENTRY
// =============================================================================

/**
 * Run an Ask turn end-to-end. Returns an async iterable of stream events.
 *
 * @param {Object} opts
 * @param {string} opts.question - The user's question.
 * @param {'ask'|'advise'|'draft'} [opts.mode]
 * @param {Array} [opts.history] - All prior turns; the last PROMPT_HISTORY_TURNS are sent whole.
 * @param {{ id: string, title: string, text: string }|null} [opts.report] - A research report the user
 *   attached (`research/askReport.js`). Ordinary retrieval never finds reports.
 * @param {Object} [opts.timeWindow] - { allTime?, days?, startDate?, endDate? } for calendar.
 * @param {number} [opts.maxSources]
 * @param {string} [opts.providerId]
 * @param {string} [opts.model]
 * @param {string} [opts.effort] - absent means the provider's saved effort.
 * @param {object} [opts.provider] - already resolved and gated by
 *   `resolveAskProvider`; skips resolution here.
 * @param {() => (boolean|Promise<boolean>)} [opts.hasHostControl] - the
 *   caller's server-derived authority, consulted only when the resolved
 *   provider cannot run tool-free (#9008). Absent means none.
 * @param {boolean} [opts.requireHostControl] - Fail closed before any source
 *   retrieval unless `hasHostControl()` resolves true. Route callers are
 *   operator-gated by `hostControlRoutes.js` and omit it.
 * @param {AbortSignal} [opts.signal] - Aborts retrieval/provider stream when
 *   the caller (e.g. SSE client) disconnects, so we don't keep generating
 *   tokens for a closed connection.
 */
export async function* runAsk({
  question,
  mode = 'ask',
  history = [],
  report = null,
  timeWindow,
  maxSources = 12,
  providerId,
  model,
  effort,
  provider: resolvedProvider = null,
  hasHostControl,
  requireHostControl = false,
  signal,
}) {
  if (!question || typeof question !== 'string' || !question.trim()) {
    yield { type: 'error', error: 'question is required' };
    return;
  }
  if (!VALID_MODES.has(mode)) {
    yield { type: 'error', error: `invalid mode: ${mode}` };
    return;
  }
  // Callers whose authority is not established by route policy (the voice
  // tool, re-verified per call) opt in so private stores are never queried
  // for a revoked session, whichever provider later answers.
  if (requireHostControl && await hasHostControl?.() !== true) {
    yield { type: 'error', error: HOST_CONTROL_FORBIDDEN_MESSAGE, code: 'HOST_CONTROL_FORBIDDEN' };
    return;
  }

  let provider = resolvedProvider;
  if (!provider) {
    try {
      provider = await pickProvider(providerId);
    } catch (err) {
      yield { type: 'error', error: err.message };
      return;
    }
    if (!provider) {
      yield { type: 'error', error: 'No AI provider available' };
      return;
    }
    // Authority is asked for only when it matters: a voice turn re-verifies
    // its session on every call.
    if (!runsToolFree(provider) && await hasHostControl?.() !== true) {
      const refusal = toolFreeOneShotRefusal(provider, false);
      yield { type: 'error', error: refusal.message, code: refusal.code };
      return;
    }
  }
  const effectiveModel = model || provider.defaultModel;
  // API providers will fail with a vague upstream 4xx if `model` is null —
  // surface a clear actionable error before we even open the connection.
  // CLI providers can fall back to whatever the binary defaults to, so we
  // only enforce this for the `api` type.
  if (provider.type === 'api' && !effectiveModel) {
    yield { type: 'error', error: `Provider "${provider.id}" has no default model — pass an explicit model or set provider.defaultModel.` };
    return;
  }

  // Non-tool-free CLIs keep agent tools active even under operator authority.
  // Skip external calendar invitations and strip Daily Log Activity Digests so
  // attacker-authored meeting/message text cannot steer a tool-enabled run. An
  // attached report is web text, so it stays out as well.
  const externalSourcesExcludedForTools = !runsToolFree(provider);
  const sentReport = externalSourcesExcludedForTools ? null : report;

  if (signal?.aborted) return;
  let sources;
  let googleCalendarExcluded = false;
  try {
    sources = await gatherSources(question, {
      timeWindow,
      maxSources,
      excludeExternalSources: externalSourcesExcludedForTools,
      onGoogleCalendarExcluded: () => { googleCalendarExcluded = true; },
    });
    if (sentReport) sources.unshift(reportSource(sentReport));
  } catch (err) {
    yield { type: 'error', error: `Source retrieval failed: ${err.message}` };
    return;
  }

  if (signal?.aborted) return;
  yield { type: 'sources', sources };

  const sentHistory = history.slice(-PROMPT_HISTORY_TURNS);
  const prompt = await buildPromptParts({ question, mode, sources, history: sentHistory, report: sentReport });

  // Refuse rather than cut: the model gets exactly the text the user sees.
  const { assertTextFitsKnownWindow } = await import('./promptRunner/windowCheck.js');
  try {
    await assertTextFitsKnownWindow(provider, effectiveModel, `${prompt.persona}\n\n${prompt.request}`, 'Ask prompt');
  } catch (err) {
    if (err.code !== CONTENT_OVER_WINDOW_CODE) throw err;
    const remedy = sentReport
      ? 'The attached report is sent whole. Choose a model with a larger window, or ask without the report.'
      : 'Start a new conversation or shorten the question.';
    yield { type: 'error', error: `${err.message}. ${remedy}`, code: err.code };
    return;
  }

  if (signal?.aborted) return;
  yield {
    type: 'context',
    turnsSent: sentHistory.length,
    turnsOmitted: history.length - sentHistory.length,
    ...(googleCalendarExcluded ? { googleCalendarExcluded } : {}),
    ...(externalSourcesExcludedForTools ? { externalSourcesExcludedForTools } : {}),
    ...(report && !sentReport ? { reportExcludedForTools: true } : {}),
  };

  const startedAt = Date.now();
  console.log(`🪞 Ask start: ${provider.id}/${effectiveModel} mode=${mode} sources=${sources.length}`);

  // Stream errors are caught here (rather than letting them bubble) so the
  // route can flush a terminal SSE 'error' frame to the client — once the
  // stream has started, we can't change to a 5xx response any longer.
  // Chunks accumulate into an array and join once at the end; `+=` would be
  // O(n²) on long responses where each delta re-allocates the running string.
  const chunks = [];
  try {
    for await (const chunk of streamCompletion(provider, effectiveModel, effort, prompt, signal)) {
      if (signal?.aborted) return;
      if (!chunk) continue;
      chunks.push(chunk);
      yield { type: 'delta', text: chunk };
    }
  } catch (err) {
    if (signal?.aborted) return;
    yield { type: 'error', error: `Provider stream failed: ${err.message}` };
    return;
  }
  if (signal?.aborted) return;

  const answer = chunks.join('');
  console.log(`✅ Ask complete: ${provider.id}/${effectiveModel} ${Date.now() - startedAt}ms ${answer.length} chars`);

  yield {
    type: 'done',
    answer,
    sources,
    providerId: provider.id,
    model: effectiveModel,
  };
}
