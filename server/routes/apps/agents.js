/**
 * Recent CoS agent history for an app (running + last-14-days history, deduped).
 *
 *   GET /:id/agents → { agents, summary }
 */

import { Router } from '../../lib/http/index.js';
import { getAgentDates, readArchivedAgentMetadata, selectArchivedCompletions } from '../../services/cos/cosAgentIndex.js';
import { getAgents } from '../../services/cos/cosAgentLifecycle.js';
import { asyncHandler } from '../../lib/errorHandler.js';
import { validateRequest } from '../../lib/validateRequest.js';
import { limitQuerySchema, parsePagination } from '../../lib/queryValidation.js';
import { toAgentListItems } from '../../lib/cos/cosAgentListProjection.js';
import { isAgentHandoff, isAwaitingGithubCi } from '../../lib/agent/agentOutcome.js';
import { loadApp } from './shared.js';

const router = Router();

// GET /api/apps/:id/agents - Recent CoS agents for this app
router.get('/:id/agents', loadApp, asyncHandler(async (req, res) => {
  const app = req.loadedApp;
  const { limit } = parsePagination(validateRequest(limitQuerySchema, req.query), { defaultLimit: 50, maxLimit: 500 });

  const runningAgents = await getAgents();
  const appRunning = runningAgents.filter(a =>
    a.metadata?.app === app.id || a.metadata?.taskApp === app.id
  );

  // A failed history read must reach the central error middleware, not return 200 with an empty list.
  // Last 14 archive days for this app: the matching ids come from the completion-order projection,
  // newest first, and metadata is read only until `limit` rows are filled (#17309).
  const dates = await getAgentDates();
  const matches = await selectArchivedCompletions({
    dates: dates.slice(0, 14).map(({ date }) => date),
    app: app.id,
    includeIncomplete: true,
  });

  const isLive = (a) => a.status === 'running' || a.status === 'spawning';
  const stamp = (a) => Date.parse(a.completedAt || a.startedAt) || 0;
  // Running first, then newest finish (or start) first.
  const liveThenNewest = (a, b) => (isLive(b) - isLive(a)) || (stamp(b) - stamp(a));

  // Order before cutting: storage order says nothing about which records matter.
  // Every live agent is returned; `limit` only bounds the finished rows.
  const seenIds = new Set();
  const combined = [];
  for (const agent of [...appRunning].sort(liveThenNewest)) {
    if (seenIds.has(agent.id) || (!isLive(agent) && combined.length >= limit)) continue;
    seenIds.add(agent.id);
    combined.push(agent);
  }
  const running = combined.filter(isLive).length;
  const pending = matches.filter(({ id }) => !seenIds.has(id));
  while (combined.length < limit && pending.length > 0) {
    const batch = pending.splice(0, limit - combined.length);
    const records = await Promise.all(batch.map(({ day, id }) =>
      readArchivedAgentMetadata(day, id, { repairSummaries: false }).catch(() => null)));
    for (const agent of records) {
      if (!agent || seenIds.has(agent.id)) continue;
      seenIds.add(agent.id);
      combined.push(agent);
    }
  }

  // `completed` only means the process ended; the verdict is `result.success`. Handoffs
  // (resume/relaunch retirements) and runs waiting for GitHub CI are neither outcome, matching cosReports.js.
  const settled = combined.filter(a => a.status === 'completed' && !isAgentHandoff(a) && !isAwaitingGithubCi(a));
  const failed = settled.filter(a => a.result?.success === false).length
    + combined.filter(a => a.status === 'failed' || a.status === 'error').length;
  const succeeded = settled.length - settled.filter(a => a.result?.success === false).length;

  // Live and archived rows interleave otherwise.
  combined.sort(liveThenNewest);

  // Same listing projection as `GET /api/cos/agents`: no transcripts, and a
  // bounded task description. This response can carry up to 500 records, and the
  // App page's table renders the description as a two-line clamped link label —
  // it never reuses the text, so nothing here needs hydration.
  // `total` counts only the rows returned. `available` is every run in the window
  // (live plus archived ids, each once) so the UI can say how much was cut off.
  const available = new Set([...appRunning.map(a => a.id), ...matches.map(({ id }) => id)]).size;
  res.json({
    agents: toAgentListItems(combined),
    summary: { total: combined.length, available, running, succeeded, failed }
  });
}));

export default router;
