/**
 * Agent records from live state PLUS the dated archive.
 *
 * `getAgents()` drops a finished agent once `completedAgentRetentionMs` expires
 * (24h by default), so a consumer that must see an earlier run after a delay
 * (an approval-gated follow-up, a retry) has to read the archive buckets too.
 */

const DAY_MS = 86_400_000;

/**
 * @param {Object} options
 * @param {number} [options.endAt] - newest instant to cover, epoch ms, required with a date window
 * @param {number} [options.lookbackDays] - archive buckets to read, ending at `endAt`'s day
 * @param {string[]} [options.taskIds] - when set, archive rows are selected from the completion-order
 *   projection and only matching records are read from disk (#17309).
 *   Without a date window, taskIds filter resident records too and unreadable matching runs fail the lookup.
 * @returns {Promise<object[]>} deduplicated by agent id; the resident record wins
 */
export async function getAgentsWithArchive({ endAt, lookbackDays, taskIds }) {
  const allTaskHistory = lookbackDays === undefined;
  if (allTaskHistory && !taskIds?.length) return [];
  const days = allTaskHistory ? undefined : Array.from({ length: lookbackDays }, (_, back) =>
    new Date(endAt - back * DAY_MS).toISOString().slice(0, 10));
  // Loaded on first lookup so importing this module does not pull the agent lifecycle/index storage graphs.
  const [{ getAgents }, { getAgentsByDate, readArchivedAgentMetadata, selectArchivedCompletions }] = await Promise.all([
    import('./cosAgentLifecycle.js'),
    import('./cosAgentIndex.js'),
  ]);
  // Snapshot the resident records first so a run moving to the archive during the lookup is still seen.
  const resident = allTaskHistory ? await getAgents() : getAgents().catch(() => []);
  const archived = taskIds
    ? selectArchivedCompletions({ dates: days, taskIds, includeIncomplete: true })
      .then(rows => Promise.all(rows.map(async ({ day, id }) => {
        const read = readArchivedAgentMetadata(day, id, { repairSummaries: false });
        const agent = await (allTaskHistory ? read : read.catch(() => null));
        if (!agent && allTaskHistory) throw new Error('Archived task agent record is unreadable');
        return agent;
      })))
    : Promise.all(days.map(day => getAgentsByDate(day, { repairSummaries: false }).catch(() => [])));
  const lists = await Promise.all([resident, allTaskHistory ? archived : archived.catch(() => [])]);
  // A record can be resident and archived at once; lists[0] is the resident one.
  const byId = new Map();
  // Depth 2: the full-day branch yields one array per day inside `archived`.
  for (const agent of lists.flat(2)) {
    if (agent && !byId.has(agent.id)) byId.set(agent.id, agent);
  }
  return allTaskHistory
    ? [...byId.values()].filter(agent => taskIds.includes(agent.taskId ?? agent.metadata?.taskId))
    : [...byId.values()];
}
