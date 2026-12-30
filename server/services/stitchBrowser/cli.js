/** Stitch verification and one explicit Suggestions-only native mode change through the pinned CLI. */
import { bufferedSpawn } from '../../lib/bufferedSpawn.js';
import { mapWithConcurrency } from '../../lib/mapWithConcurrency.js';
import { isVitestRunner } from '../../lib/runtimeEnv.js';
import { stitchCliEnv, resolveStitchAuth } from '../portosMetrics/stitchReporting.js';
import { parseEvaluationAssessments } from './evaluationMetadata.js';

const MAX_STDOUT = 16 * 1024 * 1024;
const DEFAULT_CONCURRENCY = 4;
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const validMode = new Set(['CREATE_SUGGESTIONS', 'CREATE_ASSETS', 'SUBMIT_ASSETS']);
export const isStitchRuntimeReady = async () => (await import('../optionalRuntimes/npmRuntime.js')).isOptionalNpmRuntimeReady('stitch');
const loadCli = async () => {
  const runtime = await (await import('../optionalRuntimes/npmRuntime.js')).loadReadyOptionalNpmRuntime('stitch');
  if (!runtime?.stitchCliPath) throw problem('cli-runtime-required');
  return runtime.stitchCliPath;
};
const problem = code => Object.assign(new Error(code), { stitchReason: code });

export function parseStitchRead(result) {
  let parsed;
  if (typeof result?.stdout === 'string' && result.stdout.length < MAX_STDOUT) {
    try { parsed = JSON.parse(result.stdout); } catch { /* Malformed output is not a verified read. */ }
  }
  const code = parsed?.error?.code;
  if (code === 'NETWORK_ERROR' || result?.timedOut) throw problem('cli-network-error');
  if (['RESOURCE_EXHAUSTED', 'RATE_LIMITED', 429].includes(code)
    || (!result?.success && /(?:RESOURCE_EXHAUSTED|RATE_LIMITED|\b429\b)/i.test(result?.stderr ?? ''))) throw problem('cli-rate-limited');
  if (!result?.success || parsed?.success === false) throw problem('cli-unavailable');
  const body = parsed?.data ?? parsed;
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw problem('cli-unverified');
  return body;
}

export async function withStitchReader(entry, fn, deps = {}) {
  if (isVitestRunner() && !deps.spawn) throw problem('cli-unavailable');
  const { spawn = bufferedSpawn, resolveAuth = resolveStitchAuth, cli = loadCli } = deps;
  const auth = await resolveAuth();
  if (auth.source === 'none' || !auth.source) throw problem('cli-login-required');
  const cliPath = await cli();
  const readForWorkspace = async (workspaceId, ...args) => parseStitchRead(await spawn(process.execPath, [cliPath, ...args, '--no-cache', '--format', 'json'], {
    env: stitchCliEnv(workspaceId, process.env, auth.apiKey), timeoutMs: 60_000, maxStdoutBytes: MAX_STDOUT, shell: false,
  }));
  return fn((...args) => readForWorkspace(entry.workspaceId, ...args), readForWorkspace);
}

// Exact structured fields (not prose) from Stitch's supported read commands.
export function parseLoopMode(loop) {
  if (!validMode.has(loop?.autonomyLevel)) throw problem('native-mode-unverified');
  return loop.autonomyLevel;
}

export function parseSolutionList(body) {
  if (!Array.isArray(body?.items) || body.isTruncated !== false || (body.returnedCount !== undefined && body.returnedCount !== body.items.length)) throw problem('recommendations-unverified');
  return body.items;
}

export function resourceId(value) {
  if (typeof value !== 'string') return null;
  const id = value.split('/').at(-1);
  return ID.test(id) ? id : null;
}

const exactResource = (item, expected) => item?.name === expected && (!item.id || item.id === resourceId(expected));

/** The exact workspace, linked repository and native loop bind both modes. */
function verifyStitchIdentity(entry, workspace, loop) {
  const root = `workspaces/${entry.workspaceId}`;
  const goalName = `${root}/goals/${entry.loopId}`;
  if (!exactResource(workspace, root) || workspace.repositories?.length !== 1
    || workspace.repositories[0]?.url?.toLowerCase() !== entry.repository.toLowerCase()
    || workspace.repositories[0]?.owner?.toLowerCase() !== entry.repository.split('/')[0].toLowerCase()
    || typeof workspace.displayName !== 'string' || !workspace.displayName.trim()) {
    throw problem('workspace-unverified');
  }
  if (!exactResource(loop, goalName) || loop.title !== entry.loopName) throw problem('loop-unverified');
  return { mode: parseLoopMode(loop), workspaceLabel: workspace.displayName };
}

/** Bind the CLI principal's workspace to the managed repo, and only accept
 * current, ACTIVE insight-linked recommended (rank one) solutions. */
export function verifyStitchMetadata(entry, workspace, loop, solutions, insights) {
  const verified = verifyStitchIdentity(entry, workspace, loop);
  const root = `workspaces/${entry.workspaceId}`;
  const goalName = `${root}/goals/${entry.loopId}`;
  const allSolutions = parseSolutionList(solutions);
  const allInsights = parseSolutionList(insights);
  const recommendations = [];
  const ids = new Set();
  for (const item of allSolutions) {
    if (item?.solutionSetInfo?.recommendedRank !== 1) continue;
    const itemId = resourceId(item.name);
    if (!itemId || !exactResource(item, `${root}/assessments/${itemId}`) || ids.has(itemId)
      || !Array.isArray(item.insights) || item.insights.length !== 1
      || typeof item.title !== 'string' || !item.title.trim() || item.title.length > 500
      || ![undefined, false, true].includes(item.taskCreated)) throw problem('recommendations-unverified');
    ids.add(itemId);
    const insightId = resourceId(item.insights[0]);
    if (!insightId || item.insights[0] !== `${root}/insights/${insightId}`) throw problem('recommendations-unverified');
    const matching = allInsights.filter(insight => exactResource(insight, item.insights[0]));
    if (matching.length !== 1 || !Array.isArray(matching[0].goals) || !matching[0].goals.includes(goalName)) throw problem('recommendations-unverified');
    const insight = matching[0];
    if (typeof insight.title !== 'string' || !insight.title.trim() || insight.title.length > 500) throw problem('recommendations-unverified');
    recommendations.push({ itemId, insightId, solutionTitle: item.title, insightTitle: insight.title, active: insight.state === 'ACTIVE', taskCreated: item.taskCreated === true,
      createdAt: item.createTime });
  }
  const active = recommendations.filter(item => item.active);
  // Multiple recommendation generations for the same ACTIVE insight cannot be
  // safely disambiguated by the visible rank-A label. Hold rather than guess.
  if (new Set(active.map(item => item.insightId)).size !== active.length) throw problem('recommendations-unverified');
  const pending = active.filter(item => !item.taskCreated);
  if (pending.some(item => typeof item.createdAt !== 'string' || !Number.isFinite(Date.parse(item.createdAt)))) throw problem('recommendations-unverified');
  pending.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.itemId.localeCompare(b.itemId));
  return { ...verified, recommendations, pending, candidate: pending[0] ?? null };
}

/** Read only current active insight assessments in bounded batches, never
 * silently truncate historical recommendations or rely on a CLI cache. */
export const readStitchMetadata = (entry, { insightId, deps, evaluation = false, policy, fullSpecIds = [] } = {}) => withStitchReader(entry, async read => {
  const root = `workspaces/${entry.workspaceId}`;
  const concurrency = deps?.concurrency ?? DEFAULT_CONCURRENCY;
  const [workspace, response] = await Promise.all([
    read('api', root),
    read('find', 'insights', '--loop', entry.loopId, '--filter', 'state="ACTIVE"', '--limit', '1000', '--page-size', '100'),
  ]);
  const insights = parseSolutionList(response);
  if (insights.some(insight => insight.state !== 'ACTIVE' || !exactResource(insight, `${root}/insights/${resourceId(insight.name)}`)
    || !Array.isArray(insight.goals) || !insight.goals.includes(`${root}/goals/${entry.loopId}`))) throw problem('recommendations-unverified');
  const selected = insightId ? insights.filter(insight => resourceId(insight.name) === insightId) : insights;
  const ids = selected.map(insight => resourceId(insight.name));
  if (new Set(ids).size !== ids.length) throw problem('recommendations-unverified');
  const batches = [];
  for (let start = 0; start < ids.length; start += 20) batches.push(ids.slice(start, start + 20));
  let failed = false;
  const batchResults = await mapWithConcurrency(batches, concurrency, async batch => {
    if (failed) return [];
    try {
      const found = parseSolutionList(await read('find', 'solutions', '--insight', batch.join(','), '--limit', '1000', '--page-size', '100'));
      if (found.some(item => !Array.isArray(item.insights) || item.insights.length !== 1 || !batch.includes(resourceId(item.insights[0])))) throw problem('recommendations-unverified');
      return found;
    } catch (error) {
      failed = true;
      throw error;
    }
  });
  const assessments = batchResults.flat();
  // Read native mode last, especially at per-item admission, to minimize the
  // time between that authoritative uncached read and the UI click.
  const loop = await read('api', `${root}/loops/${entry.loopId}`);
  if (!evaluation) return verifyStitchMetadata(entry, workspace, loop, { items: assessments, isTruncated: false }, { items: selected, isTruncated: false });
  // The app evaluator can report one insight's ambiguous rank as held
  // without losing other exact, independently valid insight generations.
  const verified = verifyStitchIdentity(entry, workspace, loop);
  const cohort = parseEvaluationAssessments(entry, selected, assessments, policy);
  // Only the server's post-judgment screening path requests raw selected
  // plans. Ordinary gathering, the model prompt and per-click checks receive
  // compact summaries and exact full-plan hashes, never raw plan text.
  const requested = new Set(fullSpecIds);
  const fullSpecs = assessments.filter(assessment => requested.has(resourceId(assessment.name))).map(assessment => ({
    itemId: resourceId(assessment.name), insightId: resourceId(assessment.insights[0]), specMarkdown: assessment.spec.specMarkdown,
  }));
  return { ...verified, cohort, ...(requested.size ? { fullSpecs } : {}) };
}, deps);

/** The previously verified assessment can resolve immediately after Start.
 * A new ACTIVE-only scan is insufficient to positively confirm that attempt. */
export const readStitchAttempt = (entry, deps) => withStitchReader(entry, async read => {
  const attempt = entry.lastStart;
  if (!attempt) return false;
  const root = `workspaces/${entry.workspaceId}`;
  const found = parseSolutionList(await read('find', 'solutions', '--insight', attempt.insightId, '--limit', '1000', '--page-size', '100'));
  const matching = found.filter(item => exactResource(item, `${root}/assessments/${attempt.itemId}`));
  return matching.length === 1 && matching[0].taskCreated === true && Array.isArray(matching[0].insights)
    && matching[0].insights.length === 1 && matching[0].insights[0] === `${root}/insights/${attempt.insightId}`;
}, deps);

/** Discover the accessible workspace roster using one roster read and one
 * scoped loop listing per workspace. No inferred browser slug or authority. */
const readWorkspaceRoster = (identity, deps) => withStitchReader({ workspaceId: null }, async (read, readForWorkspace) => {
  const concurrency = deps?.concurrency ?? DEFAULT_CONCURRENCY;
  const list = await read('find', 'workspaces', '--limit', '1000', '--page-size', '100');
  const workspaces = parseSolutionList(list);
  const seen = new Set();
  const targets = workspaces.map(item => {
    const workspaceId = resourceId(item?.name ?? item?.id);
    if (!workspaceId || seen.has(workspaceId)) throw problem('workspace-unverified');
    seen.add(workspaceId);
    const label = typeof item.displayName === 'string' && item.displayName.trim() && item.displayName.length <= 160 ? item.displayName : workspaceId;
    return { workspaceId, root: `workspaces/${workspaceId}`, label };
  });
  let stopReason = null;
  let aborted = false;
  const results = await mapWithConcurrency(targets, concurrency, async ({ workspaceId, root, label: initialLabel }) => {
    let label = initialLabel;
    let repository = null;
    let repositories = [];
    try {
      if (aborted) return null;
      if (stopReason) throw problem(stopReason);
      const workspace = await readForWorkspace(workspaceId, 'api', root);
      if (!exactResource(workspace, root) || !Array.isArray(workspace.repositories)) throw problem('workspace-unverified');
      // Only an exact single owner/repo binding can be associated with a managed app.
      const connections = workspace.repositories.map(repo => {
        const url = repo?.url;
        if (typeof url !== 'string' || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(url)
          || typeof repo?.owner !== 'string' || repo.owner.toLowerCase() !== url.split('/')[0].toLowerCase()) return null;
        return url;
      });
      repository = connections.length === 1 ? connections[0] : null;
      repositories = connections.filter(Boolean);
      if (typeof workspace.displayName !== 'string' || !workspace.displayName.trim() || workspace.displayName.length > 160) throw problem('workspace-unverified');
      label = workspace.displayName;
      if (identity && repository?.toLowerCase() !== identity.repository.toLowerCase()) return null;
      if (aborted) return null;
      if (stopReason) throw problem(stopReason);
      const loops = parseSolutionList(await readForWorkspace(workspaceId, 'find', 'loops', '--limit', '1000', '--page-size', '100')).map(loop => {
        const loopId = resourceId(loop.name);
        if (!loopId || !exactResource(loop, `${root}/goals/${loopId}`) || typeof loop.title !== 'string' || !loop.title.trim() || loop.title.length > 160) throw problem('loop-unverified');
        return { loopId, loopName: loop.title, nativeMode: validMode.has(loop.autonomyLevel) ? loop.autonomyLevel : null,
          ...(typeof loop.updateTime === 'string' && Number.isFinite(Date.parse(loop.updateTime)) ? { nativeUpdatedAt: loop.updateTime } : {}) };
      });
      if (new Set(loops.map(loop => loop.loopId)).size !== loops.length) throw problem('loop-unverified');
      return { workspaceId, label, ...(identity ?? { repository, repositories }), loops, observedAt: new Date().toISOString() };
    } catch (error) {
      // Never turn an inaccessible workspace into a verified empty loop list.
      // Stop issuing further remote calls on quota/network or credential failures.
      if (identity) {
        aborted = true;
        throw error;
      }
      const reason = error?.stitchReason || 'cli-unavailable';
      if (['cli-rate-limited', 'cli-network-error', 'cli-unavailable'].includes(reason)) stopReason ??= reason;
      return { workspaceId, label, repository, repositories, loops: null, error: reason };
    }
  });
  return { workspaces: results.filter(Boolean) };
}, deps);

export const discoverStitchLoops = (identity, deps) => readWorkspaceRoster(identity, deps);
export const discoverStitchRoster = deps => readWorkspaceRoster(null, deps);

/** The only remote configuration mutation allowed here. Require the exact
 * current workspace, loop identity, native mode and revision observed by the
 * operator. No retry or browser Start. Read the exact loop back after PATCH. */
export const switchStitchNativeToSuggestions = (entry, { expectedMode, expectedUpdatedAt, dispatch, deps } = {}) => withStitchReader(entry, async read => {
  if (!['CREATE_ASSETS', 'SUBMIT_ASSETS'].includes(expectedMode) || typeof expectedUpdatedAt !== 'string' || !Number.isFinite(Date.parse(expectedUpdatedAt))
    || typeof dispatch !== 'function') throw problem('native-mode-unverified');
  const root = `workspaces/${entry.workspaceId}`;
  const loopPath = `${root}/loops/${entry.loopId}`;
  const workspace = await read('api', root);
  if (!exactResource(workspace, root) || !Array.isArray(workspace.repositories) || workspace.repositories.length !== 1
    || workspace.repositories[0]?.url?.toLowerCase() !== entry.repository.toLowerCase()
    || workspace.repositories[0]?.owner?.toLowerCase() !== entry.repository.split('/')[0].toLowerCase()) throw problem('workspace-unverified');
  const verifyLoop = loop => {
    if (!exactResource(loop, `${root}/goals/${entry.loopId}`) || loop.title !== entry.loopName) throw problem('loop-unverified');
    return parseLoopMode(loop);
  };
  const initial = await read('api', loopPath);
  if (verifyLoop(initial) !== expectedMode || initial.updateTime !== expectedUpdatedAt) throw problem('native-mode-changed');
  // The service owns the final local grant. This closure only dispatches the
  // fixed one-way PATCH to the exact checked resource; no arbitrary fields.
  await dispatch(() => read('api', loopPath, '-X', 'PATCH', '--json', '{"autonomyLevel":"CREATE_SUGGESTIONS"}', '--yes'));
  const confirmed = await read('api', loopPath);
  if (verifyLoop(confirmed) !== 'CREATE_SUGGESTIONS') throw problem('native-mode-unconfirmed');
  return { nativeMode: 'CREATE_SUGGESTIONS', nativeUpdatedAt: typeof confirmed.updateTime === 'string' && Number.isFinite(Date.parse(confirmed.updateTime)) ? confirmed.updateTime : null };
}, deps);
